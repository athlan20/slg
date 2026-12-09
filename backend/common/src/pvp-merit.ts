// 战功榜的计分规则（v129，AISLG-302）。纯函数，不碰数据库；落库见 pvp-merit-db.ts。
// 口径（需求原文）：
// - 攻方攻破有守军的玩家城（战斗回合数 > 0 且攻方赢）：基础战功 10；空城（0 回合就赢）基础 0；
// - 夺下一座玩家分城（换主那一次）：基础额外 +50；
// - 实际战功 = floor(基础 × pvpLevelFactor(攻方官府, 守方官府))；
// - 同一攻方账号打同一守方账号，每个北京日只有前 3 次计战功（日界线与每日掠夺同口径 arenaDayIndex）；
// - 攻方输、被打退、野地、NPC 城、势力、黄巾都不计。只有荣誉，没有任何资源 / 数值奖励。

import { pvpLevelFactor } from './protection';

/** 攻破有守军的玩家城的基础战功 */
export const PVP_MERIT_BASE = 10;
/** 夺下一座玩家分城的额外战功（夺城那一次一次性加） */
export const PVP_MERIT_CAPTURE_BONUS = 50;
/** 同一攻方对同一守方账号，每个北京日计战功的次数上限 */
export const PVP_MERIT_DAILY_PAIR_CAP = 3;
/** 战功榜称号用的榜种展示名 */
export const PVP_MERIT_KIND_LABEL = '战功榜';

export interface PvpMeritInput {
  /** 攻方是否赢下这场战斗 */
  attackerWon: boolean;
  /** 战斗回合数（0 = 空城，守方没有任何可战部队） */
  rounds: number;
  /** 本次是否夺下了一座玩家分城（换主） */
  captured: boolean;
  attackerGovernment: number;
  defenderGovernment: number;
}

/** 未计入每日上限前的基础战功（未乘等级差系数）；攻方输一律 0 */
export function pvpMeritBase(input: Pick<PvpMeritInput, 'attackerWon' | 'rounds' | 'captured'>): number {
  if (!input.attackerWon) {
    return 0;
  }
  return (input.rounds > 0 ? PVP_MERIT_BASE : 0) + (input.captured ? PVP_MERIT_CAPTURE_BONUS : 0);
}

/** 一次战斗的战功（含等级差衰减、向下取整）；不含每日上限，上限在落库时判 */
export function pvpMeritOf(input: PvpMeritInput): number {
  const base = pvpMeritBase(input);
  if (base <= 0) {
    return 0;
  }
  return Math.floor(base * pvpLevelFactor(input.attackerGovernment, input.defenderGovernment));
}
