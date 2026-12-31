import { readSlowReqMs, tracePerf, currentTrace, addMetric, maxMetric, type Trace } from '../../common/src/perf';
// 请求耗时诊断（AISLG-293，AISLG-327 扩展）：
// 按 op × 角色记录请求量、成功 / 失败 / 限流、总耗时 p50/p95/p99、等池连接耗时、真实数据库锁等待，
// 输出窗口聚合与慢请求日志。
// - 等连接耗时：AsyncLocalStorage 请求上下文 + 包装 pool.connect（pg-pool 的 pool.query 也走 connect）。
// - 锁等待耗时：请求借出连接时登记后端 pid，由 lock-wait-sampler 周期采样 pg_stat_activity
//   wait_event_type='Lock' 累计；采样不到 / 采样失败时标为无法归因（unattributed）。
// - op 与角色经 diag-ops 归一，内存键数与日志行数有界；不记账号名、令牌、SQL 参数。
// - DIAG_LOG=0 时不建上下文、不包装池、不计时、不输出。

import { ErrorCode, Op } from '../../common/src/protocol';
import { AsyncLocalStorage } from 'node:async_hooks';
import type pg from 'pg';
import { recordDbActivity, startLockWaitSampler, type ActivityObservation, type LockWaitSamplerOptions } from '../../common/src/lock-wait-sampler';
import { diagEnabled, diagLog } from '../../common/src/diag-log';
import { metricOp, metricRole, type MetricRole } from './diag-ops';
import { requestTiming, type LimitReason, type MetricOutcome } from './request-metrics';

export { RequestTiming, requestTiming, TIMING_SAMPLE_CAP, TIMING_TOP } from './request-metrics';
export type { RequestMetricRecord, MetricOutcome, LimitReason } from './request-metrics';

export { DEFAULT_SLOW_REQ_MS, readSlowReqMs } from '../../common/src/perf';

export type LockWaitSource = 'sampled' | 'no_sample' | 'unknown' | 'na';
export type TimeAttribution = 'pool' | 'lock' | 'other' | 'unattributed';

type PoolView = Pick<pg.Pool, 'totalCount' | 'idleCount' | 'waitingCount'>;

interface PoolStats {
  waitMs: number;
  checkouts: number;
  failures: number;
}

interface Scope {
  op: number;
  role: MetricRole;
  accountId: string | null;
  writePool: PoolView;
  read: PoolStats;
  write: PoolStats;
  lockWaitMs: number;
  /** 等待锁路径（固定分类）→ 估算等待毫秒，仅对有路径明细的采样累加 */
  waitPaths: Map<string, number>;
  /** 成功采样的 tick 数（当时该请求仍持有连接） */
  lockTicks: number;
  /** 采样失败的 tick 数 */
  lockUnknownTicks: number;
  finished: boolean;
  responses: number;
  hadOk: boolean;
  hadError: boolean;
  dispatchError?: string;
  hadLimited: boolean;
  limitedBy: LimitReason | undefined;
  retryAfterMs: number | undefined;
  retryAfterUnknown: boolean;
}

const storage = new AsyncLocalStorage<Scope>();

interface ActiveBinding {
  scope: Scope;
  trace?: Trace;
}

/** 当前被请求借出的数据库连接：pid → 所属请求上下文（用于采样归因） */
const activeBindings = new Map<number, ActiveBinding>();

/** 当前仍有请求借出的数据库后端 pid（锁等待采样只查这些 pid） */
export function activeTimingPids(): number[] {
  return [...activeBindings.entries()]
    .filter(([, binding]) => !binding.scope.finished)
    .map(([pid]) => pid);
}

function bindActivePid(pid: number, scope: Scope, trace?: Trace): () => void {
  if (!Number.isInteger(pid) || pid <= 0) {
    return () => undefined;
  }
  activeBindings.set(pid, { scope, trace });
  return () => {
    const entry = activeBindings.get(pid);
    if (entry && entry.scope === scope) {
      activeBindings.delete(pid);
    }
  };
}

/**
 * 应用一轮锁等待采样：waiting 为 null 表示采样失败（无法归因）；否则按本轮间隔给等待中的 pid
 * 所属请求累计锁等待。这里只统计当前仍持有连接、尚未结束的请求。
 */
export function applyLockWaitSample(
  waiting: Set<number> | null,
  dtMs: number,
  waitPaths?: Map<number, string> | null,
  activity?: Map<number, ActivityObservation>,
  bindings: ReadonlyMap<number, ActiveBinding> = activeBindings,
): void {
  if (!Number.isFinite(dtMs) || dtMs < 0) {
    return;
  }
  const scopes = new Set<Scope>();
  for (const [pid, binding] of bindings) {
    const { scope, trace } = binding;
    if (scope.finished || activeBindings.get(pid) !== binding) continue;
    scopes.add(scope);
    if (waiting === null) continue;
    if (trace) recordDbActivity(trace.values, activity?.get(pid));
    if (!waiting.has(pid)) continue;
    scope.lockWaitMs += dtMs;
    const path = waitPaths?.get(pid);
    if (path) scope.waitPaths.set(path, (scope.waitPaths.get(path) ?? 0) + dtMs);
  }
  for (const scope of scopes) {
    if (waiting === null) scope.lockUnknownTicks += 1;
    else scope.lockTicks += 1;
  }
}

export function startRequestDbSampling(options: Omit<LockWaitSamplerOptions, 'activePids' | 'onSample'>) {
  let bindings = new Map<number, ActiveBinding>();
  return startLockWaitSampler({
    ...options,
    activePids: () => {
      bindings = new Map(activeBindings);
      return [...bindings.keys()];
    },
    onSample: (waiting, dt, paths, activity) => {
      applyLockWaitSample(waiting, dt, paths, activity, bindings);
      bindings.clear();
    },
  });
}

/** 把池的 connect 包一层，等连接的时间计入当前请求上下文；不在上下文里的调用原样透传。幂等 */
export function instrumentPool<T extends pg.Pool>(pool: T): T {
  const marked = pool as T & { __timed?: boolean };
  if (marked.__timed) {
    return pool;
  }
  marked.__timed = true;
  const original = pool.connect.bind(pool) as (cb?: unknown) => unknown;

  const wrapClient = (client: pg.PoolClient, scope: Scope, trace: Trace | undefined, done?: unknown): unknown => {
    const pid = Number((client as unknown as { processID?: unknown }).processID);
    let unbound = false;
    const releaseBinding = pid > 0 ? bindActivePid(pid, scope, trace) : () => undefined;
    const unbind = (): void => {
      if (!unbound) {
        unbound = true;
        releaseBinding();
      }
    };
    const target = client as unknown as { release?: (...args: unknown[]) => unknown };
    if (typeof target.release === 'function') {
      const rawRelease = target.release.bind(client);
      target.release = function wrappedRelease(...args: unknown[]): unknown {
        unbind();
        return rawRelease(...args);
      };
    }
    if (typeof done === 'function') {
      const rawDone = done as (...args: unknown[]) => unknown;
      return function wrappedDone(this: unknown, ...args: unknown[]): unknown {
        unbind();
        return rawDone.apply(this, args);
      };
    }
    return done;
  };

  const wrapped = (cb?: (err: Error | undefined, client?: pg.PoolClient, done?: unknown) => void): unknown => {
    const scope = storage.getStore();
    if (!scope || scope.finished) {
      return cb ? original(cb) : original();
    }
    const start = performance.now();
    // 只包装 API 的这两个池。按实际池归属计数，readPoolOf 回退时也只记一次写池。
    // pg 的回调可能由上一个请求释放连接时触发，必须沿用发起借用时的上下文。
    const side = pool === scope.writePool ? 'write' : 'read';
    const stats = scope[side];
    const trace = currentTrace();
    if (trace) {
      maxMetric(`${side}_pool_waiting_at_checkout`, pool.waitingCount);
      const capacity = pool.options?.max;
      if (capacity > 0 && pool.idleCount === 0 && pool.totalCount >= capacity) {
        addMetric(`${side}_pool_full_checkouts`, 1);
      }
    }
    const settle = (failed: boolean): void => {
      stats.waitMs += performance.now() - start;
      stats.checkouts += 1;
      if (failed) stats.failures += 1;
    };
    if (typeof cb === 'function') {
      return original((err: Error | undefined, client?: pg.PoolClient, done?: unknown) => {
        settle(!!err || !client);
        if (err || !client) {
          cb(err, client, done);
          return;
        }
        cb(err, client, wrapClient(client, scope, trace, done));
      });
    }
    return (original() as Promise<pg.PoolClient>).then(
      (client) => {
        settle(false);
        wrapClient(client, scope, trace);
        return client;
      },
      (err: unknown) => {
        settle(true);
        throw err;
      },
    );
  };
  (pool as { connect: unknown }).connect = wrapped;
  return pool;
}

// AISLG-361：只允许固定协议枚举产生指标名。未知码、异常文本和回包内容不进入诊断。
const dispatchErrors = new Map<string, string>(Object.values(ErrorCode).map(code => [code, 'error_' + code.toLowerCase()]));

function noteResponseFrame(frame: {
  ok: boolean;
  error?: { code?: string };
  data?: Record<string, unknown>;
  rateLimit?: { limitedBy?: string };
}): void {
  const scope = storage.getStore();
  if (!scope || scope.finished) {
    return;
  }
  scope.responses += 1;
  if (frame.ok) {
    scope.hadOk = true;
    return;
  }
  const code = frame.error?.code ?? '';
  if (scope.op === Op.MARCH || scope.op === Op.SCOUT) {
    // 只在终态计一次。重复回包保留首次原因，但优先记录 INTERNAL。
    if (!scope.dispatchError || code === 'INTERNAL') {
      scope.dispatchError = dispatchErrors.get(code) ?? 'error_other';
    }
  } else if (code === 'DEPLOY_LIMIT' || code === 'INSUFFICIENT_TROOPS' || code === 'PLUNDER_COOLDOWN' || code === 'INTERNAL') {
    addMetric('error_' + code.toLowerCase(), 1);
  }
  if (code === 'RATE_LIMITED' || code === 'CHAT_RATE_LIMITED' || code === 'CODE_RATE_LIMITED') {
    scope.hadLimited = true;
    if (!scope.limitedBy) {
      const by = frame.rateLimit?.limitedBy;
      scope.limitedBy = by === 'op' || by === 'total' || by === 'both' ? by : 'other';
    }
    const data = frame.data;
    let backoffMs: number | undefined;
    if (typeof data?.retryAfterMs === 'number' && Number.isFinite(data.retryAfterMs)) {
      backoffMs = data.retryAfterMs;
    } else if (typeof data?.retryAfterSeconds === 'number' && Number.isFinite(data.retryAfterSeconds)) {
      backoffMs = data.retryAfterSeconds * 1000;
    }
    if (backoffMs === undefined) {
      scope.retryAfterUnknown = true;
    } else {
      scope.retryAfterMs = Math.max(scope.retryAfterMs ?? 0, backoffMs);
    }
  } else {
    scope.hadError = true;
  }
}

/** frames.sendResponse 调用：把本次请求的终态（成功 / 业务失败 / 限流）记到当前请求上下文 */
export function noteResponse(frame: {
  ok: boolean;
  error?: { code?: string };
  data?: Record<string, unknown>;
  rateLimit?: { limitedBy?: string };
}): void {
  noteResponseFrame(frame);
}

function classifyAttribution(
  poolWaitMs: number,
  lockWaitMs: number,
  otherMs: number,
  lockSource: LockWaitSource,
): TimeAttribution {
  const max = Math.max(poolWaitMs, lockWaitMs, otherMs);
  if (max <= 0) {
    return 'other';
  }
  if (poolWaitMs === max && poolWaitMs > 0) {
    return 'pool';
  }
  if (lockWaitMs === max && lockWaitMs > 0) {
    return 'lock';
  }
  // 其余耗时占主导；如果锁等待没有被可靠采样，无法排除是漏采到的锁等待
  if (lockSource === 'unknown' || lockSource === 'no_sample') {
    return 'unattributed';
  }
  return 'other';
}

function finishScope(scope: Scope, totalMs: number, failed: boolean): void {
  const { writePool: pool, read, write } = scope;
  const checkouts = read.checkouts + write.checkouts;
  // 旧总等待仍按请求耗时封顶。各池保留原始累计值，以便判断并发借用的开销。
  const poolWaitMs = Math.min(read.waitMs + write.waitMs, Math.max(0, totalMs));
  const lockWaitMs = Math.min(scope.lockWaitMs, Math.max(0, totalMs - poolWaitMs));
  const otherMs = Math.max(0, totalMs - poolWaitMs - lockWaitMs);
  const lockSource: LockWaitSource =
    checkouts === 0
      ? 'na'
      : scope.lockUnknownTicks > 0
        ? 'unknown'
        : scope.lockTicks > 0
          ? 'sampled'
          : 'no_sample';
  const attribution = classifyAttribution(poolWaitMs, lockWaitMs, otherMs, lockSource);
  const slow = totalMs >= readSlowReqMs();
  const outcome: MetricOutcome = scope.hadLimited ? 'limited' : scope.hadError || failed ? 'error' : 'ok';
  const retryAfterMs = scope.retryAfterUnknown && scope.retryAfterMs === undefined ? null : scope.retryAfterMs;

  const trace = currentTrace();
  if (trace) {
    trace.outcome = outcome;
    if (outcome === 'error' && (scope.op === Op.MARCH || scope.op === Op.SCOUT)) {
      addMetric('classified_errors', 1);
      addMetric(failed ? 'error_internal' : scope.dispatchError ?? 'error_other', 1);
    }
    addMetric('pool_ms', poolWaitMs);
    addMetric('checkouts', checkouts);
    for (const side of ['read', 'write'] as const) {
      const stats = scope[side];
      addMetric(`${side}_pool_ms`, stats.waitMs);
      addMetric(`${side}_checkouts`, stats.checkouts);
      addMetric(`${side}_checkout_failures`, stats.failures);
    }
    if (lockSource === 'sampled') addMetric('sampled_lock_ms', lockWaitMs);
    else addMetric('unsampled', 1);
    addMetric('db_sample_errors', scope.lockUnknownTicks);
    // AISLG-367：仅内部失败样本补等待锁路径；采样粒度 200ms，无法归类的部分记 unclassified。
    if ((scope.op === Op.MARCH || scope.op === Op.SCOUT) && trace.internalFailure && scope.lockWaitMs > 0) {
      let classified = 0;
      for (const [path, ms] of scope.waitPaths) {
        addMetric(`internal_wait_ms_${path}`, ms);
        classified += ms;
      }
      if (scope.lockWaitMs > classified) {
        addMetric('internal_wait_ms_unclassified', scope.lockWaitMs - classified);
      }
    }
  }
  requestTiming.recordMetric({
    op: scope.op,
    role: scope.role,
    outcome,
    totalMs: outcome === 'limited' ? undefined : totalMs,
    poolWaitMs,
    lockWaitMs,
    unattributed: slow && attribution === 'unattributed',
    limitedBy: scope.limitedBy,
    retryAfterMs,
  });

  if (slow) {
    diagLog(
      'slow-req',
      `op=${scope.op} account=${scope.accountId ?? 'anon'} role=${scope.role} total_ms=${Math.round(totalMs)} ` +
        `pool_wait_ms=${Math.round(poolWaitMs)} checkouts=${checkouts} pool_total=${pool.totalCount} ` +
        `pool_idle=${pool.idleCount} pool_waiting=${pool.waitingCount} lock_wait_ms=${Math.round(lockWaitMs)} ` +
        `read_pool_ms=${Math.round(read.waitMs)} read_checkouts=${read.checkouts} read_checkout_failures=${read.failures} ` +
        `write_pool_ms=${Math.round(write.waitMs)} write_checkouts=${write.checkouts} write_checkout_failures=${write.failures} ` +
        `lock_wait_src=${lockSource} other_ms=${Math.round(otherMs)} attribution=${attribution}`,
      'warn',
    );
  }
}

async function runScope<T>(scope: Scope, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  let failed = false;
  try {
    return await storage.run(scope, fn);
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    scope.finished = true;
    finishScope(scope, performance.now() - start, failed);
    for (const [pid, binding] of activeBindings) {
      if (binding.scope === scope) {
        activeBindings.delete(pid);
      }
    }
  }
}

function newScope(op: number, role: MetricRole, accountId: string | null, writePool: PoolView): Scope {
  return {
    op: metricOp(op),
    role: metricRole(role),
    accountId,
    writePool,
    read: { waitMs: 0, checkouts: 0, failures: 0 },
    write: { waitMs: 0, checkouts: 0, failures: 0 },
    lockWaitMs: 0,
    waitPaths: new Map(),
    lockTicks: 0,
    lockUnknownTicks: 0,
    finished: false,
    responses: 0,
    hadOk: false,
    hadError: false,
    hadLimited: false,
    limitedBy: undefined,
    retryAfterMs: undefined,
    retryAfterUnknown: false,
  };
}

/** 在请求上下文里执行整段协议处理并计时；诊断关闭时直接执行 */
export function traceRequest<T>(
  op: number,
  role: MetricRole,
  accountId: string | null,
  pool: PoolView,
  fn: () => Promise<T>,
): Promise<T> {
  if (!diagEnabled()) {
    return fn();
  }
  const run = () => runScope(newScope(op, role, accountId, pool), fn);
  if (op === Op.MARCH) return tracePerf('march', role, run);
  if (op === Op.BATCH_MARCH) return tracePerf('batch_march', role, run);
  if (op === Op.SCOUT) return tracePerf('scout', role, run);
  if (op === Op.GET_TILES) return tracePerf('tiles_summary', role, run);
  return run();
}

/** 兼容旧入口：在请求上下文里执行 fn 并计时；诊断关闭时直接执行 */
export function runTimed<T>(
  op: number,
  accountId: string | null,
  pool: PoolView,
  fn: () => Promise<T>,
  role: MetricRole = 'anon',
): Promise<T> {
  return traceRequest(op, role, accountId, pool, fn);
}
