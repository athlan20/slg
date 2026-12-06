// 请求耗时诊断（AISLG-293）：按 op 记录 WS 请求总耗时与「等池连接」耗时，输出慢请求日志与窗口聚合。
// 等连接耗时靠 AsyncLocalStorage 请求上下文 + 包装 pool.connect 计量。pg-pool 的 pool.query 内部
// 就是 this.connect(...)，所以只包装 connect 即覆盖两者；若同时包装 query 会重复计时。
// DIAG_LOG=0 时不包装池、不建上下文、不计时。

import { AsyncLocalStorage } from 'node:async_hooks';
import type pg from 'pg';
import { diagEnabled, diagLog } from '../../common/src/diag-log';

export const DEFAULT_SLOW_REQ_MS = 3000;
export const TIMING_SAMPLE_CAP = 2000;
export const TIMING_TOP = 10;

/** SLOW_REQ_MS：非负整数毫秒，非法值回落默认（0 = 每个请求都算慢，仅调试用） */
export function readSlowReqMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SLOW_REQ_MS?.trim();
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return DEFAULT_SLOW_REQ_MS;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : DEFAULT_SLOW_REQ_MS;
}

interface Scope {
  poolWaitMs: number;
  checkouts: number;
}

const storage = new AsyncLocalStorage<Scope>();

/** 把池的 connect 包一层，等连接的时间计入当前请求上下文；不在上下文里的调用原样透传。幂等 */
export function instrumentPool<T extends pg.Pool>(pool: T): T {
  const marked = pool as T & { __timed?: boolean };
  if (marked.__timed) {
    return pool;
  }
  marked.__timed = true;
  const original = pool.connect.bind(pool) as (cb?: unknown) => unknown;
  const wrapped = (cb?: (err: Error | undefined, client?: pg.PoolClient, done?: unknown) => void): unknown => {
    const scope = storage.getStore();
    if (!scope) {
      return cb ? original(cb) : original();
    }
    const start = performance.now();
    const settle = (): void => {
      scope.poolWaitMs += performance.now() - start;
      scope.checkouts += 1;
    };
    if (typeof cb === 'function') {
      return original((err: Error | undefined, client?: pg.PoolClient, done?: unknown) => {
        settle();
        cb(err, client, done);
      });
    }
    return (original() as Promise<pg.PoolClient>).then(
      (client) => {
        settle();
        return client;
      },
      (err: unknown) => {
        settle();
        throw err;
      },
    );
  };
  (pool as { connect: unknown }).connect = wrapped;
  return pool;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

interface OpBucket {
  count: number;
  total: number[];
  wait: number[];
  max: number;
}

export class RequestTiming {
  private byOp = new Map<number, OpBucket>();

  constructor(
    private readonly cap = TIMING_SAMPLE_CAP,
    private readonly random: () => number = Math.random,
  ) {}

  record(op: number, totalMs: number, poolWaitMs: number): void {
    let b = this.byOp.get(op);
    if (!b) {
      b = { count: 0, total: [], wait: [], max: 0 };
      this.byOp.set(op, b);
    }
    b.count += 1;
    b.max = Math.max(b.max, totalMs);
    if (b.total.length < this.cap) {
      b.total.push(totalMs);
      b.wait.push(poolWaitMs);
    } else {
      // 蓄水池抽样：第 count 个样本以 cap/count 概率替换随机位置（总耗时与等待成对保存）
      const j = Math.floor(this.random() * b.count);
      if (j < this.cap) {
        b.total[j] = totalMs;
        b.wait[j] = poolWaitMs;
      }
    }
  }

  /** 取出 p95 最高的前 N 个 op 并清零；无请求返回 null */
  drain(top = TIMING_TOP): string | null {
    if (this.byOp.size === 0) {
      return null;
    }
    const rows = [...this.byOp.entries()].map(([op, b]) => {
      const t = [...b.total].sort((x, y) => x - y);
      const w = [...b.wait].sort((x, y) => x - y);
      return { op, n: b.count, p50: percentile(t, 50), p95: percentile(t, 95), max: b.max, wp95: percentile(w, 95) };
    });
    this.byOp = new Map();
    rows.sort((a, c) => c.p95 - a.p95);
    return rows
      .slice(0, top)
      .map((r) => `${r.op}:n=${r.n},p50=${Math.round(r.p50)},p95=${Math.round(r.p95)},max=${Math.round(r.max)},wait_p95=${Math.round(r.wp95)}`)
      .join(' ');
  }
}

export const requestTiming = new RequestTiming();

type PoolView = Pick<pg.Pool, 'totalCount' | 'idleCount' | 'waitingCount'>;

/** 在请求上下文里执行 fn 并计时；诊断关闭时直接执行 */
export async function runTimed<T>(op: number, accountId: string | null, pool: PoolView, fn: () => Promise<T>): Promise<T> {
  if (!diagEnabled()) {
    return fn();
  }
  const scope: Scope = { poolWaitMs: 0, checkouts: 0 };
  const start = performance.now();
  try {
    return await storage.run(scope, fn);
  } finally {
    finishRequest(op, accountId, performance.now() - start, scope, pool);
  }
}

export function finishRequest(op: number, accountId: string | null, totalMs: number, scope: Scope, pool: PoolView): void {
  requestTiming.record(op, totalMs, scope.poolWaitMs);
  if (totalMs >= readSlowReqMs()) {
    diagLog(
      'slow-req',
      `op=${op} account=${accountId ?? 'anon'} total_ms=${Math.round(totalMs)} pool_wait_ms=${Math.round(scope.poolWaitMs)} checkouts=${scope.checkouts} pool_total=${pool.totalCount} pool_idle=${pool.idleCount} pool_waiting=${pool.waitingCount}`,
      'warn',
    );
  }
}
