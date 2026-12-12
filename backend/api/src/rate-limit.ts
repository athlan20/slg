// 按账号的高频查询限速（AISLG-295）：纯内存滑动窗口，单进程部署。
// 同一账号的所有连接合并计数；Agent 与网页分开计。配额见 common/src/rate-limit-config.ts。

import { Op } from '../../common/src/protocol';
import { TILES_PER_MAP_UNIT } from '../../common/src/batch-tiles';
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

export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  /** 本统计周期的被拒次数：key = accountId:role:op */
  private rejects = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** 判断并（放行时）计数一次请求。被拒的请求不计入窗口 */
  check(accountId: string, role: RateLimitRole, op: number, pointCount = 1, detail = false): RateLimitDecision {
    const now = this.now();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    const key = `${accountId}:${role}`;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = new Bucket();
      this.buckets.set(key, bucket);
    }
    bucket.lastSeen = now;
    const quota = RATE_LIMIT_QUOTAS[role];
    prune(bucket.total, cutoff);
    // 摘要共用地图队列，详情共用单格队列。无效批次与普通无效请求一样计一份。
    const keyOp = op === Op.GET_TILES ? (detail ? Op.GET_TILE : Op.GET_WORLD_MAP) : op;
    const unit = detail ? 1 : TILES_PER_MAP_UNIT;
    const cost = op === Op.GET_TILES ? Math.max(1, Math.ceil(pointCount / unit)) : 1;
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
    const totalExceeded = bucket.total.length >= quota.total;
    let retry = 0;
    if (opExceeded && opList !== undefined) {
      retry = Math.max(retry, opList[deficit - 1] + RATE_LIMIT_WINDOW_MS - now);
    }
    if (totalExceeded) {
      retry = Math.max(retry, bucket.total[0] + RATE_LIMIT_WINDOW_MS - now);
    }
    if (retry > 0) {
      const rk = `${accountId}:${role}:${op}`;
      this.rejects.set(rk, (this.rejects.get(rk) ?? 0) + 1);
      const limitedBy = opExceeded && totalExceeded ? 'both' : opExceeded ? 'op' : 'total';
      return {
        allowed: false,
        retryAfterMs: ceil100(retry),
        rateLimit: snapshot(bucket, quota, opLimit, opList, now, limitedBy),
      };
    }
    bucket.total.push(now);
    for (let i = 0; i < cost; i++) opList?.push(now);
    return {
      allowed: true,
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

  /** 取出被拒统计前 N 名（账号:角色:op=次数）并清零；没有被拒时返回 null */
  drainRejects(top = 10): string | null {
    if (this.rejects.size === 0) {
      return null;
    }
    const text = [...this.rejects.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, top)
      .map(([k, n]) => `${k}=${n}`)
      .join(' ');
    this.rejects = new Map();
    return text;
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
