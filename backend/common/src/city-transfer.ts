// 固定城联盟转让的纯规则（v162，AISLG-343）：发起时与确认时双重校验共用。
// 洛阳休战窗口外允许同盟内转让（不改变洛阳归属联盟，不重置政令）。
// 申请有效期 24h、单城冷却 48h 随 time_scale 缩放；同盟 24h 关系时长按现实时间计（与联盟协议一致）。

import type { ErrorCode } from './protocol';
import { BRANCH_AND_WILD_LIMIT, BRANCH_CITY_LIMIT, BRANCH_MIN_GOVERNMENT } from './branch-city';
import { DURABILITY_MAX, activeAt } from './protection';
import { scaledMs } from './time-scale';
import {
  CITY_TRANSFER_ALLY_MIN_MS,
  CITY_TRANSFER_COOLDOWN_MS,
  CITY_TRANSFER_TTL_MS,
} from './protocol-city-transfer';

export interface CityTransferEligibilityInput {
  now: Date;
  fromAccountId: string;
  toAccountId: string;
  isMain: boolean;
  isFixedCity: boolean;
  fromAllianceId: string | null;
  toAllianceId: string | null;
  fromJoinedAt: Date | null;
  toJoinedAt: Date | null;
  cityCooldownUntil: Date | null;
  targetMainGovernment: number;
  /** 接收方当前普通分城 + 固定城数（AISLG-370：上限 60） */
  targetSharedBranchCount: number;
  /** 接收方当前除主城外城池 + 全部城所属野地数（AISLG-370：上限 500） */
  targetTotalHoldingCount: number;
  durability: number;
  hasIncomingEnemy: boolean;
  hasActiveNpcAttack: boolean;
  hasActiveSiege: boolean;
  cityTruceUntil: Date | null;
  fromSelfTruceUntil: Date | null;
  /** 仅当 accounts.item_truce_city_id === city.id 时传入 item_truce_until；绝不可传 item_truce_next_at */
  cityItemTruceUntil: Date | null;
}

export interface CityTransferDenial {
  code: ErrorCode;
  data?: Record<string, unknown>;
}

function retryAfterSeconds(until: Date, now: Date): number {
  return Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000));
}

/** 双方同盟关系满足 24 小时的最早时刻（按较晚入盟时刻 + 24 小时现实时间） */
export function cityTransferAllyReadyAt(fromJoinedAt: Date, toJoinedAt: Date): Date {
  const laterMs = Math.max(fromJoinedAt.getTime(), toJoinedAt.getTime());
  return new Date(laterMs + CITY_TRANSFER_ALLY_MIN_MS);
}

/** 申请过期时刻（24 小时基准随 time_scale 缩放） */
export function cityTransferExpiresAt(now: Date): Date {
  return new Date(now.getTime() + scaledMs(CITY_TRANSFER_TTL_MS));
}

/** 成功转让后的单城冷却截止时刻（48 小时基准随 time_scale 缩放） */
export function cityTransferCooldownUntil(now: Date): Date {
  return new Date(now.getTime() + scaledMs(CITY_TRANSFER_COOLDOWN_MS));
}

/** 固定城转让条件校验（发起与确认复用）；通过返回 null，拒绝返回错误码与附加信息 */
export function checkCityTransferEligibility(input: CityTransferEligibilityInput): CityTransferDenial | null {
  if (input.fromAccountId === input.toAccountId) {
    return { code: 'INVALID_PARAMS' };
  }
  if (input.isMain || !input.isFixedCity) {
    return { code: 'TRANSFER_NOT_FIXED_CITY' };
  }
  if (!input.fromAllianceId || !input.toAllianceId || input.fromAllianceId !== input.toAllianceId) {
    return { code: 'TRANSFER_NOT_SAME_ALLIANCE' };
  }
  if (!input.fromJoinedAt || !input.toJoinedAt) {
    return { code: 'TRANSFER_NOT_SAME_ALLIANCE' };
  }
  const allyReadyAt = cityTransferAllyReadyAt(input.fromJoinedAt, input.toJoinedAt);
  if (allyReadyAt.getTime() > input.now.getTime()) {
    return {
      code: 'TRANSFER_ALLY_TOO_SHORT',
      data: { readyAt: allyReadyAt.toISOString(), retryAfterSeconds: retryAfterSeconds(allyReadyAt, input.now) },
    };
  }
  const cooldown = activeAt(input.cityCooldownUntil, input.now);
  if (cooldown) {
    return {
      code: 'TRANSFER_COOLDOWN',
      data: { cooldownUntil: cooldown.toISOString(), retryAfterSeconds: retryAfterSeconds(cooldown, input.now) },
    };
  }
  if (input.targetMainGovernment < BRANCH_MIN_GOVERNMENT) {
    return {
      code: 'TRANSFER_TARGET_GOV_LOW',
      data: { required: BRANCH_MIN_GOVERNMENT, actual: input.targetMainGovernment },
    };
  }
  if (input.targetSharedBranchCount >= BRANCH_CITY_LIMIT) {
    return {
      code: 'BRANCH_LIMIT',
      data: { count: input.targetSharedBranchCount, limit: BRANCH_CITY_LIMIT },
    };
  }
  if (input.targetTotalHoldingCount >= BRANCH_AND_WILD_LIMIT) {
    return {
      code: 'TERRITORY_TOTAL_LIMIT',
      data: { count: input.targetTotalHoldingCount, limit: BRANCH_AND_WILD_LIMIT },
    };
  }
  if (input.durability < DURABILITY_MAX) {
    return {
      code: 'TRANSFER_DURABILITY_LOW',
      data: { durability: input.durability, required: DURABILITY_MAX },
    };
  }
  if (input.hasIncomingEnemy || input.hasActiveNpcAttack || input.hasActiveSiege) {
    return { code: 'TRANSFER_UNDER_ATTACK' };
  }
  const truceUntil =
    activeAt(input.cityTruceUntil, input.now) ??
    activeAt(input.fromSelfTruceUntil, input.now) ??
    activeAt(input.cityItemTruceUntil, input.now);
  if (truceUntil) {
    return {
      code: 'TRANSFER_IN_TRUCE',
      data: { until: truceUntil.toISOString(), retryAfterSeconds: retryAfterSeconds(truceUntil, input.now) },
    };
  }
  return null;
}
