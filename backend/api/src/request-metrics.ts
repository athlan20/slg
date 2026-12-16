// 请求协议耗时聚合（AISLG-327）：按 op × 角色累计请求量、成功 / 失败 / 限流、分位数与等待耗时，
// 输出窗口聚合行。op / 角色经 diag-ops 归一，桶数有界；限流拒绝不计入耗时样本以免拉低分位数。

import { metricOp, metricRole, type MetricRole } from './diag-ops';

export const TIMING_SAMPLE_CAP = 2000;
export const TIMING_TOP = 20;

export type MetricOutcome = 'ok' | 'error' | 'limited';
export type LimitReason = 'op' | 'total' | 'both' | 'other';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

interface OpBucket {
  n: number;
  ok: number;
  err: number;
  limited: number;
  limitOp: number;
  limitTotal: number;
  limitBoth: number;
  limitOther: number;
  backoffLe1s: number;
  backoffLe10s: number;
  backoffGt10s: number;
  backoffUnknown: number;
  backoffMaxMs: number;
  total: number[];
  pool: number[];
  lock: number[];
  max: number;
  unattributed: number;
}

function emptyBucket(): OpBucket {
  return {
    n: 0,
    ok: 0,
    err: 0,
    limited: 0,
    limitOp: 0,
    limitTotal: 0,
    limitBoth: 0,
    limitOther: 0,
    backoffLe1s: 0,
    backoffLe10s: 0,
    backoffGt10s: 0,
    backoffUnknown: 0,
    backoffMaxMs: 0,
    total: [],
    pool: [],
    lock: [],
    max: 0,
    unattributed: 0,
  };
}

export interface RequestMetricRecord {
  op: number;
  role: MetricRole;
  outcome: MetricOutcome;
  /** 进入业务处理（未因限流被拒）的请求耗时；限流拒绝不传，避免把 0ms 混进分位数 */
  totalMs?: number;
  poolWaitMs?: number;
  lockWaitMs?: number;
  /** 慢请求且锁等待无法归因时置 true */
  unattributed?: boolean;
  limitedBy?: LimitReason;
  /** 限流退避毫秒；null / undefined 表示该限流未提供退避时间 */
  retryAfterMs?: number | null;
}

function addBackoff(bucket: OpBucket, ms: number | null | undefined): void {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    bucket.backoffUnknown += 1;
    return;
  }
  if (ms <= 1_000) bucket.backoffLe1s += 1;
  else if (ms <= 10_000) bucket.backoffLe10s += 1;
  else bucket.backoffGt10s += 1;
  bucket.backoffMaxMs = Math.max(bucket.backoffMaxMs, ms);
}

export class RequestTiming {
  private byKey = new Map<string, { op: number; role: MetricRole; bucket: OpBucket }>();

  constructor(
    private readonly cap = TIMING_SAMPLE_CAP,
    private readonly random: () => number = Math.random,
  ) {}

  /** 兼容旧调用：op + 总耗时 + 等池耗时；可附带角色 / 结果等元数据 */
  record(
    op: number,
    totalMs: number,
    poolWaitMs: number,
    meta: Partial<Omit<RequestMetricRecord, 'op' | 'totalMs' | 'poolWaitMs'>> = {},
  ): void {
    this.recordMetric({
      op,
      role: meta.role ?? 'anon',
      outcome: meta.outcome ?? 'ok',
      totalMs,
      poolWaitMs,
      lockWaitMs: meta.lockWaitMs ?? 0,
      unattributed: meta.unattributed ?? false,
      limitedBy: meta.limitedBy,
      retryAfterMs: meta.retryAfterMs,
    });
  }

  recordMetric(record: RequestMetricRecord): void {
    const op = metricOp(record.op);
    const role = metricRole(record.role);
    const key = `${op}:${role}`;
    let entry = this.byKey.get(key);
    if (!entry) {
      entry = { op, role, bucket: emptyBucket() };
      this.byKey.set(key, entry);
    }
    const b = entry.bucket;
    b.n += 1;
    if (record.outcome === 'ok') b.ok += 1;
    else if (record.outcome === 'error') b.err += 1;
    else {
      b.limited += 1;
      const reason = record.limitedBy ?? 'other';
      if (reason === 'op') b.limitOp += 1;
      else if (reason === 'total') b.limitTotal += 1;
      else if (reason === 'both') b.limitBoth += 1;
      else b.limitOther += 1;
      addBackoff(b, record.retryAfterMs);
    }
    if (record.unattributed) b.unattributed += 1;
    if (record.totalMs === undefined) {
      return;
    }
    const totalMs = record.totalMs;
    b.max = Math.max(b.max, totalMs);
    const poolWaitMs = record.poolWaitMs ?? 0;
    const lockWaitMs = record.lockWaitMs ?? 0;
    if (b.total.length < this.cap) {
      b.total.push(totalMs);
      b.pool.push(poolWaitMs);
      b.lock.push(lockWaitMs);
    } else {
      // 蓄水池抽样：第 n 个样本以 cap/n 概率替换随机位置（总耗时 / 等池 / 锁等待成对保存）
      const j = Math.floor(this.random() * b.n);
      if (j < this.cap) {
        b.total[j] = totalMs;
        b.pool[j] = poolWaitMs;
        b.lock[j] = lockWaitMs;
      }
    }
  }

  /** 取出 p95 最高的前 N 个 op×角色桶并清零；无请求返回空数组 */
  drainRows(top = TIMING_TOP): string[] {
    if (this.byKey.size === 0) {
      return [];
    }
    const rows = [...this.byKey.values()].map(({ op, role, bucket: b }) => {
      const t = [...b.total].sort((x, y) => x - y);
      const p = [...b.pool].sort((x, y) => x - y);
      const l = [...b.lock].sort((x, y) => x - y);
      return {
        op,
        role,
        b,
        p50: percentile(t, 50),
        p95: percentile(t, 95),
        p99: percentile(t, 99),
        poolP95: percentile(p, 95),
        lockP95: percentile(l, 95),
      };
    });
    this.byKey = new Map();
    rows.sort((a, c) => c.p95 - a.p95 || c.b.n - a.b.n || a.op - c.op || a.role.localeCompare(c.role));
    return rows.slice(0, top).map((r) => {
      const b = r.b;
      return (
        `op=${r.op} role=${r.role} n=${b.n} ok=${b.ok} err=${b.err} limited=${b.limited} ` +
        `limit_op=${b.limitOp} limit_total=${b.limitTotal} limit_both=${b.limitBoth} limit_other=${b.limitOther} ` +
        `backoff_le_1s=${b.backoffLe1s} backoff_1_to_10s=${b.backoffLe10s} backoff_gt_10s=${b.backoffGt10s} ` +
        `backoff_unknown=${b.backoffUnknown} backoff_max_ms=${Math.round(b.backoffMaxMs)} ` +
        `p50=${Math.round(r.p50)} p95=${Math.round(r.p95)} p99=${Math.round(r.p99)} max=${Math.round(b.max)} ` +
        `pool_p95=${Math.round(r.poolP95)} lock_p95=${Math.round(r.lockP95)} unattributed=${b.unattributed}`
      );
    });
  }

  /** 旧接口：返回合并字符串，无请求返回 null */
  drain(top = TIMING_TOP): string | null {
    const rows = this.drainRows(top);
    return rows.length > 0 ? rows.join(' | ') : null;
  }
}

export const requestTiming = new RequestTiming();

