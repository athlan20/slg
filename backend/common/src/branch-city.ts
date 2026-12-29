// 城池占领资格由 API 初核、Worker 到达复核、集结与转让共用。
// AISLG-370：每账号普通分城与固定城共用 60 座分城上限（取消普通 5 座限制，不含主城与存量旧名城）；
// 除主城外的城池加账号下所有城（含主城）所属野地合计最多 500，保留单城官府野地上限，不回收已有资产。

import type { FamousTenureDenial, FamousTenureState } from './famous-tenure';
import { checkFamousTenure } from './famous-tenure';

/** 占领 NPC 城所需的主城官府最低等级 */
export const BRANCH_MIN_GOVERNMENT = 3;
/** AISLG-370：普通分城与固定城共用分城上限 60 座（不含主城与存量旧名城）。 */
export const BRANCH_CITY_LIMIT = 60;
/** AISLG-370：除主城外的城池加所有城所属野地合计上限 500。 */
export const BRANCH_AND_WILD_LIMIT = 500;
/** 兼容常量：v143 曾用 -1 表示无限；v173（AISLG-370）起分城上限改为 BRANCH_CITY_LIMIT（60）。 */
export const BRANCH_LIMIT_UNLIMITED = -1;

export type OwnedCityKind = 'main' | 'ordinary' | 'fixed' | 'legacy';

export function ownedCityKind(isMain: boolean, fixedCityId: number | null, famousName: string | null): OwnedCityKind {
  if (isMain) return 'main';
  if (fixedCityId !== null) return 'fixed';
  return famousName !== null ? 'legacy' : 'ordinary';
}

export type HoldingCapDenial = 'BRANCH_LIMIT' | 'TERRITORY_TOTAL_LIMIT';

/** 分城 60 与合计 500 上限检查（ordinary/fixed 传 sharedBranchCount；所有非主城传 totalHoldingCount）。 */
export function branchHoldingDenial(args: {
  sharedBranchCount?: number;
  totalHoldingCount?: number;
}): HoldingCapDenial | null {
  if (args.sharedBranchCount !== undefined && args.sharedBranchCount >= BRANCH_CITY_LIMIT) {
    return 'BRANCH_LIMIT';
  }
  if (args.totalHoldingCount !== undefined && args.totalHoldingCount >= BRANCH_AND_WILD_LIMIT) {
    return 'TERRITORY_TOTAL_LIMIT';
  }
  return null;
}

export function ordinaryBranchDenial(
  mainGovernment: number,
  sharedBranchCount: number,
  totalHoldingCount = 0,
): 'GOVERNMENT_TOO_LOW' | HoldingCapDenial | null {
  if (mainGovernment < BRANCH_MIN_GOVERNMENT) return 'GOVERNMENT_TOO_LOW';
  return branchHoldingDenial({ sharedBranchCount, totalHoldingCount });
}

/** 固定城登记优先；旧名城及势力特殊 NPC 沿用现季限制。 */
export function npcCityOccupyKind(fixed: boolean, npc: { famous?: unknown; faction?: unknown }): 'fixed' | 'ordinary' | 'legacy' | 'special' {
  if (fixed) return 'fixed';
  if (npc.famous) return 'legacy';
  return npc.faction ? 'special' : 'ordinary';
}

/** 兼容函数：v173（AISLG-370）起普通分城与固定城共用 60 座上限。 */
export function branchCityLimit(_mainGovernmentLevel: number): number {
  return BRANCH_CITY_LIMIT;
}

/** 城池等级 = 该城官府等级（未建官府按 0；旧列 cities.level 恒为 1，不再作为展示口径） */
export function cityLevelOf(governmentLevel: number): number {
  return Math.max(0, Math.floor(governmentLevel));
}

/** 放弃分城后的冷却天数 = 放弃时的官府等级（参考旧游戏 discardCity；未建官府按 1 天）。调用方再按时间缩放换算 */
export function discardCooldownDays(governmentLevel: number): number {
  return Math.max(1, Math.floor(Math.max(0, governmentLevel)));
}

/** 无主 NPC 城占领资格拒绝原因（主城官府门槛 / 不可占领 / 名额 / 合计上限 / 旧名城 / 放弃冷却 / 目标等级）。 */
export type NpcCityOccupyDenial =
  | 'GOVERNMENT_TOO_LOW'
  | 'NPC_CITY_NOT_OCCUPIABLE'
  | HoldingCapDenial
  | 'DISCARD_COOLDOWN'
  | 'TARGET_LEVEL_TOO_HIGH'
  | FamousTenureDenial;

/** 玩家分城（含固定城与存量旧名城）占领资格拒绝原因：AISLG-369 起不比较任何官府等级。 */
export type PlayerBranchOccupyDenial = HoldingCapDenial | FamousTenureDenial;

export type OccupyCityDenial = NpcCityOccupyDenial | PlayerBranchOccupyDenial;

/** 占领无主 NPC 城（含固定城）的资格判定：主城官府 ≥ 3、出发城官府 ≥ 目标城等级；
 *  普通与固定目标共用 60 座名额，所有非主城占领受 500 合计上限约束；旧名城/放弃冷却按原规则。 */
export function checkOccupyNpcCity(args: {
  mainGovernment: number;
  fromGovernment: number;
  targetLevel: number;
  discardCooldown?: boolean;
  /** 目标是否允许被占领（特殊 NPC、停用的旧名城为 false；缺省 true） */
  occupiable?: boolean;
  /** 普通分城 + 固定城 共用计数（普通与固定目标传入；旧名城不计入 60） */
  sharedBranchCount?: number;
  /** 除主城外的城池 + 全部城所属野地合计（任何非主城占领均传入） */
  totalHoldingCount?: number;
  famous?: FamousTenureState;
  /** 判定用的当前时刻（与其它锁内判定同口径；缺省取进程当前时刻） */
  now?: Date;
}): NpcCityOccupyDenial | null {
  if (args.mainGovernment < BRANCH_MIN_GOVERNMENT) {
    return 'GOVERNMENT_TOO_LOW';
  }
  if (args.occupiable === false) {
    return 'NPC_CITY_NOT_OCCUPIABLE';
  }
  const capDenial = branchHoldingDenial({
    sharedBranchCount: args.sharedBranchCount,
    totalHoldingCount: args.totalHoldingCount,
  });
  if (capDenial) {
    return capDenial;
  }
  const famousDenial = args.famous ? checkFamousTenure(args.famous, args.now ?? new Date()) : null;
  if (famousDenial) {
    return famousDenial;
  }
  if (args.discardCooldown) {
    return 'DISCARD_COOLDOWN';
  }
  if (args.targetLevel > args.fromGovernment) {
    return 'TARGET_LEVEL_TOO_HIGH';
  }
  return null;
}

/** 占领其他玩家分城（含普通分城、固定城与存量旧名城）的资格判定（AISLG-369 / AISLG-370）：
 *  不比较出发城与目标城官府等级，也不要求主城官府 ≥ 3；保留 60 分城共用名额、500 合计上限与旧名城资格。
 *  主城不可占领、同盟 / 保护 / 免战等由调用方先行判定。 */
export function checkOccupyPlayerBranch(args: {
  /** 普通分城 + 固定城 共用计数（普通与固定目标传入；旧名城不计入 60） */
  sharedBranchCount?: number;
  /** 除主城外的城池 + 全部城所属野地合计（普通 / 固定 / 旧名城均传入） */
  totalHoldingCount?: number;
  famous?: FamousTenureState;
  /** 判定用的当前时刻（与其它锁内判定同口径；缺省取进程当前时刻） */
  now?: Date;
}): PlayerBranchOccupyDenial | null {
  const capDenial = branchHoldingDenial({
    sharedBranchCount: args.sharedBranchCount,
    totalHoldingCount: args.totalHoldingCount,
  });
  if (capDenial) {
    return capDenial;
  }
  const famousDenial = args.famous ? checkFamousTenure(args.famous, args.now ?? new Date()) : null;
  if (famousDenial) {
    return famousDenial;
  }
  return null;
}
