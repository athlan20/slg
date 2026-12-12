// 请求计数诊断（AISLG-282）：按 op、按账号累计 WS 请求次数，每 5 分钟输出前 10 并清零，
// 用来找出把连接池打满的高频来源。输出前缀 [req-stats]，走 diagLog（DIAG_LOG=0 时不计数不输出）。
// 账号用 accountId 而不是用户名：accountId 恒有值且唯一，用户名可能为空（第三方登录）或重名，
// 需要对应人时用 accountId 回查账号表即可。未登录连接（LOGIN 等）按 'anon' 记。

import { diagEnabled, diagLog } from '../../common/src/diag-log';
import { flushLoopStats } from './loop-monitor';
import { requestTiming } from './request-timing';
import { rateLimiter, type RateLimitDecision } from './rate-limit';

export const REQUEST_STATS_INTERVAL_MS = 5 * 60_000;
export const REQUEST_STATS_TOP = 10;
export const ANON_KEY = 'anon';

export class RequestStats {
  private byOp = new Map<number, number>();
  private byAccount = new Map<string, number>();
  private total = 0;
  private map = this.emptyMapCounts();

  private emptyMapCounts() {
    return { allowed: 0, op: 0, total: 0, both: 0, waitLe1s: 0, waitLe10s: 0, waitGt10s: 0, maxMs: 0 };
  }

  /** 只看 Agent 地图请求，按判定计数，放行后业务失败也算消耗配额。 */
  recordMap(decision: RateLimitDecision): void {
    const { limitedBy } = decision.rateLimit;
    if (!limitedBy) {
      this.map.allowed++;
      return;
    }
    this.map[limitedBy]++;
    const ms = decision.retryAfterMs;
    if (ms <= 1000) this.map.waitLe1s++;
    else if (ms <= 10000) this.map.waitLe10s++;
    else this.map.waitGt10s++;
    this.map.maxMs = Math.max(this.map.maxMs, ms);
  }

  drainMap(): string | null {
    const m = this.map;
    if (!(m.allowed || m.op || m.total || m.both)) return null;
    this.map = this.emptyMapCounts();
    return `allowed=${m.allowed} op_only=${m.op} total_only=${m.total} both=${m.both} ` +
      `wait_le_1s=${m.waitLe1s} wait_1_to_10s=${m.waitLe10s} wait_gt_10s=${m.waitGt10s} max_ms=${m.maxMs}`;
  }

  record(op: number, accountId: string | null): void {
    this.total += 1;
    this.byOp.set(op, (this.byOp.get(op) ?? 0) + 1);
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

export function recordAgentMap(decision: RateLimitDecision): void {
  if (diagEnabled()) stats.recordMap(decision);
}

/** 输出一轮统计；返回是否输出过，便于测试 */
export function flushRequestStats(source: RequestStats = stats): boolean {
  const drained = source.drain();
  if (!drained) {
    return false;
  }
  const minutes = REQUEST_STATS_INTERVAL_MS / 60_000;
  diagLog('req-stats', `top_ops window=${minutes}m total=${drained.total} ${drained.ops}`);
  diagLog('req-stats', `top_accounts window=${minutes}m total=${drained.total} ${drained.accounts}`);
  // AISLG-293：按 p95 排前 10 的 op 耗时（毫秒），wait_p95 = 等池连接耗时的 p95
  const timing = requestTiming.drain();
  if (timing) {
    diagLog('req-stats', `latency window=${minutes}m ${timing}`);
  }
  const map = source.drainMap();
  if (map) diagLog('req-stats', `agent_map window=${minutes}m ${map}`);
  // AISLG-295：被拒次数前 10（账号:角色:op）
  const rejected = rateLimiter.drainRejects();
  if (rejected) {
    diagLog('req-stats', `ratelimit window=${minutes}m ${rejected}`);
  }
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
