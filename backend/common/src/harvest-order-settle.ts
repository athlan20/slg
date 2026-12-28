// 丰收令对城池生产的结算（AISLG-364，纯函数 + 可注入的 production 计算钩子）。
// 由 production.ts（settleCityProduction）与 api/src/cities-state-load.ts 共用：
// 按丰收令生效区间与地块生效区间切分时间轴，逐段按对应倍率计算建筑 / 野地产出并滚资源余数。
// 未命中任何生效区间时调用方走原有单段结算路径，保持旧行为完全不变。

import type { Resources, StorageCaps } from './protocol';
import type { BuildingLevels, CityProductionRow, ProducedResource, ProductionRemainders } from './production';
import type { TechLevels } from './tech';
import type { TerritoryRow } from './world';
import type { TerritorySettle } from './wilderness-reserve';
import {
  HARVEST_ORDER_MULTIPLIER,
  buildHarvestSettlementPlan,
  harvestIntervalsActiveAt,
  settleTerritoryReservesWithHarvest,
  type HarvestEffectRow,
  type HarvestInterval,
} from './harvest-order';

export interface HarvestSettlementHooks {
  productionPerHour: (
    levels: Partial<BuildingLevels>,
    extra: Partial<Record<ProducedResource, number>> | undefined,
    bonusPercent: number,
    techs: Partial<TechLevels> | undefined,
    guardPercent: number,
    expansionMultiplier: number,
    harvestCityBoost: boolean,
  ) => Record<ProducedResource, number>;
  accrueProduction: (
    rates: Record<ProducedResource, number>,
    rems: ProductionRemainders,
    elapsedMs: number,
    caps: StorageCaps,
    current: Resources,
    foodUsePerHour: number,
    gather: Partial<Record<ProducedResource, number>>,
  ) => { gains: Record<ProducedResource, number>; rems: ProductionRemainders };
  storageCaps: (levels: BuildingLevels, techs?: Partial<TechLevels>) => StorageCaps;
  boostPercentOf: (key: ProducedResource, bonusPercent: number, techs?: Partial<TechLevels>, guardPercent?: number) => number;
  expansionRateFactor: (key: ProducedResource, multiplier: number) => number;
  territoryBonusRates: (tiles: TerritoryRow[], boostedKeys?: Set<string>) => Partial<Record<ProducedResource, number>>;
  populationGrowthPerHour: (houseLevel: number) => number;
  popCap: (houseLevel: number) => number;
  accruePopulation: (
    current: number,
    rem: number,
    growthPerHour: number,
    cap: number,
    elapsedMs: number,
  ) => { current: number; rem: number };
}

export interface HarvestEconomyInput {
  city: CityProductionRow;
  levels: BuildingLevels;
  from: Date;
  to: Date;
  territory: TerritoryRow[];
  bonusPercent: number;
  techs: TechLevels;
  guardPercent: number;
  expansionMultiplier: number;
  foodUsePerHour: number;
  harvestRows: HarvestEffectRow[];
}

export interface HarvestEconomyResult {
  resources: Resources;
  rems: ProductionRemainders;
  population: number;
  populationRem: number;
  reserves: TerritorySettle;
}

function boostedTileKeysAt(
  plan: { boundaries: number[]; tileIntervals: Map<string, HarvestInterval[]> },
  segmentIndex: number,
): Set<string> {
  const at = plan.boundaries[segmentIndex];
  const keys = new Set<string>();
  for (const [key, intervals] of plan.tileIntervals) {
    if (harvestIntervalsActiveAt(intervals, at)) {
      keys.add(key);
    }
  }
  return keys;
}

/**
 * 按生效区间分段结算一座城（纯函数）：返回结算后的资源、余数、人口与野地储量推进结果。
 * 调用方负责把结果落库与发出采空事件。
 */
export function settleHarvestEconomy(input: HarvestEconomyInput, hooks: HarvestSettlementHooks): HarvestEconomyResult {
  const { city, levels, from, to, territory, bonusPercent, techs, guardPercent, expansionMultiplier, foodUsePerHour } = input;
  const fromMs = from.getTime();
  const toMs = to.getTime();
  const plan = buildHarvestSettlementPlan(input.harvestRows, territory, fromMs, toMs);
  const reserveSettle = settleTerritoryReservesWithHarvest(territory, from, to, plan);
  const caps = hooks.storageCaps(levels, techs);
  const current: Resources = {
    gold: city.gold,
    wood: city.wood,
    food: city.food,
    stone: city.stone,
    iron: city.iron,
  };
  let rems: ProductionRemainders = {
    gold: city.gold_rem,
    food: city.food_rem,
    wood: city.wood_rem,
    stone: city.stone_rem,
    iron: city.iron_rem,
  };
  for (let i = 0; i < plan.boundaries.length - 1; i += 1) {
    const a = plan.boundaries[i];
    const b = plan.boundaries[i + 1];
    if (b <= a) {
      continue;
    }
    const cityBoosted = harvestIntervalsActiveAt(plan.cityIntervals, a);
    const boostedKeys = boostedTileKeysAt(plan, i);
    const rates = hooks.productionPerHour(
      levels,
      hooks.territoryBonusRates(territory, boostedKeys),
      bonusPercent,
      techs,
      guardPercent,
      expansionMultiplier,
      cityBoosted,
    );
    const rawGather = reserveSettle.segmentGather[i]?.gather ?? {};
    const segmentGather: Partial<Record<ProducedResource, number>> = {};
    for (const key of Object.keys(rawGather) as ProducedResource[]) {
      const amount = rawGather[key] ?? 0;
      if (amount > 0) {
        const percent = hooks.boostPercentOf(key, bonusPercent, techs, guardPercent);
        segmentGather[key] = ((amount * (100 + percent)) / 100) * hooks.expansionRateFactor(key, expansionMultiplier);
      }
    }
    const accrued = hooks.accrueProduction(
      rates,
      rems,
      b - a,
      caps,
      current,
      foodUsePerHour,
      segmentGather,
    );
    rems = accrued.rems;
    for (const key of Object.keys(current) as Array<keyof Resources>) {
      current[key] += accrued.gains[key];
    }
  }
  const elapsed = toMs - fromMs;
  const population = hooks.accruePopulation(
    city.population,
    city.population_rem,
    hooks.populationGrowthPerHour(levels.house) * expansionMultiplier,
    hooks.popCap(levels.house),
    elapsed,
  );
  return {
    resources: current,
    rems,
    population: population.current,
    populationRem: population.rem,
    reserves: {
      gather: reserveSettle.gather,
      updates: reserveSettle.updates,
      depletions: reserveSettle.depletions,
    },
  };
}

/** 供展示 / 结算复用的倍率常量（避免在调用方重复写死 2） */
export const HARVEST_OUTPUT_FACTOR = HARVEST_ORDER_MULTIPLIER;
