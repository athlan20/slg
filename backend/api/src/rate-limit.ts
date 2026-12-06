// 按账号的高频查询限速（AISLG-295）：纯内存滑动窗口，单进程部署。
// 同一账号的所有连接合并计数；Agent 与网页分开计。配额见 common/src/rate-limit-config.ts。

import {
  RATE_LIMIT_IDLE_MS,
  RATE_LIMIT_QUOTAS,
  RATE_LIMIT_WINDOW_MS,
  type RateLimitRole,
} from '../../common/src/rate-limit-config';

export interface RateLimitDecision {
  allowed: boolean;
  /** 被拒时：最早一次请求过期还要多久（向上取整到 100ms） */
  retryAfterMs: number;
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

export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  /** 本统计周期的被拒次数：key = accountId:role:op */
  private rejects = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** 判断并（放行时）计数一次请求。被拒的请求不计入窗口 */
  check(accountId: string, role: RateLimitRole, op: number): RateLimitDecision {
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
    const opLimit = quota.perOp[op];
    let opList: number[] | undefined;
    if (opLimit !== undefined) {
      opList = bucket.ops.get(op);
      if (!opList) {
        opList = [];
        bucket.ops.set(op, opList);
      }
      prune(opList, cutoff);
    }
    let retry = 0;
    if (opList && opLimit !== undefined && opList.length >= opLimit) {
      retry = Math.max(retry, opList[0] + RATE_LIMIT_WINDOW_MS - now);
    }
    if (bucket.total.length >= quota.total) {
      retry = Math.max(retry, bucket.total[0] + RATE_LIMIT_WINDOW_MS - now);
    }
    if (retry > 0) {
      const rk = `${accountId}:${role}:${op}`;
      this.rejects.set(rk, (this.rejects.get(rk) ?? 0) + 1);
      return { allowed: false, retryAfterMs: ceil100(retry) };
    }
    bucket.total.push(now);
    opList?.push(now);
    return { allowed: true, retryAfterMs: 0 };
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
