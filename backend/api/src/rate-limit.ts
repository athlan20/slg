// 按账号的高频查询限速（AISLG-295）：纯内存滑动窗口，单进程部署。
// 同一账号的所有连接合并计数；Agent 与网页分开计。配额见 common/src/rate-limit-config.ts；
// Agent 的配额按账号生效中的幕僚令张数动态计算（AISLG-318），由调用方在 check 的 quota 参数传入。

import { Op } from '../../common/src/protocol';
import {
  RATE_LIMIT_IDLE_MS,
  RATE_LIMIT_QUOTAS,
  RATE_LIMIT_WINDOW_MS,
  type RateLimitInfo,
  type RateLimitQuota,
  type RateLimitRole,
} from '../../common/src/rate-limit-config';

export interface RateLimitDecision {
  allowed: boolean;
  /** 实际计入单项额度的份数；拒绝或没有单项额度时为 0 */
  opUnits: number;
  /** 实际计入总量的份数；拒绝时为 0 */
  totalUnits: number;
  /** 被拒时：满足本次请求所需的等待时间（向上取整到 100ms） */
  retryAfterMs: number;
  /** 本次判定后的窗口快照；被拒时不扣减计数 */
  rateLimit: RateLimitInfo;
}

/** 单个账号 + 角色的窗口：总量与各限速 op 各一条时间戳队列 */
class Bucket {
  total: number[] = [];
  ops = new Map<number, number[]>();
  lastSeen = 0;
}

function prune(list: number[], cutoff: number): void {
  let i = 0;
  while (i < list.length && list[i] <= cutoff) {
    i += 1;
  }
  if (i > 0) {
    list.splice(0, i);
  }
}

const ceil100 = (ms: number): number => Math.max(100, Math.ceil(ms / 100) * 100);

/** 空队列视为已完全恢复；非空按最早一笔的精确到期毫秒，不取整 */
function nextRefillInMs(list: number[], now: number): number {
  return list.length === 0 ? 0 : list[0] + RATE_LIMIT_WINDOW_MS - now;
}

/** 生成判定后的窗口快照；仅被拒时带 limitedBy */
function snapshot(
  bucket: Bucket,
  quota: RateLimitQuota,
  opLimit: number | undefined,
  opList: number[] | undefined,
  now: number,
  limitedBy?: 'op' | 'total' | 'both',
): RateLimitInfo {
  const info: RateLimitInfo = {
    windowMs: RATE_LIMIT_WINDOW_MS,
    total: {
      limit: quota.total,
      remaining: Math.max(0, quota.total - bucket.total.length),
      nextRefillInMs: nextRefillInMs(bucket.total, now),
    },
  };
  if (opLimit !== undefined && opList !== undefined) {
    info.op = {
      limit: opLimit,
      remaining: Math.max(0, opLimit - opList.length),
      nextRefillInMs: nextRefillInMs(opList, now),
    };
  }
  if (limitedBy !== undefined) {
    info.limitedBy = limitedBy;
  }
  return info;
}

function calcCost(op: number, pointCount: number, detail: boolean): { keyOp: number; cost: number; totalCost: number } {
  // v178（AISLG-401）：全部批量协议限流统一收口为严格 1:1 扣费（同时作用于 op 与 total，拒绝零扣费）：
  // - GET_TILES 摘要共用 GET_WORLD_MAP 队列，详情共用 GET_TILE 队列，两者 op 与 total 均按去重坐标数 1:1 扣减（非法参数扣 1 份）；
  // - GET_CITIES_STATE 共用 GET_STATE 队列，op 与 total 均按查询城池数 1:1 扣减（非法参数与超上限防死锁扣 1 份）；
  // - BATCH_MARCH 按请求队数 1:1 扣减 total 总额度（非法参数扣 1 份）。
  const isBatchOp = op === Op.GET_TILES || op === Op.GET_CITIES_STATE || op === Op.BATCH_MARCH;
  const units = isBatchOp ? Math.max(1, pointCount) : 1;
  const keyOp = op === Op.GET_TILES
    ? (detail ? Op.GET_TILE : Op.GET_WORLD_MAP)
    : op === Op.GET_CITIES_STATE
      ? Op.GET_STATE
      : op;
  const cost = op === Op.GET_TILES || op === Op.GET_CITIES_STATE ? units : 1;
  return { keyOp, cost, totalCost: units };
}

export class RateLimiter {
  private buckets = new Map<string, Bucket>();

  constructor(private readonly now: () => number = Date.now) {}

  /** 只读预判当前是否至少能放行指定份数（不扣费、不建新桶）；用于在查库校验归属前短路零余额请求。 */
  canAfford(
    accountId: string,
    role: RateLimitRole,
    op: number,
    pointCount = 1,
    detail = false,
    quota: RateLimitQuota = RATE_LIMIT_QUOTAS[role],
  ): boolean {
    const { keyOp, cost, totalCost } = calcCost(op, pointCount, detail);
    const opLimit = quota.perOp[keyOp];
    const bucket = this.buckets.get(`${accountId}:${role}`);
    if (!bucket) {
      return (opLimit === undefined || cost <= opLimit) && totalCost <= quota.total;
    }
    const cutoff = this.now() - RATE_LIMIT_WINDOW_MS;
    prune(bucket.total, cutoff);
    const opList = opLimit !== undefined ? bucket.ops.get(keyOp) : undefined;
    if (opList) {
      prune(opList, cutoff);
    }
    const opOk = opLimit === undefined || (opList?.length ?? 0) + cost <= opLimit;
    return opOk && bucket.total.length + totalCost <= quota.total;
  }

  /** 判断并（放行时）计数一次请求。被拒的请求不计入窗口。quota 缺省取该角色的基础配额 */
  check(
    accountId: string,
    role: RateLimitRole,
    op: number,
    pointCount = 1,
    detail = false,
    quota: RateLimitQuota = RATE_LIMIT_QUOTAS[role],
  ): RateLimitDecision {
    const now = this.now();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    const key = `${accountId}:${role}`;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = new Bucket();
      this.buckets.set(key, bucket);
    }
    bucket.lastSeen = now;
    prune(bucket.total, cutoff);
    const { keyOp, cost, totalCost } = calcCost(op, pointCount, detail);
    const opLimit = quota.perOp[keyOp];
    let opList: number[] | undefined;
    if (opLimit !== undefined) {
      opList = bucket.ops.get(keyOp);
      if (!opList) {
        opList = [];
        bucket.ops.set(keyOp, opList);
      }
      prune(opList, cutoff);
    }
    // 当前余额可能非零但不足整批。需要等到缺少的最后一份过期才能重试。
    const deficit = opList && opLimit !== undefined ? opList.length + cost - opLimit : 0;
    const opExceeded = deficit > 0;
    // 批量协议 total 同样按 1:1 扣减；队列里已多于当前上限（幕僚令到期降额）时要等多出来的那些过期
    const totalDeficit = bucket.total.length + totalCost - quota.total;
    const totalExceeded = totalDeficit > 0;
    let retry = 0;
    if (opExceeded && opList !== undefined) {
      const opIdx = Math.min(deficit, opList.length) - 1;
      retry = Math.max(retry, opIdx >= 0 ? opList[opIdx] + RATE_LIMIT_WINDOW_MS - now : RATE_LIMIT_WINDOW_MS);
    }
    if (totalExceeded) {
      const totalIdx = Math.min(totalDeficit, bucket.total.length) - 1;
      retry = Math.max(retry, totalIdx >= 0 ? bucket.total[totalIdx] + RATE_LIMIT_WINDOW_MS - now : RATE_LIMIT_WINDOW_MS);
    }
    if (retry > 0) {
      const limitedBy = opExceeded && totalExceeded ? 'both' : opExceeded ? 'op' : 'total';
      return {
        allowed: false,
        opUnits: 0,
        totalUnits: 0,
        retryAfterMs: ceil100(retry),
        rateLimit: snapshot(bucket, quota, opLimit, opList, now, limitedBy),
      };
    }
    for (let i = 0; i < totalCost; i++) bucket.total.push(now);
    for (let i = 0; i < cost; i++) opList?.push(now);
    return {
      allowed: true,
      opUnits: opList ? cost : 0,
      totalUnits: totalCost,
      retryAfterMs: 0,
      rateLimit: snapshot(bucket, quota, opLimit, opList, now),
    };
  }

  /** 回收空闲账号条目；返回回收数量 */
  sweep(): number {
    const cutoff = this.now() - RATE_LIMIT_IDLE_MS;
    let removed = 0;
    for (const [key, bucket] of this.buckets) {
      if (bucket.lastSeen <= cutoff) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  size(): number {
    return this.buckets.size;
  }

  /** 启动定时回收；timer unref，不阻止退出 */
  startSweeper(): NodeJS.Timeout {
    const timer = setInterval(() => this.sweep(), RATE_LIMIT_IDLE_MS);
    timer.unref();
    return timer;
  }
}

/** 进程级单例 */
export const rateLimiter = new RateLimiter();
let sweeper: NodeJS.Timeout | undefined;
export function ensureRateLimitSweeper(): void {
  sweeper ??= rateLimiter.startSweeper();
}
