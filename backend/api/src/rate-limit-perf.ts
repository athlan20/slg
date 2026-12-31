// AISLG-394：把 RATE_LIMITED 拒绝按固定 op×role 分钟级聚合，供 api_performance_stats 统一落盘。
// 不记录账号 ID 或动态键；op 名来自协议清单固定映射（未知 op 归到 rl:UNKNOWN），桶数设硬上限。

import { Op } from '../../common/src/protocol';
import type { PerfStatRow } from '../../common/src/perf-db';
import type { RateLimitRole } from '../../common/src/rate-limit-config';
import { metricRole } from './diag-ops';
import type { RateLimitDecision } from './rate-limit';

export const MAX_RATE_LIMIT_PERF_BUCKETS = 256;
const MAX_RETRY_SAMPLES = 1024;
const MINUTE_MS = 60_000;

const OP_NAMES: ReadonlyMap<number, string> = (() => {
  const map = new Map<number, string>();
  for (const [name, value] of Object.entries(Op)) {
    if (typeof value === 'number' && !map.has(value)) {
      map.set(value, name);
    }
  }
  return map;
})();

/** 固定有界的限流指标 op 名（前缀 rl:，与 perf.ts 的 handler/worker 指标互不冲突）。 */
export function rateLimitPerfOp(op: number, detail: boolean): string {
  if (op === Op.GET_TILES) {
    return detail ? 'rl:GET_TILES_DETAIL' : 'rl:GET_TILES_SUMMARY';
  }
  const name = Number.isInteger(op) ? OP_NAMES.get(op) : undefined;
  return name ? `rl:${name}` : 'rl:UNKNOWN';
}

interface RateLimitBucket {
  minute: string;
  op: string;
  role: string;
  n: number;
  limitedByOp: number;
  limitedByTotal: number;
  limitedByBoth: number;
  waitLe1s: number;
  wait1To10s: number;
  waitGt10s: number;
  retrySum: number;
  retryMax: number;
  retrySamples: number[];
}

const rounded = (v: number): number => Math.round(v * 100) / 100;

function countMetric(sum: number, n: number): Record<string, number> {
  const avg = rounded(sum / n);
  return {
    sum,
    avg,
    max: sum > 0 ? 1 : 0,
    p50: sum * 2 > n ? 1 : 0,
    p95: sum * 20 > n ? 1 : 0,
    p99: sum * 100 > n ? 1 : 0,
  };
}

function sampleMetric(samples: number[], sum: number, max: number, n: number): Record<string, number> {
  const sorted = samples.slice().sort((a, b) => a - b);
  const p = (q: number): number =>
    sorted.length === 0 ? 0 : rounded(sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]);
  return {
    sum: rounded(sum),
    avg: rounded(sum / n),
    max: rounded(max),
    p50: p(0.5),
    p95: p(0.95),
    p99: p(0.99),
  };
}

export class RateLimitPerfBuffer {
  private buckets = new Map<string, RateLimitBucket>();

  record(role: RateLimitRole | string, op: number, detail: boolean, decision: RateLimitDecision, now = Date.now()): void {
    const limitedBy = decision.rateLimit.limitedBy;
    if (decision.allowed || !limitedBy) {
      return;
    }
    const minuteMs = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    const minute = new Date(minuteMs).toISOString();
    const rlOp = rateLimitPerfOp(op, detail);
    const safeRole = metricRole(role);
    const key = `${minute}/${rlOp}/${safeRole}`;
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= MAX_RATE_LIMIT_PERF_BUCKETS) {
        return;
      }
      b = {
        minute,
        op: rlOp,
        role: safeRole,
        n: 0,
        limitedByOp: 0,
        limitedByTotal: 0,
        limitedByBoth: 0,
        waitLe1s: 0,
        wait1To10s: 0,
        waitGt10s: 0,
        retrySum: 0,
        retryMax: 0,
        retrySamples: [],
      };
      this.buckets.set(key, b);
    }
    b.n += 1;
    if (limitedBy === 'op') b.limitedByOp += 1;
    else if (limitedBy === 'total') b.limitedByTotal += 1;
    else if (limitedBy === 'both') b.limitedByBoth += 1;

    const rawMs = decision.retryAfterMs;
    const ms = Number.isFinite(rawMs) && rawMs >= 0 ? rawMs : 0;
    if (ms <= 1000) b.waitLe1s += 1;
    else if (ms <= 10_000) b.wait1To10s += 1;
    else b.waitGt10s += 1;
    b.retrySum += ms;
    b.retryMax = Math.max(b.retryMax, ms);
    const index = b.n <= MAX_RETRY_SAMPLES ? b.n - 1 : Math.floor(Math.random() * b.n);
    if (index < MAX_RETRY_SAMPLES) {
      b.retrySamples[index] = ms;
    }
  }

  drain(before = Infinity): PerfStatRow[] {
    const rows: PerfStatRow[] = [];
    for (const [key, b] of this.buckets) {
      if (Date.parse(b.minute) >= before) {
        continue;
      }
      this.buckets.delete(key);
      rows.push({
        minute: b.minute,
        op: b.op,
        role: b.role,
        outcome: 'limited',
        n: b.n,
        metrics: {
          limited_by_op: countMetric(b.limitedByOp, b.n),
          limited_by_total: countMetric(b.limitedByTotal, b.n),
          limited_by_both: countMetric(b.limitedByBoth, b.n),
          wait_le_1s: countMetric(b.waitLe1s, b.n),
          wait_1_to_10s: countMetric(b.wait1To10s, b.n),
          wait_gt_10s: countMetric(b.waitGt10s, b.n),
          retry_after_ms: sampleMetric(b.retrySamples, b.retrySum, b.retryMax, b.n),
        },
        slow: [],
        internal_samples: [],
      });
    }
    return rows;
  }

  size(): number {
    return this.buckets.size;
  }
}

export const rateLimitPerfBuffer = new RateLimitPerfBuffer();

/** 供 startPerfReporter(pool, drainRateLimitPerfRows) 分钟级落盘与停机 flush 调用。 */
export function drainRateLimitPerfRows(before = Infinity): PerfStatRow[] {
  return rateLimitPerfBuffer.drain(before);
}
