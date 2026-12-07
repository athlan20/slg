// 二期新建筑的效果出口（v30，AISLG-80~83）：校场 / 烽火台 / 驿站 / 箭塔。
// 消费方只调这些函数，不自行乘系数；全部数值为占位，上线后按数据调整。
// - 校场（parade_ground，AISLG-80）：每城同时在外部队数上限 = 校场等级（未建按 1）；
//   v117（AISLG-269）：校场等级不得超过本城官府等级，上限改为 max(1, min(校场等级, 官府等级))；
//   v130（AISLG-297）：上限整体扩大 5 倍，即 max(1, min(校场等级, 官府等级)) × 5（未建保底 5，每级 +5）；
// - 烽火台（beacon，AISLG-81）：来袭预警提前量每级 +10%，敌情按等级分 3 档详细度；
// - 驿站（post_station，AISLG-83）：从本城出发、目的地是自己另一座城的调兵 / 运输，行军速度每级 +10%；
// - 箭塔（arrow_tower，AISLG-82）：守城战里守方城墙位上不会被消灭的远程单位，伤害与射程随等级提升。

import type { ArmyCounts, TroopKind } from './protocol';
import { TROOP_KINDS } from './protocol';

// ---- 校场 ----

/** 没建校场 / 没建官府时的基础等级下限（乘以倍率后保证新号能出征 5 支） */
export const PARADE_BASE_LIMIT = 1;

/** 校场出征队列倍率（v130，AISLG-297）：每级 +5 支，未建保底 5 支，20 级 100 支 */
export const PARADE_DEPLOY_MULTIPLIER = 5;

/**
 * 在外部队上限 = max(1, min(校场等级, 本城官府等级)) × 5（v117 AISLG-269 取较小值，v130 AISLG-297 扩大 5 倍）。
 * 校场等级不再单独决定上限：官府等级更低时按官府算；历史上已升高的校场不降级、不退资源，
 * 只在这里按较小值计算。主城 / 分城 / 名城同一口径。
 */
export function deployLimit(paradeLevel: number, governmentLevel: number): number {
  return Math.max(PARADE_BASE_LIMIT, Math.min(Math.floor(paradeLevel), Math.floor(governmentLevel))) * PARADE_DEPLOY_MULTIPLIER;
}

/** 能否再派出一支部队（count = 当前在外部队数；超限只拦新出征，已在外的不受影响） */
export function canDeployMore(count: number, paradeLevel: number, governmentLevel: number): boolean {
  return count < deployLimit(paradeLevel, governmentLevel);
}

/** 校场是否被官府压住（校场实际等级 > 官府等级，上限取官府等级；客户端据此提示「先升级官府」；v117） */
export function isGovernmentCapped(paradeLevel: number, governmentLevel: number): boolean {
  return Math.floor(paradeLevel) > Math.floor(governmentLevel);
}

/** 校场最高可升等级 = 本城当前已建成的官府等级（v117，AISLG-269）；排队中的官府升级不算 */
export function paradeLevelCap(governmentLevel: number): number {
  return Math.max(0, Math.floor(governmentLevel));
}

/**
 * 本次校场动作的实际目标等级 = max(本次目标等级, 队列里已排的校场升级终点)（v117）：
 * 连续升级的终点由调用方传入（toLevel ?? 当前 + 1），队列里已排的条目取 to_level ?? level。
 */
export function paradeEffectiveTarget(targetLevel: number, queuedTargets: readonly number[] = []): number {
  return queuedTargets.reduce((acc, target) => Math.max(acc, Math.floor(target)), Math.floor(targetLevel));
}

/** 校场目标等级是否超过官府等级（超过即 PARADE_ABOVE_GOVERNMENT；v117） */
export function paradeAboveGovernment(targetLevel: number, governmentLevel: number): boolean {
  return Math.floor(targetLevel) > paradeLevelCap(governmentLevel);
}

// ---- 烽火台 ----

/** 每级预警提前量加成（百分数；10 级翻倍） */
export const BEACON_LEAD_PERCENT_PER_LEVEL = 10;
/** 敌情详细度分界：3 级起给兵种构成（各兵种大概范围），6 级起给精确兵种与数量 */
export const BEACON_KINDS_LEVEL = 3;
export const BEACON_EXACT_LEVEL = 6;

/** 预警提前量倍数 = 1 + 0.1 × 烽火台等级 */
export function beaconLeadMultiplier(level: number): number {
  return 1 + (Math.max(0, Math.floor(level)) * BEACON_LEAD_PERCENT_PER_LEVEL) / 100;
}

/** 预警敌情详细度：range 只给兵力大概范围 / kinds 各兵种大概范围 / exact 精确兵种与数量 */
export type BeaconIntel = 'range' | 'kinds' | 'exact';

export function beaconIntelOf(level: number): BeaconIntel {
  return level >= BEACON_EXACT_LEVEL ? 'exact' : level >= BEACON_KINDS_LEVEL ? 'kinds' : 'range';
}

/** 区间（编成数量 ±20% 取整，与既有预警兵力范围同口径） */
export function estimateRange(count: number): { min: number; max: number } {
  const n = Math.max(0, Math.floor(count));
  return { min: Math.floor(n * 0.8), max: Math.ceil(n * 1.2) };
}

/** 预警里的敌情：总范围恒有；kinds 档给各兵种范围，exact 档给精确编成 */
export interface WarningIntel {
  intel: BeaconIntel;
  armyMin: number;
  armyMax: number;
  armyKinds?: Partial<Record<TroopKind, { min: number; max: number }>>;
  army?: Partial<Record<TroopKind, number>>;
}

export function warningIntel(army: Partial<Record<TroopKind, number>>, beaconLevel: number): WarningIntel {
  const intel = beaconIntelOf(beaconLevel);
  let total = 0;
  const kinds: Partial<Record<TroopKind, { min: number; max: number }>> = {};
  const exact: Partial<Record<TroopKind, number>> = {};
  for (const kind of TROOP_KINDS) {
    const count = Math.max(0, Math.floor(army[kind] ?? 0));
    if (count > 0) {
      total += count;
      kinds[kind] = estimateRange(count);
      exact[kind] = count;
    }
  }
  const range = estimateRange(total);
  return {
    intel,
    armyMin: range.min,
    armyMax: range.max,
    ...(intel === 'kinds' ? { armyKinds: kinds } : {}),
    ...(intel === 'exact' ? { army: exact } : {}),
  };
}

// ---- 驿站 ----

/** 每级行军速度加成（百分数；10 级翻倍） */
export const STATION_PERCENT_PER_LEVEL = 10;

/** 驿站行军速度加成百分数（仅自己城池之间的调兵 / 运输使用） */
export function stationPercent(level: number): number {
  return Math.max(0, Math.floor(level)) * STATION_PERCENT_PER_LEVEL;
}

// ---- 箭塔 ----

/** 箭塔每回合固定伤害 = 每级基础 × 等级（不走判定链、不吃防御；占位，校准见 docs/battle-calibration.md） */
export const TOWER_DAMAGE_PER_LEVEL = 150;
/** 射程 = 基础 + 每级加成（一维战场坐标；战场长度 120，攻方到城墙位的距离 ≤ 射程才被射击） */
export const TOWER_RANGE_BASE = 45;
export const TOWER_RANGE_PER_LEVEL = 5;

export interface TowerStats {
  /** 每回合对射程内最近敌方兵堆造成的固定伤害 */
  damage: number;
  range: number;
}

/**
 * 箭塔数值；未建（0 级）为 null。damagePercent 为名城等加成的伤害百分比（v62，长安 +20%），只放大伤害，射程不变。
 */
export function towerStats(level: number, damagePercent = 0): TowerStats | null {
  const lv = Math.max(0, Math.floor(level));
  if (lv === 0) {
    return null;
  }
  const base = TOWER_DAMAGE_PER_LEVEL * lv;
  return {
    damage: Math.round((base * (100 + Math.max(0, damagePercent))) / 100),
    range: TOWER_RANGE_BASE + TOWER_RANGE_PER_LEVEL * lv,
  };
}

export type { ArmyCounts };
