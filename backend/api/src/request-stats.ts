// 请求计数诊断（AISLG-282）：按 op、按账号累计 WS 请求次数，每 5 分钟输出前 10 并清零，
// 用来找出把连接池打满的高频来源。输出前缀 [req-stats]，走 diagLog（DIAG_LOG=0 时不计数不输出）。
// 账号用 accountId 而不是用户名：accountId 恒有值且唯一，用户名可能为空（第三方登录）或重名，
// 需要对应人时用 accountId 回查账号表即可。未登录连接（LOGIN 等）按 'anon' 记。

import { diagEnabled, diagLog } from '../../common/src/diag-log';
import { Op } from '../../common/src/protocol';
import type { RateLimitRole } from '../../common/src/rate-limit-config';
import { flushLoopStats } from './loop-monitor';
import { metricOp } from './diag-ops';
import { requestTiming } from './request-timing';
import { rateLimitPerfBuffer } from './rate-limit-perf';
import type { RateLimitDecision } from './rate-limit';

export const REQUEST_STATS_INTERVAL_MS = 5 * 60_000;
export const REQUEST_STATS_TOP = 10;
export const ANON_KEY = 'anon';

type QuotaGroup = 'map_window' | 'batch_summary' | 'tile_detail' | 'batch_detail' | 'other';

function quotaGroup(op: number, detail: boolean): QuotaGroup {
  switch (op) {
    case Op.GET_WORLD_MAP: return 'map_window';
    case Op.GET_TILE: return 'tile_detail';
    case Op.GET_TILES: return detail ? 'batch_detail' : 'batch_summary';
    default: return 'other';
  }
}

function emptyQuotaCounts() {
  return { allowed: 0, totalUnits: 0, opUnits: 0, op: 0, total: 0, both: 0, waitLe1s: 0, waitLe10s: 0, waitGt10s: 0, maxMs: 0 };
}

export class RequestStats {
  private byOp = new Map<number, number>();
  private byAccount = new Map<string, number>();
  private total = 0;
  private quota = new Map<`role=${RateLimitRole} group=${QuotaGroup}`, ReturnType<typeof emptyQuotaCounts>>();

  /** 只按角色与固定操作组聚合；放行后业务失败同样消耗配额。 */
  recordQuota(role: RateLimitRole, op: number, detail: boolean, decision: RateLimitDecision): void {
    const key = `role=${role} group=${quotaGroup(op, detail)}` as const;
    let counts = this.quota.get(key);
    if (!counts) {
      counts = emptyQuotaCounts();
      this.quota.set(key, counts);
    }
    const { limitedBy } = decision.rateLimit;
    if (!limitedBy) {
      counts.allowed++;
      counts.totalUnits += decision.totalUnits;
      counts.opUnits += decision.opUnits;
      return;
    }
    counts[limitedBy]++;
    const ms = decision.retryAfterMs;
    if (ms <= 1000) counts.waitLe1s++;
    else if (ms <= 10000) counts.waitLe10s++;
    else counts.waitGt10s++;
    counts.maxMs = Math.max(counts.maxMs, ms);
  }

  drainQuota(): { rows: string[]; agentMap?: string } {
    const rows: string[] = [];
    let agentMap: string | undefined;
    for (const [key, m] of this.quota) {
      const reasons = `op_only=${m.op} total_only=${m.total} both=${m.both} ` +
        `wait_le_1s=${m.waitLe1s} wait_1_to_10s=${m.waitLe10s} wait_gt_10s=${m.waitGt10s} max_ms=${m.maxMs}`;
      rows.push(`${key} allowed=${m.allowed} rejected=${m.op + m.total + m.both} ` +
        `total_units=${m.totalUnits} op_units=${m.opUnits} ${reasons}`);
      if (key === 'role=agent group=map_window') agentMap = `allowed=${m.allowed} ${reasons}`;
    }
    this.quota.clear();
    return { rows, agentMap };
  }

  record(op: number, accountId: string | null): void {
    const opKey = metricOp(op);
    this.total += 1;
    this.byOp.set(opKey, (this.byOp.get(opKey) ?? 0) + 1);
    const key = accountId ?? ANON_KEY;
    this.byAccount.set(key, (this.byAccount.get(key) ?? 0) + 1);
  }

  /** 取出前 N 名并清零；没有请求时返回 null */
  drain(top = REQUEST_STATS_TOP): { total: number; ops: string; accounts: string } | null {
    if (this.total === 0) {
      return null;
    }
    const rank = <K>(map: Map<K, number>): string =>
      [...map.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, top)
        .map(([key, count]) => `${String(key)}=${count}`)
        .join(' ');
    const result = { total: this.total, ops: rank(this.byOp), accounts: rank(this.byAccount) };
    this.byOp = new Map();
    this.byAccount = new Map();
    this.total = 0;
    return result;
  }
}

const stats = new RequestStats();

/** 记一次请求；诊断关闭时什么都不做 */
export function recordRequest(op: number, accountId: string | null): void {
  if (diagEnabled()) {
    stats.record(op, accountId);
  }
}

export function recordQuotaDecision(role: RateLimitRole, op: number, detail: boolean, decision: RateLimitDecision): void {
  if (!diagEnabled()) return;
  stats.recordQuota(role, op, detail, decision);
  if (!decision.allowed) {
    rateLimitPerfBuffer.record(role, op, detail, decision);
  }
}

/** 输出一轮统计；返回是否输出过，便于测试 */
export function flushRequestStats(source: RequestStats = stats): boolean {
  const drained = source.drain();
  const quota = source.drainQuota();
  // AISLG-327：按 op×角色聚合（p50/p95/p99、成功失败、限流与退避、等池 / 锁等待 p95），
  // 每个有活动的桶输出一行，按 p95 取前 TIMING_TOP 个，避免日志随协议数无限增长。
  const timingRows = requestTiming.drainRows();
  if (!drained && quota.rows.length === 0 && timingRows.length === 0) {
    return false;
  }
  const minutes = REQUEST_STATS_INTERVAL_MS / 60_000;
  if (drained) {
    diagLog('req-stats', `top_ops window=${minutes}m total=${drained.total} ${drained.ops}`);
    diagLog('req-stats', `top_accounts window=${minutes}m total=${drained.total} ${drained.accounts}`);
  }
  for (const row of timingRows) {
    diagLog('req-stats', `latency window=${minutes}m ${row}`);
  }
  if (quota.agentMap) diagLog('req-stats', `agent_map window=${minutes}m ${quota.agentMap}`);
  for (const row of quota.rows) diagLog('req-stats', `ratelimit window=${minutes}m ${row}`);
  return true;
}

/** 启动定时输出；DIAG_LOG=0 时不起定时器。timer unref，不阻止退出 */
export function startRequestStatsReporter(): NodeJS.Timeout | undefined {
  if (!diagEnabled()) {
    return undefined;
  }
  const timer = setInterval(() => {
    flushRequestStats();
    flushLoopStats(); // AISLG-294
  }, REQUEST_STATS_INTERVAL_MS);
  timer.unref();
  return timer;
}
