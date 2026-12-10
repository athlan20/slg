// 战功榜的计分规则（v129，AISLG-302）。纯函数，不碰数据库；落库见 pvp-merit-db.ts。
// 口径（需求原文）：
// - 攻方攻破有守军的玩家城（战斗回合数 > 0 且攻方赢）：基础战功 10；空城（0 回合就赢）基础 0；
// - 夺下一座玩家分城（换主那一次）：额外 +50，与攻破基础分分开算，不占每日额度、每次夺城都给；
// - 攻破分与夺城分各自 floor(分值 × pvpLevelFactor(攻方官府, 守方官府)) 后相加；
// - 同一攻方账号打同一守方账号，每个北京日只有第 1 次攻破计战功（夺城 +50 不受此限）（日界线与每日掠夺同口径 arenaDayIndex）；
// - 攻方输、被打退、野地、NPC 城、势力、黄巾都不计。只有荣誉，没有任何资源 / 数值奖励。

import { pvpLevelFactor } from './protection';

/** 攻破有守军的玩家城的基础战功 */
export const PVP_MERIT_BASE = 10;
/** 夺下一座玩家分城的额外战功（夺城那一次一次性加） */
export const PVP_MERIT_CAPTURE_BONUS = 50;
/** 同一攻方对同一守方账号，每个北京日计攻破战功的次数上限（夺城加成不受限） */
export const PVP_MERIT_DAILY_PAIR_CAP = 1;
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

/** 攻破基础分（未乘系数）：攻方赢且回合数 > 0 才有；受每日次数限制 */
export function pvpMeritAttackBase(input: Pick<PvpMeritInput, 'attackerWon' | 'rounds'>): number {
  return input.attackerWon && input.rounds > 0 ? PVP_MERIT_BASE : 0;
}

/** 夺城加成（未乘系数）：攻方赢且换主才有；不受每日次数限制 */
export function pvpMeritCaptureBase(input: Pick<PvpMeritInput, 'attackerWon' | 'captured'>): number {
  return input.attackerWon && input.captured ? PVP_MERIT_CAPTURE_BONUS : 0;
}

/** 乘等级差系数并向下取整 */
function scaled(base: number, input: PvpMeritInput): number {
  return base > 0 ? Math.floor(base * pvpLevelFactor(input.attackerGovernment, input.defenderGovernment)) : 0;
}

/** 攻破分（含等级差衰减，不含每日上限，上限在落库时判） */
export function pvpMeritAttackOf(input: PvpMeritInput): number {
  return scaled(pvpMeritAttackBase(input), input);
}

/** 夺城分（含等级差衰减） */
export function pvpMeritCaptureOf(input: PvpMeritInput): number {
  return scaled(pvpMeritCaptureBase(input), input);
}

/** 一次战斗的战功合计（不含每日上限） */
export function pvpMeritOf(input: PvpMeritInput): number {
  return pvpMeritAttackOf(input) + pvpMeritCaptureOf(input);
}
