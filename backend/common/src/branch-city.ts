// 城池占领规则（v24，AISLG-58；v143 / AISLG-316 起取消分城数量上限）：
// - 城池等级 = 该城官府等级（不另造升级系统）；
// - 占领前任一 NPC 城变分城：主城官府 ≥ 3 级；目标 NPC 城等级 ≤ 出发城官府等级；
//   本账号刚放弃的分城在冷却内不能再占回；
// - 本账号刚放弃的分城在冷却内不能再占回（v57，AISLG-153；冷却天数见 discardCooldownDays）；
// - 自 v143 / AISLG-316 起取消「分城上限 = floor(主城官府 ÷ 2)」：已有多座分城仍可继续占领，
//   GET_STATE 的 branch.limit 恒为 -1（无限）；
// - 普通随机 NPC 城不再能转分城（AISLG-316 / AISLG-317）：task=occupy 返回
//   NPC_CITY_NOT_OCCUPIABLE，仍可用 task=plunder 掠夺；本季固定城与旧名城保留占领；
// - 固定城不走旧名城限制（每账号 1 座 / 任期 / 到期封禁 / 爵位门槛），旧名城（famous）保留原规则。
// API（出征发起初核）与 Worker（到达复核）共用，两侧不得各自另算。

import type { FamousTenureDenial, FamousTenureState } from './famous-tenure';
import { checkFamousTenure } from './famous-tenure';

/** 占领 NPC 城所需的主城官府最低等级 */
export const BRANCH_MIN_GOVERNMENT = 3;
/** branch.limit 的无限值（v143，AISLG-316）：取消分城数量上限后由 GET_STATE / SET_CAPITAL 固定下发 */
export const BRANCH_LIMIT_UNLIMITED = -1;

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

export type OccupyCityDenial =
  | 'GOVERNMENT_TOO_LOW'
  | 'NPC_CITY_NOT_OCCUPIABLE'
  | 'DISCARD_COOLDOWN'
  | 'TARGET_LEVEL_TOO_HIGH'
  | FamousTenureDenial;

/**
 * 占领城池的资格判定（出征发起与到达复核共用）。顺序即提示优先级：
 * 主城官府不够 3 级 → 普通 NPC 城不可占领 → 已占名城 → 名城封禁中 → 放弃冷却中 → 目标等级高于出发城官府等级。
 * 不再校验分城数量（v143，AISLG-316）。
 * occupiable（缺省 true）：普通随机 NPC 城为 false（只能掠夺）。固定城 / 旧名城 / 他人分城为 true。
 * famous（v111，AISLG-259）只对旧名城（NPC 名城 / 他人名城）传：本账号名城数与在该城的封禁；固定城不传。
 */
export function checkOccupyNpcCity(args: {
  mainGovernment: number;
  fromGovernment: number;
  targetLevel: number;
  discardCooldown?: boolean;
  /** 目标是否允许被占领（普通随机 NPC 城为 false；缺省 true） */
  occupiable?: boolean;
  famous?: FamousTenureState;
  /** 判定用的当前时刻（与其它锁内判定同口径；缺省取进程当前时刻） */
  now?: Date;
}): OccupyCityDenial | null {
  if (args.mainGovernment < BRANCH_MIN_GOVERNMENT) {
    return 'GOVERNMENT_TOO_LOW';
  }
  if (args.occupiable === false) {
    return 'NPC_CITY_NOT_OCCUPIABLE';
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