// GET_CITIES_STATE（op 161，v149，AISLG-328；AISLG-378 改为无锁只读）：
// 在 readPool 上用 city_id = ANY($1) 的集合查询取回账号与所选城池原始快照，不对 cities 加 FOR UPDATE。
// 归属校验在城池查询中与 account_id 一起过滤；指定城任一缺失 / 不属于本账号即整批拒绝。

import type pg from 'pg';
import { TROOP_KINDS, type ArmyCounts, type BuildingKind, type TroopKind } from '../../common/src/protocol';
import { emptyBuildingLevels, type BuildingLevels } from '../../common/src/production';
import { effectiveBuildingLevel } from '../../common/src/rules';
import { loadTechLevels } from '../../common/src/tech-db';
import type { TechLevels } from '../../common/src/tech';
import { effectiveFamousEffectName } from '../../common/src/fixed-cities';
import { expansionTotalWeight, loadAccountFixedCities } from '../../common/src/city-economy';
import type { TerritoryRow } from '../../common/src/world';
import { loadHarvestRowsForCities } from '../../common/src/harvest-order-db';
import type { HarvestEffectRow } from '../../common/src/harvest-order';
import type { CitiesStateSelection } from '../../common/src/batch-cities';
import type { RecruitRow, BuildRow, MarchRow } from './views';

export interface BatchCityRow {
  id: string;
  name: string;
  level: number;
  x: number | null;
  y: number | null;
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
  truce_until: Date | null;
  famous_name: string | null;
  famous_expires_at: Date | null;
  mutiny_next_at: Date | null;
  durability: number | null;
  durability_settled_at: Date | null;
  created_at: Date;
  guard_hero_id: string | null;
  db_now: Date;
}

export interface BatchAccountRow {
  newbie_until: Date | null;
  self_truce_until: Date | null;
  self_truce_used_at: Date | null;
  item_truce_city_id: string | null;
  item_truce_until: Date | null;
  item_truce_next_at: Date | null;
  nobility: number;
  luoyang_holder: boolean;
  main_city_id: string | null;
}

export interface BatchGuardRow {
  city_id: string;
  id: string;
  name: string;
  famous: boolean;
  lead: number;
  force: number;
  wit: number;
  level: number;
}

export interface RawCitiesData {
  account: BatchAccountRow;
  techs: TechLevels;
  mainCityId: string;
  fixedById: Map<string, string>;
  fixedCityIdByCity: Map<string, number>;
  effectNameByCity: Map<string, string | null>;
  expansionWeight: number;
  rows: BatchCityRow[];
  levelsByCity: Map<string, BuildingLevels>;
  territoryByCity: Map<string, TerritoryRow[]>;
  harvestByCity: Map<string, HarvestEffectRow[]>;
  guardByCity: Map<string, BatchGuardRow>;
  armyByCity: Map<string, ArmyCounts>;
  tileArmyByCity: Map<string, Partial<Record<TroopKind, number>>>;
  marchesByFrom: Map<string, MarchRow[]>;
  assistsByCity: Map<string, Array<{ city_id: string; troops: Partial<Record<TroopKind, number>> | null }>>;
  ralliesByCity: Map<string, Array<{ city_id: string; troops: Partial<Record<TroopKind, number>> | null }>>;
  buildsByCity: Map<string, BuildRow[]>;
  recruitsByCity: Map<string, RecruitRow[]>;
  inBattle: Set<string>;
  nowDate: Date;
}

export type RawCitiesLoadResult =
  | { kind: 'ok'; data: RawCitiesData }
  | { kind: 'invalid' }
  | { kind: 'internal' };

const CITY_COLUMNS = `id, name, level, x, y, gold, wood, food, stone, iron,
  settled_at, gold_rem, food_rem, wood_rem, stone_rem, iron_rem,
  population, population_rem, truce_until, famous_name, famous_expires_at, mutiny_next_at,
  durability, durability_settled_at, created_at, guard_hero_id, now() AS db_now`;

function fullArmy(): ArmyCounts {
  const army = {} as ArmyCounts;
  for (const kind of TROOP_KINDS) {
    army[kind] = 0;
  }
  return army;
}

function groupByCity<T extends { city_id: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const bucket = out.get(row.city_id);
    if (bucket) bucket.push(row);
    else out.set(row.city_id, [row]);
  }
  return out;
}

function addTroops(target: Partial<Record<TroopKind, number>>, troops: Partial<Record<TroopKind, number>> | null | undefined): void {
  for (const [troop, raw] of Object.entries(troops ?? {})) {
    const count = Math.floor(Number(raw ?? 0));
    if (count > 0) {
      target[troop as TroopKind] = (target[troop as TroopKind] ?? 0) + count;
    }
  }
}

/**
 * 无锁只读地读取账号与所选城池的集合数据（AISLG-378）。
 * 指定城含非本账号 / 不存在、或账号无城池时返回 invalid / internal。
 */
export async function fetchRawCitiesData(
  client: pg.Pool | pg.PoolClient,
  accountId: string,
  selection: CitiesStateSelection,
): Promise<RawCitiesLoadResult> {
  const isPool = !('release' in client);
  const queryAccount = () => client.query(
    `SELECT a.newbie_until, a.self_truce_until, a.self_truce_used_at, a.nobility, a.item_truce_city_id, a.item_truce_until, a.item_truce_next_at,
            COALESCE(al.luoyang_holder, false) AS luoyang_holder,
            (SELECT c.id FROM cities c WHERE c.account_id = a.id ORDER BY c.created_at, c.id LIMIT 1) AS main_city_id
     FROM accounts a
     LEFT JOIN alliance_members am ON am.account_id = a.id
     LEFT JOIN alliances al ON al.id = am.alliance_id
     WHERE a.id = $1`,
    [accountId],
  );
  const queryCities = () => (selection.kind === 'all'
    ? client.query(`SELECT ${CITY_COLUMNS} FROM cities WHERE account_id = $1 ORDER BY id`, [accountId])
    : client.query(
      `SELECT ${CITY_COLUMNS} FROM cities WHERE account_id = $1 AND id = ANY($2::uuid[]) ORDER BY id`,
      [accountId, selection.ids],
    ));

  const [accountRes, cityRes] = isPool
    ? await Promise.all([queryAccount(), queryCities()])
    : [await queryAccount(), await queryCities()];
  if (!accountRes.rowCount) {
    return { kind: 'internal' };
  }
  const account = accountRes.rows[0] as BatchAccountRow;
  if (!account.main_city_id) {
    return { kind: 'internal' };
  }

  const rows = cityRes.rows as BatchCityRow[];
  if (selection.kind === 'ids' && rows.length !== selection.ids.length) {
    return { kind: 'invalid' };
  }
  if (rows.length === 0) {
    return { kind: 'internal' };
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  const orderedRows = selection.kind === 'all'
    ? [...rows].sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id))
    : selection.ids.map((id) => byId.get(id) as BatchCityRow);
  const ids = orderedRows.map((row) => row.id);
  const nowDate = rows[0].db_now;
  const minSettledAt = new Date(Math.min(...rows.map((row) => new Date(row.settled_at).getTime())));

  const qTechs = () => loadTechLevels(client, accountId);
  const qFixed = () => loadAccountFixedCities(client, accountId);
  const qFixedIds = () => client.query(
    `SELECT c.id AS city_id, f.id AS fixed_id
     FROM cities c JOIN fixed_cities f ON f.x = c.x AND f.y = c.y
     WHERE c.id = ANY($1::uuid[])`,
    [ids],
  );
  const qBuildings = () => client.query(
    `SELECT city_id, kind, level FROM city_buildings WHERE city_id = ANY($1::uuid[])`,
    [ids],
  );
  const qTerritory = () => client.query(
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
    [ids],
  );
  const qGuards = () => client.query(
    `SELECT c.id AS city_id, h.id, h.name, h.famous, h.lead, h.force, h.wit, h.level
     FROM cities c JOIN account_heroes h ON h.id = c.guard_hero_id
     WHERE c.id = ANY($1::uuid[])`,
    [ids],
  );
  const qArmy = () => client.query(`SELECT city_id, troop, count FROM city_army WHERE city_id = ANY($1::uuid[])`, [ids]);
  const qTileArmy = () => client.query(
    `SELECT wt.owner_city_id AS city_id, ta.troop, ta.count
     FROM tile_army ta JOIN world_tiles wt ON wt.x = ta.x AND wt.y = ta.y
     WHERE wt.owner_city_id = ANY($1::uuid[])`,
    [ids],
  );
  const qMarches = () => client.query(
    `SELECT * FROM marches
     WHERE from_city_id = ANY($1::uuid[]) AND status = 'marching'
     ORDER BY from_city_id, arrive_at, id`,
    [ids],
  );
  const qAssists = () => client.query(
    `SELECT from_city_id AS city_id, troops FROM city_assist WHERE from_city_id = ANY($1::uuid[])`,
    [ids],
  );
  const qRallies = () => client.query(
    `SELECT m.from_city_id AS city_id, m.troops
     FROM alliance_rally_members m
     JOIN alliance_rallies r ON r.id = m.rally_id
     WHERE m.from_city_id = ANY($1::uuid[]) AND r.status IN ('gathering', 'marching')`,
    [ids],
  );
  const qBuilds = () => client.query(
    `SELECT * FROM builds
     WHERE city_id = ANY($1::uuid[]) AND status IN ('building', 'queued')
     ORDER BY city_id, CASE WHEN status = 'building' THEN 0 ELSE 1 END, started_at, id`,
    [ids],
  );
  const qRecruits = () => client.query(
    `SELECT * FROM recruits
     WHERE city_id = ANY($1::uuid[]) AND status IN ('recruiting', 'queued')
     ORDER BY city_id, CASE WHEN status = 'recruiting' THEN 0 ELSE 1 END, started_at, id`,
    [ids],
  );
  const qBattleMarch = () => client.query(
    `SELECT DISTINCT wt.owner_city_id AS city_id
     FROM marches m JOIN world_tiles wt ON wt.x = m.x AND wt.y = m.y
     WHERE wt.owner_city_id = ANY($1::uuid[]) AND m.status = 'marching'`,
    [ids],
  );
  const qBattleNpc = () => client.query(
    `SELECT DISTINCT target_city_id AS city_id
     FROM npc_attacks WHERE target_city_id = ANY($1::uuid[]) AND resolved_at IS NULL`,
    [ids],
  );
  const qHarvest = () => loadHarvestRowsForCities(client, ids, minSettledAt, nowDate);

  // readPool 上并发执行两批独立集合查询（单 PoolClient 仍顺序执行，避免 pg 并发警告）
  let techs: TechLevels;
  let fixed: Awaited<ReturnType<typeof loadAccountFixedCities>>;
  let fixedIdRes: pg.QueryResult;
  let buildingRes: pg.QueryResult;
  let territoryRes: pg.QueryResult;
  let guardRes: pg.QueryResult;
  let armyRes: pg.QueryResult;
  let tileArmyRes: pg.QueryResult;
  let marchRes: pg.QueryResult;
  let assistRes: pg.QueryResult;
  let rallyRes: pg.QueryResult;
  let buildRes: pg.QueryResult;
  let recruitRes: pg.QueryResult;
  let battleMarchRes: pg.QueryResult;
  let battleNpcRes: pg.QueryResult;
  let harvestByCity: Map<string, HarvestEffectRow[]>;

  if (isPool) {
    [techs, fixed, fixedIdRes, buildingRes, territoryRes, guardRes, armyRes, tileArmyRes] = await Promise.all([
      qTechs(), qFixed(), qFixedIds(), qBuildings(), qTerritory(), qGuards(), qArmy(), qTileArmy(),
    ]);
    [marchRes, assistRes, rallyRes, buildRes, recruitRes, battleMarchRes, battleNpcRes, harvestByCity] = await Promise.all([
      qMarches(), qAssists(), qRallies(), qBuilds(), qRecruits(), qBattleMarch(), qBattleNpc(), qHarvest(),
    ]);
  } else {
    techs = await qTechs();
    fixed = await qFixed();
    fixedIdRes = await qFixedIds();
    buildingRes = await qBuildings();
    territoryRes = await qTerritory();
    guardRes = await qGuards();
    armyRes = await qArmy();
    tileArmyRes = await qTileArmy();
    marchRes = await qMarches();
    assistRes = await qAssists();
    rallyRes = await qRallies();
    buildRes = await qBuilds();
    recruitRes = await qRecruits();
    battleMarchRes = await qBattleMarch();
    battleNpcRes = await qBattleNpc();
    harvestByCity = await qHarvest();
  }

  const fixedById = new Map(fixed.map((row) => [row.id, row.tier]));
  const expansionWeight = expansionTotalWeight(fixed.map((row) => row.tier));
  const fixedCityIdByCity = new Map<string, number>(
    (fixedIdRes.rows as Array<{ city_id: string; fixed_id: number }>).map((r) => [r.city_id, Number(r.fixed_id)]),
  );

  const levelsByCity = new Map<string, BuildingLevels>();
  const effectNameByCity = new Map<string, string | null>(
    orderedRows.map((row) => [row.id, effectiveFamousEffectName(row.famous_name, fixedCityIdByCity.get(row.id) ?? null)]),
  );
  for (const id of ids) {
    levelsByCity.set(id, emptyBuildingLevels());
  }
  for (const row of buildingRes.rows as Array<{ city_id: string; kind: string; level: number }>) {
    const levels = levelsByCity.get(row.city_id);
    if (levels && (Object.keys(levels) as BuildingKind[]).includes(row.kind as BuildingKind)) {
      levels[row.kind as BuildingKind] = effectiveBuildingLevel(
        row.kind as BuildingKind,
        row.level,
        effectNameByCity.get(row.city_id) ?? null,
      );
    }
  }

  const territoryByCity = new Map<string, TerritoryRow[]>();
  for (const row of territoryRes.rows as Array<TerritoryRow & { city_id: string }>) {
    const { city_id: cityId, ...tile } = row;
    const tileWithFamous: TerritoryRow = { ...tile, famous_name: effectNameByCity.get(cityId) ?? null };
    const bucket = territoryByCity.get(cityId);
    if (bucket) bucket.push(tileWithFamous);
    else territoryByCity.set(cityId, [tileWithFamous]);
  }

  const guardByCity = new Map<string, BatchGuardRow>();
  for (const row of guardRes.rows as BatchGuardRow[]) {
    guardByCity.set(row.city_id, row);
  }
  const armyByCity = new Map<string, ArmyCounts>();
  for (const id of ids) {
    armyByCity.set(id, fullArmy());
  }
  for (const row of armyRes.rows as Array<{ city_id: string; troop: string; count: number }>) {
    const army = armyByCity.get(row.city_id);
    if (army && (row.troop in army)) {
      army[row.troop as TroopKind] = Math.max(0, Number(row.count));
    }
  }
  const tileArmyByCity = new Map<string, Partial<Record<TroopKind, number>>>();
  for (const row of tileArmyRes.rows as Array<{ city_id: string; troop: TroopKind; count: number }>) {
    const bucket = tileArmyByCity.get(row.city_id) ?? {};
    addTroops(bucket, { [row.troop]: Number(row.count) } as Partial<Record<TroopKind, number>>);
    tileArmyByCity.set(row.city_id, bucket);
  }
  const marchesByFrom = new Map<string, MarchRow[]>();
  for (const row of marchRes.rows as MarchRow[]) {
    const bucket = marchesByFrom.get(row.from_city_id);
    if (bucket) bucket.push(row);
    else marchesByFrom.set(row.from_city_id, [row]);
  }
  const assistsByCity = groupByCity(
    assistRes.rows as Array<{ city_id: string; troops: Partial<Record<TroopKind, number>> | null }>,
  );
  const ralliesByCity = groupByCity(
    rallyRes.rows as Array<{ city_id: string; troops: Partial<Record<TroopKind, number>> | null }>,
  );
  const buildsByCity = groupByCity(buildRes.rows as Array<BuildRow & { city_id: string }>);
  const recruitsByCity = groupByCity(recruitRes.rows as Array<RecruitRow & { city_id: string }>);
  const inBattle = new Set<string>([
    ...(battleMarchRes.rows as Array<{ city_id: string }>).map((row) => row.city_id),
    ...(battleNpcRes.rows as Array<{ city_id: string }>).map((row) => row.city_id),
  ]);

  return {
    kind: 'ok',
    data: {
      account,
      techs,
      mainCityId: account.main_city_id,
      fixedById,
      fixedCityIdByCity,
      effectNameByCity,
      expansionWeight,
      rows: orderedRows,
      levelsByCity,
      territoryByCity,
      harvestByCity,
      guardByCity,
      armyByCity,
      tileArmyByCity,
      marchesByFrom,
      assistsByCity,
      ralliesByCity,
      buildsByCity,
      recruitsByCity,
      inBattle,
      nowDate,
    },
  };
}
