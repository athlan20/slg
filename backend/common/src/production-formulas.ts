// 资源生产与人口增长的纯公式（自 production.ts 拆出，AISLG-364 起）：
// 与数据库无关，API / Worker / 测试共享；production.ts 重新导出这些符号，既有 import 路径不变。

import { BUILDING_INFO, popCap } from './rules';
import { scaledRate } from './time-scale';
import { BUILDING_KINDS, type BuildingKind, type Resources, type StorageCaps } from './protocol';
import { farmingPercent, storagePercent, type TechLevels } from './tech';
import { HARVEST_ORDER_MULTIPLIER } from './harvest-order';

/** 每级建筑的小时产量。v7 起生产不再借用「工作人口」概念（人口是民房体系，只参与征兵）；
 * 数值为 v6 之前「工作人口 × 全局速率」的折算结果，保持量级不变。
 * v19（AISLG-20）官府产金 10 → 100/级：升级成本 = 建造价 × 等级 下每级回本 2×等级
 * 小时（Lv2 约 2 小时），金币可自循环；野外金矿（world.ts 的 gold_mine 地形）为第二金源。
 */
export const RATE_PER_LEVEL: Record<'gold' | 'food' | 'wood' | 'stone' | 'iron', number> = {
  food: 120,
  wood: 100,
  stone: 80,
  iron: 60,
  gold: 100,
};

/** 四种生产资源的基础产量（每小时，2026-09-27 决策，参照旧源码 UtilsExtend.php 的产量公式
 *  「100 + 建筑产量」）：无对应建筑也持续产出。金币无基础产量（官府体系）。
 *  储量上限按建筑推导的基础小时产量计算，**不含**本基础值。
 */
export const BASE_PRODUCTION_PER_HOUR: Record<'food' | 'wood' | 'stone' | 'iron', number> = {
  food: 100,
  wood: 100,
  stone: 100,
  iron: 100,
};

/** 储量上限：基础值 + 基础小时产量 × 100（按资源各自计算，不含加成产量与基础产量） */
export const STORAGE_BASE = 10_000;
export const STORAGE_PER_BASE_RATE = 100;
/** 黄金储量上限固定 100 万（不由建筑提高） */
export const GOLD_CAP = 1_000_000;

/** 科技 / 野地 / 道具的产量加成乘数；当前恒为 1（占位） */
export const PRODUCTION_BONUS_MULTIPLIER = 1;

export type ProducedResource = 'gold' | 'food' | 'wood' | 'stone' | 'iron';

export const PRODUCED_KEYS = ['gold', 'food', 'wood', 'stone', 'iron'] as const;

/** 各建筑类型的当前等级（v5：单实例，0 = 未建）；产量、人口与仓储上限都由等级推导 */
export type BuildingLevels = Record<BuildingKind, number>;

export function emptyBuildingLevels(): BuildingLevels {
  const levels = {} as BuildingLevels;
  for (const kind of BUILDING_KINDS) {
    levels[kind] = 0;
  }
  return levels;
}

/** 产量百分数加成（名城独占 / 农耕科技 / 城守；金币不受农耕与城守影响）。 */
export function boostPercentOf(key: ProducedResource, bonusPercent: number, techs?: Partial<TechLevels>, guardPercent = 0): number {
  return bonusPercent + (key === 'gold' ? 0 : farmingPercent(techs) + guardPercent);
}

/** 扩张折扣的单资源系数（AISLG-317）：粮食恒为 1，木 / 石 / 铁 / 金币取账号口径乘数。 */
export function expansionRateFactor(key: ProducedResource, multiplier: number): number {
  return key === 'food' ? 1 : multiplier;
}

/** 城池的小时产量（纯函数；详细口径见 docs/phase-1-launch-scope.md）。
 *  v171（AISLG-364）：harvestCityBoost 为 true 时仅建筑产量翻倍（基础产量、野地 extra 不加倍）。
 */
export function productionPerHour(
  levels: Partial<BuildingLevels>,
  extra?: Partial<Record<ProducedResource, number>>,
  bonusPercent = 0,
  techs?: Partial<TechLevels>,
  guardPercent = 0,
  expansionMultiplier = 1,
  harvestCityBoost = false,
): Record<ProducedResource, number> {
  const rates: Record<ProducedResource, number> = {
    gold: 0,
    food: BASE_PRODUCTION_PER_HOUR.food,
    wood: BASE_PRODUCTION_PER_HOUR.wood,
    stone: BASE_PRODUCTION_PER_HOUR.stone,
    iron: BASE_PRODUCTION_PER_HOUR.iron,
  };
  for (const kind of BUILDING_KINDS) {
    const level = levels[kind] ?? 0;
    const resource = BUILDING_INFO[kind].produces;
    if (level <= 0 || resource === null) {
      continue;
    }
    const buildingRate = Math.round(level * RATE_PER_LEVEL[resource] * PRODUCTION_BONUS_MULTIPLIER);
    rates[resource] += harvestCityBoost ? buildingRate * HARVEST_ORDER_MULTIPLIER : buildingRate;
  }
  if (extra) {
    for (const key of PRODUCED_KEYS) {
      rates[key] += extra[key] ?? 0;
    }
  }
  for (const key of PRODUCED_KEYS) {
    const percent = boostPercentOf(key, bonusPercent, techs, guardPercent);
    const boosted = percent > 0 ? Math.round((rates[key] * (100 + percent)) / 100) : rates[key];
    rates[key] = Math.round(scaledRate(boosted) * expansionRateFactor(key, expansionMultiplier));
  }
  return rates;
}

/** 建筑推导的基础小时产量（不含加成乘数与 100/h 基础产量）：储量上限按它计算 */
function baseRatesPerHour(levels: BuildingLevels): Record<ProducedResource, number> {
  const rates: Record<ProducedResource, number> = { gold: 0, food: 0, wood: 0, stone: 0, iron: 0 };
  for (const kind of BUILDING_KINDS) {
    const resource = BUILDING_INFO[kind].produces;
    const level = levels[kind] ?? 0;
    if (resource !== null && level > 0) {
      rates[resource] += level * RATE_PER_LEVEL[resource];
    }
  }
  return rates;
}

/** 储量上限视图（v8 确认规则；v22 AISLG-41 随全局缩放；v27 储存科技每级 +5%）。 */
export function storageCaps(levels: BuildingLevels, techs?: Partial<TechLevels>): StorageCaps {
  const base = baseRatesPerHour(levels);
  const techPercent = storagePercent(techs);
  const capped = (key: 'food' | 'wood' | 'stone' | 'iron'): number =>
    scaledRate(Math.floor(((STORAGE_BASE + base[key] * STORAGE_PER_BASE_RATE) * (100 + techPercent)) / 100));
  return {
    gold: scaledRate(GOLD_CAP),
    food: capped('food'),
    wood: capped('wood'),
    stone: capped('stone'),
    iron: capped('iron'),
  };
}

/** cities 表保存的产量余数（1 余数单位 = 1/1_000_000 资源单位，取值 0..999_999） */
export interface ProductionRemainders {
  gold: number;
  food: number;
  wood: number;
  stone: number;
  iron: number;
}

const MS_PER_HOUR = 3_600_000;
/** 余数刻度：微单位。刻度越细，单次结算的截断损失越小。 */
const REM_SCALE = 1_000_000;

/** 一步懒结算（纯函数）：按小时产量把 elapsedMs 折算为整数产出与新的微单位余数。 */
export function accrueProduction(
  rates: Record<ProducedResource, number>,
  rems: ProductionRemainders,
  elapsedMs: number,
  caps: Record<ProducedResource, number>,
  current: Resources,
  foodUsePerHour = 0,
  gather: Partial<Record<ProducedResource, number>> = {},
): { gains: Record<ProducedResource, number>; rems: ProductionRemainders } {
  const gains: Record<ProducedResource, number> = { gold: 0, food: 0, wood: 0, stone: 0, iron: 0 };
  const next: ProductionRemainders = { ...rems };
  if (elapsedMs > 0) {
    for (const key of PRODUCED_KEYS) {
      const gatherMicro = Math.floor((gather[key] ?? 0) * REM_SCALE);
      if (key === 'food' && foodUsePerHour > 0) {
        const micro = rems.food + Math.floor(((rates.food - foodUsePerHour) * REM_SCALE * elapsedMs) / MS_PER_HOUR) + gatherMicro;
        const rawGain = Math.floor(micro / REM_SCALE);
        const after = current.food + rawGain;
        if (rawGain > 0 && after > caps.food) {
          gains.food = Math.max(0, caps.food - current.food);
        } else if (after < 0) {
          gains.food = current.food > 0 ? -current.food : 0;
          next.food = 0;
        } else {
          gains.food = rawGain;
          next.food = micro - rawGain * REM_SCALE;
        }
        continue;
      }
      const micro = rems[key] + Math.floor((rates[key] * REM_SCALE * elapsedMs) / MS_PER_HOUR) + gatherMicro;
      const rawGain = Math.floor(micro / REM_SCALE);
      if (current[key] + rawGain > caps[key]) {
        gains[key] = Math.max(0, caps[key] - current[key]);
      } else {
        gains[key] = rawGain;
        next[key] = micro % REM_SCALE;
      }
    }
  }
  return { gains, rems: next };
}

/** 人口增长的一步懒结算（纯函数）：线性增长，达上限后停止（余数冻结）。 */
export function accruePopulation(
  current: number,
  rem: number,
  growthPerHour: number,
  cap: number,
  elapsedMs: number,
): { current: number; rem: number } {
  if (elapsedMs <= 0 || current >= cap) {
    return { current, rem };
  }
  const micro = rem + Math.floor((growthPerHour * REM_SCALE * elapsedMs) / MS_PER_HOUR);
  const grown = Math.floor(micro / REM_SCALE);
  if (current + grown > cap) {
    return { current: cap, rem };
  }
  return { current: current + grown, rem: micro % REM_SCALE };
}

/** 人口上限（从 rules 再导出，保持旧 import 路径可用） */
export { popCap };
