// 资源生产与人口增长（v8，docs/phase-1-launch-scope.md「城池、建筑与经济」2026-09-27 确认规则）。
// 五种产出：农田/伐木场/采石场/铁矿各产一种资源，官府自动产金；四种生产资源另有各 100/h
// 的基础产量（无建筑也产出，参照旧源码 UtilsExtend.php 产量公式）；生产不占用人口
// （范围文档：四种资源建筑的生产不受工作人口限制）。
// 结算采用懒结算：cities 行记录上次结算时间与微单位余数，读取城池或扣减资源前
// 在事务内推进到当前时刻；离线期间照常累积，无需后台进程参与。
// v14 军队耗粮：粮的净产量 = 产出 − 全军小时耗粮（城内驻军 1 倍，行军 / 野地驻军 ×2，
// 参照旧源码 refreshFoodArmyUse）；耗尽后粮食钳 0、不记负债；v34（AISLG-107）起断粮另有哗变（starvation.ts / worker starvation-tick.ts：每小时城内驻军每兵种减 10%）。
// 耗粮随编成变化，每次结算前现查现算（loadArmyFoodUsePerHour），不做事件驱动缓存。
// 储量上限只钳制产出增量：达到上限后停止对应生产（余数冻结）；已有超限存量不直接
// 扣减（确认规则，耗粮扣减不受此限）；仓库不改变储量上限（改为后续战斗玩法的防掠夺保护）。
// 人口同理懒结算：线性增长至民房提供的上限（征兵消耗属后续协议，当前只增长）。
// 科技 / 道具加成尚未设计：公式保留全局乘数位（当前恒为 1）；野地占领加成与驻军
// 采集已按 extra 参数接入（v12；v61 起占领加成来自 world.ts 的 territoryBonusRates，驻军采集按储量结算，见 wilderness-reserve.ts）。

import pg from 'pg';
import { BUILDING_INFO, MAX_BUILDING_LEVEL, effectiveBuildingLevel, populationGrowthPerHour, popCap } from './rules';
import { FAMOUS_THEME_BUILDING, FAMOUS_THEME_LEVEL_MAX } from './famous-effects';
import { effectiveFamousEffectName, fixedCityIdOfSpecialtyName } from './fixed-cities';
import { scaledRate } from './time-scale';
import { BUILDING_KINDS, type BuildingKind, type Resources, type StorageCaps, type TroopKind } from './protocol';
import { territoryBonusRates, type TerritoryRow } from './world';
import { applyReserveUpdates, settleTerritoryReserves, type TerritorySettle } from './wilderness-reserve';
import { emitReserveDepletions, persistTileReserves } from './wilderness-reserve-db';
import { FAMOUS_PRODUCTION_BONUS_PERCENT } from './famous-city';
import { farmingPercent, storagePercent, type TechLevels } from './tech';
import { loadTechLevelsByCity } from './tech-db';
import { loadCityGuard } from './hero-db';
import { guardProductionPercent } from './hero';
import { loadCityExpansion } from './city-economy';

/**
 * 每级建筑的小时产量。v7 起生产不再借用「工作人口」概念（人口是民房体系，只参与征兵）；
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

/**
 * 四种生产资源的基础产量（每小时，2026-09-27 决策，参照旧源码 UtilsExtend.php 的
 * 产量公式「100 + 建筑产量」）：无对应建筑也持续产出。金币无基础产量（官府体系）。
 * 储量上限按建筑推导的基础小时产量计算，**不含**本基础值（与旧源码上限公式一致）。
 */
export const BASE_PRODUCTION_PER_HOUR: Record<'food' | 'wood' | 'stone' | 'iron', number> = {
  food: 100,
  wood: 100,
  stone: 100,
  iron: 100,
};

/** 储量上限：基础值 + 基础小时产量 × 100（确认规则；按资源各自计算，不含加成产量与基础产量） */
export const STORAGE_BASE = 10_000;
export const STORAGE_PER_BASE_RATE = 100;
/** 黄金储量上限固定 100 万（确认规则，不由建筑提高） */
export const GOLD_CAP = 1_000_000;

// v14 全军耗粮（城内 1 倍 + 行军 / 野地驻军 ×2、补给科技）搬到 army-food.ts，控制本文件行数；
// 这里的再导出保持既有 import 路径不变（API / Worker / 校准脚本都从 production 取）。
export { FIELD_TROOP_FOOD_MULTIPLIER, loadArmyFoodUsePerHour } from './army-food';

/** 科技 / 野地 / 道具的产量加成乘数；相关系统上线前恒为 1（占位） */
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

/**
 * 产量百分数加成（名城独占 / 农耕科技 / 城守；金币不受农耕与城守影响）。productionPerHour 与
 * 野地储量采集的结算（settleCityProduction）共用，保证展示与结算同口径。
 */
export function boostPercentOf(key: ProducedResource, bonusPercent: number, techs?: Partial<TechLevels>, guardPercent = 0): number {
  return bonusPercent + (key === 'gold' ? 0 : farmingPercent(techs) + guardPercent);
}

/**
 * 扩张折扣的单资源系数（AISLG-317，见 city-economy.ts）：**粮食恒为 1**，木 / 石 / 铁 / 金币
 * 取账号口径的乘数。生产速率、野地持续产出与驻军采集都只用这一个出口，避免某条链路漏折
 * 或误折粮食。
 */
export function expansionRateFactor(key: ProducedResource, multiplier: number): number {
  return key === 'food' ? 1 : multiplier;
}

/** 城池的小时产量：基础产量（四资源各 100/h，无建筑也产出）+ Σ 各生产建筑（等级 × 每级速率 × 加成乘数）。
 *  v12 起 extra 为野地占领加成与驻军采集的合计（基准单位；v61 起采集按储量封顶，见 wilderness-reserve.ts；
 *  科技 / 道具加成仍待设计），直接按资源叠加，不经过 PRODUCTION_BONUS_MULTIPLIER。
 *  v20 起整体受全局时间缩放 × scale（AISLG-38）：结算与 CityView 下发都经过本函数，
 *  时钟快 scale 倍 = 速率 × scale，经济关系（产出 / 耗粮 / 增长同幅）保持不变。
 *  v24（AISLG-56）：bonusPercent 为该城的独占产量加成（名城分城 +20%），作用于
 *  基础 + 建筑 + 野地加成的合计、先于时间缩放。
 *  v27（AISLG-77）：techs 的农耕科技给粮 / 木 / 石 / 铁每级 +5%，与 bonusPercent 加算
 *  （同一个百分数池，金币不受农耕影响）。
 *  AISLG-317：expansionMultiplier 为固定城分城的扩张折扣（city-economy.ts；非固定分城 / 主城
 *  传 1）。只作用于非粮，且排在加成与时间缩放之后，保证「展示 = 结算」且粮食 100% 保留。
 */
export function productionPerHour(
  levels: Partial<BuildingLevels>,
  extra?: Partial<Record<ProducedResource, number>>,
  bonusPercent = 0,
  techs?: Partial<TechLevels>,
  /** v36（AISLG-115）：城守产量加成（四资源非金，智力 × 0.1% 封顶 5%），与农耕同一百分数池 */
  guardPercent = 0,
  /** AISLG-317：扩张折扣乘数（固定分城才 < 1；主城 / 存量普通分城传缺省 1） */
  expansionMultiplier = 1,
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
    rates[resource] += Math.round(level * RATE_PER_LEVEL[resource] * PRODUCTION_BONUS_MULTIPLIER);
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

/**
 * 建筑推导的基础小时产量（不含加成乘数与 100/h 基础产量）：储量上限按它计算
 * （确认规则「基础 10000 + 对应资源基础小时产量 × 100」，与旧源码的上限公式一致，
 * 基础产量不计入）。
 */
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

/**
 * 储量上限视图（v8 确认规则；v22 AISLG-41 随全局缩放）：粮/木/石/铁各自 =
 * （10000 + 建筑产量 × 100）× timeScale，金币 = 100 万 × timeScale。产出与上限
 * 同幅缩放，五种资源的「填满时长」恒为未加速基准（四资源 100 小时、金 2500 小时），
 * 不再随 timeScale 漂移。仓库不改变储量上限（防掠夺保护随战斗玩法接入）。
 * v27（AISLG-77）：储存科技给四资源上限每级 +5%（金币上限固定不变）。
 */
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
/** 余数刻度：微单位。刻度越细，单次结算的截断损失越小（每次 < 1 微单位，不随频率放大） */
const REM_SCALE = 1_000_000;

/**
 * 一步懒结算（纯函数）：按小时产量把 elapsedMs 折算为整数产出与新的微单位余数。
 * 增量（微单位）= floor(rate × 1e6 × elapsedMs / MS_PER_HOUR)，整单位进账、余数留存；
 * 每次结算的截断误差小于 1 微单位，结算频率不影响最终产出（误差不随次数累积放大）。
 * caps 用于储量钳制（v8 确认规则：达到上限后停止对应生产，增量截断到剩余空间、
 * 余数冻结；已有超限存量不扣减），五种资源（含金币）都计入。
 * foodUsePerHour（v14）为全军小时耗粮：粮按净产量（产出 − 耗粮）结算，净耗把粮食
 * 扣到 0 为止（不记负债、部队不解散）；耗粮属于扣减，不受储量上限钳制。缺省 0 时
 * 行为与 v13 完全一致。
 */
export function accrueProduction(
  rates: Record<ProducedResource, number>,
  rems: ProductionRemainders,
  elapsedMs: number,
  caps: Record<ProducedResource, number>,
  current: Resources,
  foodUsePerHour = 0,
  /** v61（AISLG-165）：区间内已按储量推进得到的采集产出（实际单位，已乘缩放与加成），与速率产出同口径累加 */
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
          // 净增越过储量上限：只进账剩余空间，余数冻结在原值（与产量钳制同规则）
          gains.food = Math.max(0, caps.food - current.food);
        } else if (after < 0) {
          // 净耗超过存量：粮食钳 0，缺口不记负债（断粮仅停止增长），余数归零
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
        // 已达储量上限：只进账剩余空间（可能为 0），余数冻结在原值（不放大也不清零）
        gains[key] = Math.max(0, caps[key] - current[key]);
      } else {
        gains[key] = rawGain;
        next[key] = micro % REM_SCALE;
      }
    }
  }
  return { gains, rems: next };
}

/**
 * 人口增长的一步懒结算（纯函数）：线性增长，达上限后停止（余数冻结）。
 * 人口只在征兵时消耗（后续协议）；一期无拆除，民房等级只增不减。
 */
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
): Promise<SettledCity> {
  // v27：账号科技（农耕 / 储存）影响速率与上限；Worker 完成研究时先用旧等级结算再翻转等级
  // v36（AISLG-115）：城守产量加成（四资源非金）——结算与视图同口径（loadCityGuard 单点）
  const techs = await loadTechLevelsByCity(client, city.id);
  const guard = await loadCityGuard(client, city.id);
  const bonusPercent = await loadProductionBonusPercent(client, city.id);
  const guardPercent = guard ? guardProductionPercent(guard.wit) : 0;
  const expansion = await loadCityExpansion(client, city.id, { from: city.settled_at, to: now });
  const periods = expansion.periods ?? [{ end: now, multiplier: expansion.multiplier }];
  if (periods.length > 1) territory = territory.map(t => ({ ...t }));
  for (const period of periods) {
    const result = await settlePeriod(period.end, period.multiplier);
    if (period === periods[periods.length - 1]) return result;
    applyReserveUpdates(territory, result.reserves);
    city = {
      id: city.id, ...result.resources, settled_at: period.end,
      population: result.population, population_rem: result.populationRem,
      food_rem: result.rems.food, wood_rem: result.rems.wood, stone_rem: result.rems.stone,
      iron_rem: result.rems.iron, gold_rem: result.rems.gold,
    };
  }
  throw new Error('Missing production period');

  async function settlePeriod(now: Date, multiplier: number): Promise<SettledCity> {
    const rates = productionPerHour(
      levels, territoryBonusRates(territory), bonusPercent, techs, guardPercent, multiplier,
    );
    const caps = storageCaps(levels, techs);
    // 储量推进与采集产出：推进时采集速率已含时间缩放（wilderness-reserve.ts），这里只叠加百分数加成
    const reserves = settleTerritoryReserves(territory, city.settled_at, now);
    await persistTileReserves(client, reserves.updates);
    await emitReserveDepletions(client, city.id, reserves);
    const gather: Partial<Record<ProducedResource, number>> = {};
    for (const key of PRODUCED_KEYS) {
      const amount = reserves.gather[key] ?? 0;
      if (amount > 0) {
        const percent = boostPercentOf(key, bonusPercent, techs, guardPercent);
        // AISLG-317：野地采集与野地持续产出同规则——非粮打折、粮食保留
        gather[key] = ((amount * (100 + percent)) / 100) * expansionRateFactor(key, multiplier);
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
      now.getTime() - city.settled_at.getTime(),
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
      populationGrowthPerHour(levels.house) * multiplier,
      popCap(levels.house),
      now.getTime() - city.settled_at.getTime(),
    );
    await client.query(
      `UPDATE cities
       SET gold = $2, wood = $3, food = $4, stone = $5, iron = $6,
           gold_rem = $7, food_rem = $8, wood_rem = $9, stone_rem = $10, iron_rem = $11,
           population = $12, population_rem = $13, settled_at = $14
       WHERE id = $1`,
      [
        city.id,
        resources.gold,
        resources.wood,
        resources.food,
        resources.stone,
        resources.iron,
        nextRems.gold,
        nextRems.food,
        nextRems.wood,
        nextRems.stone,
        nextRems.iron,
        population.current,
        population.rem,
        now,
      ],
    );
    return {
      resources,
      rems: nextRems,
      population: population.current,
      populationRem: population.rem,
      reserves: reserves.updates,
    };
  }
}
