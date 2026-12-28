// 城池占领资格由 API 初核、Worker 到达复核共用。固定城独立争夺，旧名城保留原有限制；
// 普通分城按账号同时持有数计，主城、固定城及旧名城不占这个名额。

import type { FamousTenureDenial, FamousTenureState } from './famous-tenure';
import { checkFamousTenure } from './famous-tenure';

/** 占领 NPC 城所需的主城官府最低等级 */
export const BRANCH_MIN_GOVERNMENT = 3;
/** branch.limit 的无限值（v143，AISLG-316）：取消分城数量上限后由 GET_STATE / SET_CAPITAL 固定下发 */
export const BRANCH_LIMIT_UNLIMITED = -1;
/** AISLG-341：普通分城同时持有上限，主城、固定城、旧名城不计入。 */
export const ORDINARY_BRANCH_LIMIT = 5;

export type OwnedCityKind = 'main' | 'ordinary' | 'fixed' | 'legacy';

export function ownedCityKind(isMain: boolean, fixedCityId: number | null, famousName: string | null): OwnedCityKind {
  if (isMain) return 'main';
  if (fixedCityId !== null) return 'fixed';
  return famousName !== null ? 'legacy' : 'ordinary';
}

export function ordinaryBranchDenial(mainGovernment: number, ordinaryCount: number): 'GOVERNMENT_TOO_LOW' | 'BRANCH_LIMIT' | null {
  if (mainGovernment < BRANCH_MIN_GOVERNMENT) return 'GOVERNMENT_TOO_LOW';
  return ordinaryCount >= ORDINARY_BRANCH_LIMIT ? 'BRANCH_LIMIT' : null;
}

/** 固定城登记优先；旧名城及势力特殊 NPC 沿用现季限制。 */
export function npcCityOccupyKind(fixed: boolean, npc: { famous?: unknown; faction?: unknown }): 'fixed' | 'ordinary' | 'legacy' | 'special' {
  if (fixed) return 'fixed';
  if (npc.famous) return 'legacy';
  return npc.faction ? 'special' : 'ordinary';
}

/** 兼容函数：v143 起分城数量无上限，恒返回 BRANCH_LIMIT_UNLIMITED（-1） */
export function branchCityLimit(_mainGovernmentLevel: number): number {
  return BRANCH_LIMIT_UNLIMITED;
}

/** 城池等级 = 该城官府等级（未建官府按 0；旧列 cities.level 恒为 1，不再作为展示口径） */
export function cityLevelOf(governmentLevel: number): number {
  return Math.max(0, Math.floor(governmentLevel));
}

/** 放弃分城后的冷却天数 = 放弃时的官府等级（参考旧游戏 discardCity；未建官府按 1 天）。调用方再按时间缩放换算 */
export function discardCooldownDays(governmentLevel: number): number {
  return Math.max(1, Math.floor(Math.max(0, governmentLevel)));
}

/** 无主 NPC 城占领资格拒绝原因（主城官府门槛 / 不可占领 / 名额 / 旧名城 / 放弃冷却 / 目标等级）。 */
export type NpcCityOccupyDenial =
  | 'GOVERNMENT_TOO_LOW'
  | 'NPC_CITY_NOT_OCCUPIABLE'
  | 'BRANCH_LIMIT'
  | 'DISCARD_COOLDOWN'
  | 'TARGET_LEVEL_TOO_HIGH'
  | FamousTenureDenial;

/** 玩家分城（含固定城与存量旧名城）占领资格拒绝原因：AISLG-369 起不比较任何官府等级。 */
export type PlayerBranchOccupyDenial = 'BRANCH_LIMIT' | FamousTenureDenial;

export type OccupyCityDenial = NpcCityOccupyDenial | PlayerBranchOccupyDenial;

/** 占领无主 NPC 城（含固定城）的资格判定：主城官府 ≥ 3、出发城官府 ≥ 目标城等级；
 *  普通目标另受 5 座名额限制，旧名城/放弃冷却按原规则。ordinaryCount 仅普通目标传入。 */
export function checkOccupyNpcCity(args: {
  mainGovernment: number;
  fromGovernment: number;
  targetLevel: number;
  discardCooldown?: boolean;
  /** 目标是否允许被占领（特殊 NPC、停用的旧名城为 false；缺省 true） */
  occupiable?: boolean;
  ordinaryCount?: number;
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
  if (args.ordinaryCount !== undefined && args.ordinaryCount >= ORDINARY_BRANCH_LIMIT) {
    return 'BRANCH_LIMIT';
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

/** 占领其他玩家分城（含普通分城、固定城与存量旧名城）的资格判定（AISLG-369）：
 *  不比较出发城与目标城官府等级，也不要求主城官府 ≥ 3；只保留普通分城名额与旧名城资格。
 *  主城不可占领、同盟 / 保护 / 免战等由调用方先行判定。 */
export function checkOccupyPlayerBranch(args: {
  ordinaryCount?: number;
  famous?: FamousTenureState;
  /** 判定用的当前时刻（与其它锁内判定同口径；缺省取进程当前时刻） */
  now?: Date;
}): PlayerBranchOccupyDenial | null {
  if (args.ordinaryCount !== undefined && args.ordinaryCount >= ORDINARY_BRANCH_LIMIT) {
    return 'BRANCH_LIMIT';
  }
  const famousDenial = args.famous ? checkFamousTenure(args.famous, args.now ?? new Date()) : null;
  if (famousDenial) {
    return famousDenial;
  }
  return null;
}
