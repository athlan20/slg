// 联盟资源求助与捐助（v168，AISLG-350）的纯规则函数（无数据库依赖，供 API / Worker / 单测共用）。

import { marketAfterFee, isMarketResource } from './market';
import { scaledRate } from './time-scale';
import {
  HELP_COOLDOWN_MS,
  HELP_DONATE_MIN_GOVERNMENT,
  HELP_DONATE_MIN_JOIN_MS,
  HELP_MIN_AMOUNT,
  HELP_TIER_LIMITS,
  HELP_TTL_MS,
  type HelpResource,
  type HelpTierBase,
} from './protocol-alliance-help';

const BEIJING_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

export function isHelpResource(value: unknown): value is HelpResource {
  return isMarketResource(value);
}

/** 按主城官府等级取基础额度档位（1–5 / 6–10 / 11–15 / 16+；0 级归入最低档） */
export function helpTierForGovernment(governmentLevel: number): HelpTierBase {
  const lv = Math.max(1, Math.floor(governmentLevel));
  if (lv <= 5) return HELP_TIER_LIMITS[0];
  if (lv <= 10) return HELP_TIER_LIMITS[1];
  if (lv <= 15) return HELP_TIER_LIMITS[2];
  return HELP_TIER_LIMITS[3];
}

/** 按主城官府等级计算实际受助上限（随 scaledRate(1) 全局时间缩放） */
export function helpLimitsForGovernment(
  governmentLevel: number,
  rate: number = scaledRate(1),
): { singleLimit: number; dailyLimit: number } {
  const tier = helpTierForGovernment(governmentLevel);
  const effectiveRate = Math.max(1, rate);
  return {
    singleLimit: Math.floor(tier.singleLimit * effectiveRate),
    dailyLimit: Math.floor(tier.dailyLimit * effectiveRate),
  };
}

/** 计算给定时刻对应的北京日（UTC+8）00:00:00 的 UTC Date */
export function beijingDayStartUtc(now: Date): Date {
  const shiftedMs = now.getTime() + BEIJING_OFFSET_MS;
  const startShiftedMs = Math.floor(shiftedMs / DAY_MS) * DAY_MS;
  return new Date(startShiftedMs - BEIJING_OFFSET_MS);
}

/** 下一个北京日 00:00:00 的 UTC Date */
export function nextBeijingDayStartUtc(now: Date): Date {
  return new Date(beijingDayStartUtc(now).getTime() + DAY_MS);
}

/** 捐助 5% 运输损耗（向下取整，直接复用交易所 marketAfterFee 口径） */
export function helpDonationAfterFee(amount: number): { delivered: number; fee: number } {
  return marketAfterFee(amount);
}

/** 发起求助冷却截止时刻（现实时间 +4h） */
export function helpCooldownUntil(lastCreatedAt: Date | null, now: Date): Date | null {
  if (!lastCreatedAt) return null;
  const untilMs = lastCreatedAt.getTime() + HELP_COOLDOWN_MS;
  return untilMs > now.getTime() ? new Date(untilMs) : null;
}

/** 求助过期时刻（现实时间 +12h） */
export function helpExpiresAt(createdAt: Date): Date {
  return new Date(createdAt.getTime() + HELP_TTL_MS);
}

/** 捐助入盟时长门槛达标时刻（现实时间 +24h） */
export function helpJoinEligibleAt(joinedAt: Date): Date {
  return new Date(joinedAt.getTime() + HELP_DONATE_MIN_JOIN_MS);
}

/** 判断捐助方是否满足官府等级与入盟时长门槛 */
export function checkDonateEligibility(
  governmentLevel: number,
  joinedAt: Date | null,
  now: Date,
): {
  eligible: boolean;
  reason: 'government' | 'join_time' | null;
  joinEligibleAt: Date | null;
  retryAfterSeconds: number;
} {
  const gov = Math.max(0, Math.floor(governmentLevel));
  if (gov < HELP_DONATE_MIN_GOVERNMENT) {
    return {
      eligible: false,
      reason: 'government',
      joinEligibleAt: joinedAt ? helpJoinEligibleAt(joinedAt) : null,
      retryAfterSeconds: 0,
    };
  }
  if (!joinedAt) {
    return {
      eligible: false,
      reason: 'join_time',
      joinEligibleAt: null,
      retryAfterSeconds: Math.ceil(HELP_DONATE_MIN_JOIN_MS / 1000),
    };
  }
  const eligibleAt = helpJoinEligibleAt(joinedAt);
  const remainMs = eligibleAt.getTime() - now.getTime();
  if (remainMs > 0) {
    return {
      eligible: false,
      reason: 'join_time',
      joinEligibleAt: eligibleAt,
      retryAfterSeconds: Math.max(1, Math.ceil(remainMs / 1000)),
    };
  }
  return {
    eligible: true,
    reason: null,
    joinEligibleAt: eligibleAt,
    retryAfterSeconds: 0,
  };
}

/** 校验发起求助数量 */
export function validateHelpRequestAmount(
  amount: unknown,
  singleLimit: number,
  dailyRemaining: number,
):
  | { ok: true; amount: number }
  | { ok: false; code: 'INVALID_PARAMS' | 'HELP_SINGLE_LIMIT' | 'HELP_DAILY_LIMIT'; limit?: number } {
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < HELP_MIN_AMOUNT) {
    return { ok: false, code: 'INVALID_PARAMS' };
  }
  if (amount > singleLimit) {
    return { ok: false, code: 'HELP_SINGLE_LIMIT', limit: singleLimit };
  }
  if (amount > dailyRemaining) {
    return { ok: false, code: 'HELP_DAILY_LIMIT', limit: Math.max(0, dailyRemaining) };
  }
  return { ok: true, amount };
}
