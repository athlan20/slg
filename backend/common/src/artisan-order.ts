// 能工巧匠令（AISLG-363）：道具规则常量与纯函数。
// 道具定义在 items.ts（id = artisan_order），背包存取走 items-db.ts，
// 每日使用额度读写见 artisan-order-db.ts，建筑加速 / 连升顺延见 artisan-order-build.ts。
// 每张减去 30 分钟实际剩余施工时间；仅支持自己的主城 / 分城里的四种资源建筑与官府的在建任务；
// 每账号每个游戏日最多成功使用 10 张（与其它道具各自独立计数）。

import { arenaDayIndex, arenaNextDayAt } from './arena';

export const ARTISAN_ORDER_ID = 'artisan_order' as const;
/** 每张缩短的实际剩余施工时间（毫秒）：30 分钟，按真实时钟直接扣减 due_at */
export const ARTISAN_ORDER_REDUCE_MS = 30 * 60 * 1000;
/** 每账号每个游戏日的成功使用上限（与其它道具独立计数） */
export const ARTISAN_ORDER_DAILY_LIMIT = 10;
/** 可用本道具加速的建築类型：四种资源生产建筑与官府（不含城墙、军营、研究、征兵等） */
export const ARTISAN_ORDER_KINDS = ['farm', 'lumber_mill', 'quarry', 'iron_mine', 'government'] as const;
export type ArtisanOrderKind = (typeof ARTISAN_ORDER_KINDS)[number];

export function isArtisanOrderKind(kind: unknown): kind is ArtisanOrderKind {
  return typeof kind === 'string' && (ARTISAN_ORDER_KINDS as readonly string[]).includes(kind);
}

/** 能工巧匠令每日使用额度视图（GET_ITEMS / GET_STATE / GET_DAILY / USE_ITEM 共用） */
export interface ArtisanOrderDailyView {
  /** 今日已成功使用张数 */
  used: number;
  /** 每日上限（10） */
  limit: number;
  /** 今日剩余可用张数 */
  remaining: number;
  /** 下一次额度重置时刻（ISO 8601，按游戏日 / arenaDayIndex 口径） */
  resetAt: string;
}

/** 由某游戏日已用次数组装对外视图；used 超出范围时按 0..limit 夹取 */
export function artisanOrderDailyView(used: number, now: Date): ArtisanOrderDailyView {
  const count = Math.max(0, Math.min(ARTISAN_ORDER_DAILY_LIMIT, Math.floor(Number.isFinite(used) ? used : 0)));
  return {
    used: count,
    limit: ARTISAN_ORDER_DAILY_LIMIT,
    remaining: ARTISAN_ORDER_DAILY_LIMIT - count,
    resetAt: arenaNextDayAt(now).toISOString(),
  };
}

/** 某时刻所属游戏日序号（与竞技场 / 掠夺每日次数同口径） */
export function artisanOrderDay(now: Date): number {
  return arenaDayIndex(now);
}

/** 单次加速的纯计算：返回当前级剩余时间（毫秒）、是否立即完成、顺延到后续连升级的毫秒数 */
export function planArtisanAcceleration(
  remainingMs: number,
  reduceMs: number = ARTISAN_ORDER_REDUCE_MS,
): { remainingBeforeMs: number; remainingAfterMs: number; completes: boolean; spilloverMs: number } {
  const before = Math.max(0, Math.floor(remainingMs));
  const after = before - reduceMs;
  return {
    remainingBeforeMs: before,
    remainingAfterMs: Math.max(0, after),
    completes: after <= 0,
    spilloverMs: after < 0 ? -after : 0,
  };
}
