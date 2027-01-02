import { phase, addMetric } from './perf';
// 资源生产与人口增长（v8，docs/phase-1-launch-scope.md「城池、建筑与经济」2026-09-27 确认规则）。
// 纯公式已拆到 production-formulas.ts（AISLG-364），本文件保留数据库衔接与城池结算；
// 既有从 production.ts 导入公式与常量的路径由下方 export * 保持不变。
// v171（AISLG-364）：丰收令生效区间由 harvest-order-settle.ts 按区间分段结算。

import pg from 'pg';
import { MAX_BUILDING_LEVEL, effectiveBuildingLevel, populationGrowthPerHour, popCap } from './rules';
import { FAMOUS_THEME_BUILDING, FAMOUS_THEME_LEVEL_MAX } from './famous-effects';
import { effectiveFamousEffectName, fixedCityIdOfSpecialtyName } from './fixed-cities';
import { BUILDING_KINDS, type BuildingKind, type Resources } from './protocol';
import { territoryBonusRates, type TerritoryRow } from './world';
import { settleTerritoryReserves, type TerritorySettle } from './wilderness-reserve';
import { emitReserveDepletions, persistTileReserves } from './wilderness-reserve-db';
import { FAMOUS_PRODUCTION_BONUS_PERCENT } from './famous-city';
import type { TechLevels } from './tech';
import { loadTechLevelsByCity } from './tech-db';
import { loadCityGuard, type AccountHeroRow } from './hero-db';
import { guardProductionPercent } from './hero';
import { loadCityExpansion, type CityExpansion } from './city-economy';
import { loadHarvestRowsForSettlement } from './harvest-order-db';
import type { HarvestEffectRow } from './harvest-order';
import { settleHarvestEconomy, type HarvestSettlementHooks } from './harvest-order-settle';
import {
  accruePopulation,
  accrueProduction,
  boostPercentOf,
  emptyBuildingLevels,
  expansionRateFactor,
  productionPerHour,
  PRODUCED_KEYS,
  storageCaps,
  type BuildingLevels,
  type ProducedResource,
  type ProductionRemainders,
} from './production-formulas';

export * from './production-formulas';

// v14 全军耗粮搬到 army-food.ts，控制本文件行数；再导出保持既有 import 路径不变。
export { CITY_TROOP_FOOD_MULTIPLIER, FIELD_TROOP_FOOD_MULTIPLIER, computeArmyFoodUsePerHour, loadArmyFoodSnapshot, loadArmyFoodUsePerHour, type ArmyFoodSnapshot } from './army-food';

/** 丰收令分段结算用的 production 计算钩子（避免模块循环依赖；API 批量结算也复用同一份） */
export const harvestEconomyHooks: HarvestSettlementHooks = {
  productionPerHour,
  accrueProduction,
  storageCaps,
  boostPercentOf,
  expansionRateFactor,
  territoryBonusRates,
  populationGrowthPerHour,
  popCap,
  accruePopulation,
};

// ---- 与数据库的衔接（API 的城池读取 / 建造事务内调用） ----

/** 结算所需的 cities 行子集；调用方负责在事务内对行加 FOR UPDATE 锁 */
export interface CityProductionRow {
  id: string;
  gold: number;
  wood: number;
  food: number;
  stone: number;
  iron: number;
  settled_at: Date;
  gold_rem: number;
  food_rem: number;
  wood_rem: number;
  stone_rem: number;
  iron_rem: number;
  population: number;
  population_rem: number;
}

/** 结算后的城池资源与人口快照 */
export interface SettledCity {
  resources: Resources;
  rems: ProductionRemainders;
  population: number;
  populationRem: number;
  /** v61：结算推进后的野地储量（与落库一致；调用方可用 applyReserveUpdates 同步内存中的地块快照） */
  reserves: TerritorySettle['updates'];
}

/** 城池的产量加成（百分数）：名城分城（cities.famous_name 非空）+20%；v79 再加洛阳之主联盟 +5% */
export async function loadProductionBonusPercent(q: pg.Pool | pg.PoolClient, cityId: string): Promise<number> {
  const res = await q.query(
    `SELECT c.famous_name, COALESCE(al.luoyang_holder, false) AS luoyang
     FROM cities c
     LEFT JOIN alliance_members am ON am.account_id = c.account_id
     LEFT JOIN alliances al ON al.id = am.alliance_id
     WHERE c.id = $1`,
    [cityId],
  );
  const row = res.rows[0] as { famous_name: string | null; luoyang: boolean } | undefined;
  return (row?.famous_name ? FAMOUS_PRODUCTION_BONUS_PERCENT : 0) + (row?.luoyang ? 5 : 0);
}

/**
 * 各类型当前等级（v5：权威来源为 city_buildings，由 Worker 在完成时 upsert）。
 * 返回的是生效等级：库存超出该城当前上限的（名城失守后的主题建筑）按上限计，见 effectiveBuildingLevel（AISLG-167）。
 */
export async function loadBuildingLevels(q: pg.Pool | pg.PoolClient, cityId: string): Promise<BuildingLevels> {
  const res = await q.query(
    `SELECT cb.kind, cb.level, c.famous_name, f.id AS fixed_id
     FROM city_buildings cb
     JOIN cities c ON c.id = cb.city_id
     LEFT JOIN fixed_cities f ON f.x = c.x AND f.y = c.y
     WHERE cb.city_id = $1`,
    [cityId],
  );
  const levels = emptyBuildingLevels();
  for (const row of res.rows as Array<{ kind: BuildingKind; level: number; famous_name: string | null; fixed_id: number | null }>) {
    if ((BUILDING_KINDS as readonly string[]).includes(row.kind)) {
      const effectName = effectiveFamousEffectName(row.famous_name, row.fixed_id === null ? null : Number(row.fixed_id));
      levels[row.kind] = effectiveBuildingLevel(row.kind, row.level, effectName);
    }
  }
  return levels;
}

/**
 * SQL 版的生效等级（与 effectiveBuildingLevel 同口径，AISLG-167；AISLG-338 扩展至对应固定城）：库存等级按该城当前上限封顶。
 * 直接读 city_buildings 的查询必须经过它，否则失守后主题建筑的库存 25 级会被当成 25 级生效。
 * levelExpr / kindExpr / famousExpr 是调用方 SQL 里的列表达式（famousExpr 形如 `<alias>.famous_name` 时同时检查 `<alias>.(x,y)` 是否为对应固定城）；
 * 库存为 NULL（无该建筑行）时结果为 NULL，由调用方 COALESCE。
 */
export function effectiveLevelSql(levelExpr: string, kindExpr: string, famousExpr: string): string {
  const aliasMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)\.famous_name$/.exec(famousExpr.trim());
  const cityAlias = aliasMatch ? aliasMatch[1] : null;
  const themed = Object.entries(FAMOUS_THEME_BUILDING)
    .map(([name, kind]) => {
      const fixedId = fixedCityIdOfSpecialtyName(name);
      const cond = cityAlias && fixedId !== null
        ? `(${famousExpr} = '${name}' OR EXISTS (SELECT 1 FROM fixed_cities _fc WHERE _fc.x = ${cityAlias}.x AND _fc.y = ${cityAlias}.y AND _fc.id = ${fixedId}))`
        : `${famousExpr} = '${name}'`;
      return `WHEN ${kindExpr} = '${kind}' AND ${cond} THEN ${FAMOUS_THEME_LEVEL_MAX}`;
    })
    .join(' ');
  return `(CASE WHEN ${levelExpr} IS NULL THEN NULL ELSE LEAST(${levelExpr}, CASE ${themed} ELSE ${MAX_BUILDING_LEVEL} END) END)`;
}

/** 结算所需的已加载数据（写路径透传，避免同一事务内重复查库） */
export interface SettlePreloaded {
  techs?: TechLevels;
  guard?: AccountHeroRow | null;
  /** 已计算的城守产量加成（百分数）；传入后跳过 loadCityGuard 查询 */
  guardPercent?: number;
  bonusPercent?: number;
  expansion?: CityExpansion;
  harvestRows?: HarvestEffectRow[];
}

/** 纯计算城池生产结算结果（供写路径 settleCityProduction 与无锁只读快照共用，确保同口径） */
export interface CitySettlementComputed {
  resources: Resources;
  rems: ProductionRemainders;
  population: number;
  populationRem: number;
  reserves: TerritorySettle;
}

export function computeCitySettlement(input: {
  city: CityProductionRow;
  levels: BuildingLevels;
  now: Date;
  territory: TerritoryRow[];
  foodUsePerHour: number;
  bonusPercent: number;
  techs: TechLevels;
  guardPercent: number;
  expansionMultiplier: number;
  harvestRows: HarvestEffectRow[];
}): CitySettlementComputed {
  const { city, levels, now, territory, foodUsePerHour, bonusPercent, techs, guardPercent, expansionMultiplier, harvestRows } = input;
  const elapsedMs = now.getTime() - city.settled_at.getTime();
  // v171（AISLG-364）：有丰收令生效区间时按区间分段结算（未命中时走下方原路径）
  if (harvestRows.length > 0 && elapsedMs > 0) {
    return settleHarvestEconomy(
      {
        city,
        levels,
        from: city.settled_at,
        to: now,
        territory,
        bonusPercent,
        techs,
        guardPercent,
        expansionMultiplier,
        foodUsePerHour,
        harvestRows,
      },
      harvestEconomyHooks,
    );
  }
  const rates = productionPerHour(
    levels, territoryBonusRates(territory), bonusPercent, techs, guardPercent, expansionMultiplier,
  );
  const caps = storageCaps(levels, techs);
  // 储量推进与采集产出：推进时采集速率已含时间缩放（wilderness-reserve.ts），这里只叠加百分数加成
  const reserves = settleTerritoryReserves(territory, city.settled_at, now);
  const gather: Partial<Record<ProducedResource, number>> = {};
  for (const key of PRODUCED_KEYS) {
    const amount = reserves.gather[key] ?? 0;
    if (amount > 0) {
      const percent = boostPercentOf(key, bonusPercent, techs, guardPercent);
      // AISLG-317：野地采集与野地持续产出同规则——非粮打折、粮食保留
      gather[key] = ((amount * (100 + percent)) / 100) * expansionRateFactor(key, expansionMultiplier);
    }
  }
  const rems: ProductionRemainders = {
    gold: city.gold_rem,
    food: city.food_rem,
    wood: city.wood_rem,
    stone: city.stone_rem,
    iron: city.iron_rem,
  };
  const current: Resources = {
    gold: city.gold,
    wood: city.wood,
    food: city.food,
    stone: city.stone,
    iron: city.iron,
  };
  const { gains, rems: nextRems } = accrueProduction(
    rates,
    rems,
    elapsedMs,
    caps,
    current,
    foodUsePerHour,
    gather,
  );
  const resources: Resources = {
    gold: city.gold + gains.gold,
    wood: city.wood + gains.wood,
    food: city.food + gains.food,
    stone: city.stone + gains.stone,
    iron: city.iron + gains.iron,
  };
  // AISLG-317：人口增长与非粮同幅递减（征兵速度 / 人口上限不打折，上限仍由民房等级决定）
  const population = accruePopulation(
    city.population,
    city.population_rem,
    populationGrowthPerHour(levels.house) * expansionMultiplier,
    popCap(levels.house),
    elapsedMs,
  );
  return {
    resources,
    rems: nextRems,
    population: population.current,
    populationRem: population.rem,
    reserves,
  };
}

/**
 * 把城池生产与人口推进到 now 并落库；返回结算后的资源、余数与人口。
 * 必须在调用方事务内、city 行已锁定的前提下使用；now 通常取数据库时钟（与 settled_at 同源），
 * Worker 完工切分时传建筑的到期时刻（due_at，同样由数据库时钟写入）。
 * v12 起 territory 为野地（占领变化时调用方先按旧归属结算到变化时刻再翻转归属，
 * 与建筑完工的产量切分同构）。
 */
export async function settleCityProduction(
  client: pg.PoolClient,
  city: CityProductionRow,
  levels: BuildingLevels,
  now: Date,
  /** v61（AISLG-165）：城池名下的野地（含储量状态）。占领加成按速率结算；驻军采集按储量推进到 now，
   *  采空时刻在区间内切分（与建筑完工切分同构），并把推进后的储量与采空事件一并落库 */
  territory: TerritoryRow[] = [],
  foodUsePerHour = 0,
  preloaded?: SettlePreloaded,
): Promise<SettledCity> {
  // v27：账号科技（农耕 / 储存）影响速率与上限；Worker 完成研究时先用旧等级结算再翻转等级
  // v36（AISLG-115）：城守产量加成（四资源非金）——结算与视图同口径（loadCityGuard 单点）
  const techs = preloaded?.techs ?? (await loadTechLevelsByCity(client, city.id));
  let guardPercent: number;
  if (preloaded?.guardPercent !== undefined) {
    guardPercent = preloaded.guardPercent;
  } else {
    const guard = preloaded && 'guard' in preloaded ? (preloaded.guard ?? null) : (await loadCityGuard(client, city.id));
    guardPercent = guard ? guardProductionPercent(guard.wit) : 0;
  }
  const bonusPercent = preloaded?.bonusPercent ?? (await loadProductionBonusPercent(client, city.id));
  // AISLG-317：固定分城的非粮 / 人口扩张折扣（主城与存量普通分城的乘数恒为 1）
  const expansion = preloaded?.expansion ?? (await loadCityExpansion(client, city.id));
  const harvestRows = preloaded?.harvestRows ?? (
    now.getTime() > city.settled_at.getTime()
      ? await loadHarvestRowsForSettlement(client, city.id, city.settled_at, now)
      : []
  );
  const settled = computeCitySettlement({
    city,
    levels,
    now,
    territory,
    foodUsePerHour,
    bonusPercent,
    techs,
    guardPercent,
    expansionMultiplier: expansion.multiplier,
    harvestRows,
  });
  addMetric('reserve_rows', settled.reserves.updates.length);
  await phase('reserve_ms', () => persistTileReserves(client, settled.reserves.updates));
  await emitReserveDepletions(client, city.id, settled.reserves);
  await client.query(
    `UPDATE cities
     SET gold = $2, wood = $3, food = $4, stone = $5, iron = $6,
         gold_rem = $7, food_rem = $8, wood_rem = $9, stone_rem = $10, iron_rem = $11,
         population = $12, population_rem = $13, settled_at = $14
     WHERE id = $1`,
    [
      city.id,
      settled.resources.gold,
      settled.resources.wood,
      settled.resources.food,
      settled.resources.stone,
      settled.resources.iron,
      settled.rems.gold,
      settled.rems.food,
      settled.rems.wood,
      settled.rems.stone,
      settled.rems.iron,
      settled.population,
      settled.populationRem,
      now,
    ],
  );
  return {
    resources: settled.resources,
    rems: settled.rems,
    population: settled.population,
    populationRem: settled.populationRem,
    reserves: settled.reserves.updates,
  };
}
