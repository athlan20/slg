// GET_TROOP_POOLS（op 147，v88，AISLG-218；AISLG-379 批量集合查询消除 N+1）的只读视图组装：
// 账号全部城的伤兵 / 俘虏 / 逃兵三池与各城断粮时刻。从 handlers-troop-pools.ts 拆出以控制单文件行数。
//
// 只读：不开事务、不加锁、不落库——生产结算只在内存里推进（accrueProduction 纯函数），
// 与 GET_STATE（loadCityState 会先把生产结算落库）的差别仅在结算时刻的毫秒与取整误差内。
// 断粮口径与 CityView.starveAt 一致（views.ts toCityView）：粮食按「粮毛产量 − 全军耗粮」推进，
// 再交给 common/src/starvation.ts 的 projectStarvation 推算，不另造一套公式。
// 全部城池数据用 city_id = ANY($1::uuid[]) 批量集合查询拉齐（固定 10 条 SQL），无逐城循环。

import type pg from 'pg';
import {
  BUILDING_KINDS,
  TROOP_KINDS,
  type AccountTroopPoolsCityView,
  type BuildingKind,
  type TroopKind,
  type TroopPoolKind,
} from '../../common/src/protocol';
import { emptyPoolRecord, loadCitiesTroopPools } from '../../common/src/troop-pools-db';
import {
  FIELD_TROOP_FOOD_MULTIPLIER,
  accrueProduction,
  emptyBuildingLevels,
  productionPerHour,
  storageCaps,
  type BuildingLevels,
} from '../../common/src/production';
import { effectiveBuildingLevel } from '../../common/src/rules';
import { effectiveFamousEffectName } from '../../common/src/fixed-cities';
import { FAMOUS_PRODUCTION_BONUS_PERCENT } from '../../common/src/famous-city';
import { guardProductionPercent } from '../../common/src/hero';
import { supplyReductionPercent } from '../../common/src/tech';
import { loadTechLevels } from '../../common/src/tech-db';
import { scaledRate } from '../../common/src/time-scale';
import { armyFoodUsePerHour } from '../../common/src/troops';
import { projectStarvation } from '../../common/src/starvation';
import type { TerritoryRow } from '../../common/src/world';
import { territoryDisplayRates } from '../../common/src/wilderness-reserve';

/** 城池行里断粮推算需要的列（含固定城 id、洛阳之主与城守智力，一次 join 带回） */
interface CityRow {
  id: string;
  name: string;
  famous_name: string | null;
  fixed_id: number | null;
  luoyang_holder: boolean;
  guard_wit: number | null;
  gold: number;
  wood: number;
  food: number;
  stone: number;
  iron: number;
  food_rem: number;
  settled_at: Date;
  db_now: Date;
}

function addFieldTroops(
  target: Partial<Record<TroopKind, number>>,
  troop: string,
  rawCount: number,
): void {
  const value = Math.floor(rawCount);
  if (value > 0) {
    target[troop as TroopKind] = (target[troop as TroopKind] ?? 0) + value;
  }
}

function addFieldTroopMap(
  target: Partial<Record<TroopKind, number>>,
  troops: Partial<Record<TroopKind, number>> | null | undefined,
): void {
  for (const [troop, count] of Object.entries(troops ?? {})) {
    addFieldTroops(target, troop, Number(count ?? 0));
  }
}

function ensureFieldMap(
  map: Map<string, Partial<Record<TroopKind, number>>>,
  cityId: string,
): Partial<Record<TroopKind, number>> {
  let bucket = map.get(cityId);
  if (!bucket) {
    bucket = {};
    map.set(cityId, bucket);
  }
  return bucket;
}

/**
 * 账号全部城的伤兵营视图（GET_TROOP_POOLS 的响应 data.cities）：主城在前、其余按创建时间；
 * 三个池子结构与 CityView 的 wounded / captives / deserters 完全相同，三池全空的城也返回。
 * 固定 10 条 SQL 拉齐全账号数据（池子在 PG 内聚合返回 ≤ 城数 × 3 行），内存中逐城推算断粮时刻。
 */
export async function loadAccountTroopPoolsView(
  client: pg.PoolClient,
  accountId: string,
): Promise<AccountTroopPoolsCityView[]> {
  // 1. 城池基础行 + 固定城匹配 + 洛阳之主 + 城守智力
  const cityRes = await client.query(
    `SELECT c.id, c.name, c.famous_name, f.id AS fixed_id,
            COALESCE(al.luoyang_holder, false) AS luoyang_holder,
            h.wit AS guard_wit,
            c.gold, c.wood, c.food, c.stone, c.iron, c.food_rem, c.settled_at, now() AS db_now
     FROM cities c
     LEFT JOIN fixed_cities f ON f.x = c.x AND f.y = c.y
     LEFT JOIN alliance_members am ON am.account_id = c.account_id
     LEFT JOIN alliances al ON al.id = am.alliance_id
     LEFT JOIN account_heroes h ON h.id = c.guard_hero_id
     WHERE c.account_id = $1
     ORDER BY c.created_at, c.id`,
    [accountId],
  );
  const rows = cityRes.rows as CityRow[];
  if (rows.length === 0) {
    return [];
  }
  const nowMs = rows[0].db_now.getTime();
  const cityIds = rows.map((row) => row.id);
  const effectNameByCity = new Map<string, string | null>(
    rows.map((row) => [
      row.id,
      effectiveFamousEffectName(row.famous_name, row.fixed_id === null ? null : Number(row.fixed_id)),
    ]),
  );

  // 2–10. 同一只读连接上顺序执行集合查询（不并发共用 client）
  const poolsByCity = await loadCitiesTroopPools(client, cityIds);
  const techs = await loadTechLevels(client, accountId);
  const supplyPercent = supplyReductionPercent(techs);

  const buildingRes = await client.query(
    `SELECT city_id, kind, level FROM city_buildings WHERE city_id = ANY($1::uuid[])`,
    [cityIds],
  );
  const territoryRes = await client.query(
    `SELECT wt.owner_city_id AS city_id, wt.x, wt.y, wt.terrain, wt.level, wt.reserve, wt.reserve_at,
            COALESCE(ta.total, 0)::int AS garrison
     FROM world_tiles wt
     LEFT JOIN (
       SELECT ta0.x, ta0.y, sum(ta0.count) AS total
       FROM tile_army ta0 JOIN world_tiles wt0 ON wt0.x = ta0.x AND wt0.y = ta0.y
       WHERE wt0.owner_city_id = ANY($1::uuid[])
       GROUP BY ta0.x, ta0.y
     ) ta ON ta.x = wt.x AND ta.y = wt.y
     WHERE wt.owner_city_id = ANY($1::uuid[]) AND wt.kind = 'wilderness'
     ORDER BY wt.owner_city_id, wt.y, wt.x`,
    [cityIds],
  );
  const cityArmyRes = await client.query(
    `SELECT city_id, troop, count FROM city_army WHERE city_id = ANY($1::uuid[])`,
    [cityIds],
  );
  const tileArmyRes = await client.query(
    `SELECT wt.owner_city_id AS city_id, ta.troop, ta.count
     FROM tile_army ta JOIN world_tiles wt ON wt.x = ta.x AND wt.y = ta.y
     WHERE wt.owner_city_id = ANY($1::uuid[])`,
    [cityIds],
  );
  const marchRes = await client.query(
    `SELECT from_city_id AS city_id, troops FROM marches
     WHERE from_city_id = ANY($1::uuid[]) AND status = 'marching'`,
    [cityIds],
  );
  const assistRes = await client.query(
    `SELECT from_city_id AS city_id, troops FROM city_assist WHERE from_city_id = ANY($1::uuid[])`,
    [cityIds],
  );
  const rallyRes = await client.query(
    `SELECT m.from_city_id AS city_id, m.troops
     FROM alliance_rally_members m
     JOIN alliance_rallies r ON r.id = m.rally_id
     WHERE m.from_city_id = ANY($1::uuid[]) AND r.status IN ('gathering', 'marching')`,
    [cityIds],
  );

  // 内存归并建筑等级（按 effectiveBuildingLevel 封顶）
  const levelsByCity = new Map<string, BuildingLevels>();
  for (const id of cityIds) {
    levelsByCity.set(id, emptyBuildingLevels());
  }
  const buildingKindSet = new Set<string>(BUILDING_KINDS);
  for (const row of buildingRes.rows as Array<{ city_id: string; kind: string; level: number }>) {
    const levels = levelsByCity.get(row.city_id);
    if (levels && buildingKindSet.has(row.kind)) {
      levels[row.kind as BuildingKind] = effectiveBuildingLevel(
        row.kind as BuildingKind,
        row.level,
        effectNameByCity.get(row.city_id) ?? null,
      );
    }
  }

  // 内存归并野地（附加 effectiveFamousEffectName，与 loadTerritory 同口径）
  const territoryByCity = new Map<string, TerritoryRow[]>();
  for (const row of territoryRes.rows as Array<TerritoryRow & { city_id: string }>) {
    const { city_id: cityId, ...tile } = row;
    const item: TerritoryRow = { ...tile, famous_name: effectNameByCity.get(cityId) ?? null };
    const bucket = territoryByCity.get(cityId);
    if (bucket) bucket.push(item);
    else territoryByCity.set(cityId, [item]);
  }

  // 内存归并城内驻军（1 倍耗粮）与野外部队（野地驻军 + 在途行军 + 协防 + 集结，2 倍耗粮）
  const emptyArmy = () => Object.fromEntries(TROOP_KINDS.map((kind) => [kind, 0])) as Record<TroopKind, number>;
  const cityArmyByCity = new Map<string, Record<TroopKind, number>>();
  for (const row of cityArmyRes.rows as Array<{ city_id: string; troop: TroopKind; count: number }>) {
    let army = cityArmyByCity.get(row.city_id);
    if (!army) {
      army = emptyArmy();
      cityArmyByCity.set(row.city_id, army);
    }
    if (row.troop in army) {
      army[row.troop] = Number(row.count);
    }
  }

  const fieldArmyByCity = new Map<string, Partial<Record<TroopKind, number>>>();
  for (const row of tileArmyRes.rows as Array<{ city_id: string; troop: TroopKind; count: number }>) {
    addFieldTroops(ensureFieldMap(fieldArmyByCity, row.city_id), row.troop, Number(row.count));
  }
  for (const row of marchRes.rows as Array<{ city_id: string; troops: Partial<Record<TroopKind, number>> | null }>) {
    addFieldTroopMap(ensureFieldMap(fieldArmyByCity, row.city_id), row.troops);
  }
  for (const row of assistRes.rows as Array<{ city_id: string; troops: Partial<Record<TroopKind, number>> | null }>) {
    addFieldTroopMap(ensureFieldMap(fieldArmyByCity, row.city_id), row.troops);
  }
  for (const row of rallyRes.rows as Array<{ city_id: string; troops: Partial<Record<TroopKind, number>> | null }>) {
    addFieldTroopMap(ensureFieldMap(fieldArmyByCity, row.city_id), row.troops);
  }

  // 主城恒在第一位（rows 已按 created_at, id 排序）
  const out: AccountTroopPoolsCityView[] = [];
  for (const [index, row] of rows.entries()) {
    const levels = levelsByCity.get(row.id) as BuildingLevels;
    const territory = territoryByCity.get(row.id) ?? [];
    const bonusPercent = (row.famous_name ? FAMOUS_PRODUCTION_BONUS_PERCENT : 0) + (row.luoyang_holder ? 5 : 0);
    const guardPercent = row.guard_wit !== null ? guardProductionPercent(Number(row.guard_wit)) : 0;
    // AISLG-317：断粮只看粮食，固定分城的扩张折扣不作用于粮食（不传折扣乘数 = 1）。
    const rates = productionPerHour(levels, territoryDisplayRates(territory), bonusPercent, techs, guardPercent);
    const cityArmy = cityArmyByCity.get(row.id);
    const fieldArmy = fieldArmyByCity.get(row.id);
    const grossFoodUse =
      (cityArmy ? armyFoodUsePerHour(cityArmy) : 0) +
      (fieldArmy ? FIELD_TROOP_FOOD_MULTIPLIER * armyFoodUsePerHour(fieldArmy) : 0);
    const armyUsePerHour = scaledRate(grossFoodUse * (1 - supplyPercent / 100));
    const { gains } = accrueProduction(
      rates,
      { gold: 0, food: row.food_rem, wood: 0, stone: 0, iron: 0 },
      Math.max(0, nowMs - row.settled_at.getTime()),
      storageCaps(levels, techs),
      { gold: row.gold, food: row.food, wood: row.wood, stone: row.stone, iron: row.iron },
      armyUsePerHour,
    );
    const projection = projectStarvation(row.food + gains.food, rates.food - armyUsePerHour, nowMs);
    const record = poolsByCity.get(row.id) ?? emptyPoolRecord();
    const pools: Record<TroopPoolKind, AccountTroopPoolsCityView['wounded']> = record;
    out.push({
      cityId: row.id,
      name: row.name,
      isMain: index === 0,
      starveAt: projection.starveAtMs === null ? null : new Date(projection.starveAtMs).toISOString(),
      wounded: pools.wounded,
      captives: pools.captive,
      deserters: pools.deserter,
    });
  }
  return out;
}
