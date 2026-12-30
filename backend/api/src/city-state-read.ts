// 无锁只读的城池快照与状态查询（AISLG-378）：
// - 全程走 readPool，不开事务、不加 FOR UPDATE、不落库 UPDATE cities / persistTileReserves / emitReserveDepletions；
// - 读取原始快照后在内存中调用 computeCitySettlement（与写路径 settleCityProduction 同函数同口径）
//   推演资源、人口、野地储量与断粮时间；
// - 独立子查询在 readPool 上用 Promise.all 适度并发，压低单次 GET_STATE 的串行往返耗时。

import type pg from 'pg';
import {
  BUILDING_KINDS,
  type BuildingKind,
  type CityView,
  type TroopKind,
} from '../../common/src/protocol';
import {
  computeArmyFoodUsePerHour,
  computeCitySettlement,
  emptyBuildingLevels,
  type CityProductionRow,
} from '../../common/src/production';
import { effectiveBuildingLevel } from '../../common/src/rules';
import { loadCityTroopPools } from '../../common/src/troop-pools-db';
import { guardProductionPercent } from '../../common/src/hero';
import { loadTerritory } from '../../common/src/world-db';
import { loadCityFacilities, type FacilityRow } from '../../common/src/facility-db';
import { applyReserveUpdates } from '../../common/src/wilderness-reserve';
import { FAMOUS_PRODUCTION_BONUS_PERCENT } from '../../common/src/famous-city';
import { cityInBattle } from '../../common/src/city-battle';
import {
  expansionDecayMultiplier,
  expansionTotalWeight,
  fixedCityTierWeight,
  loadAccountFixedCities,
  type CityExpansion,
} from '../../common/src/city-economy';
import { effectiveFamousEffectName } from '../../common/src/fixed-cities';
import { loadCityDefenses, loadDefenseCrafts } from '../../common/src/city-defense-db';
import { loadAssistsFromCity, loadCityAssists } from '../../common/src/city-assist-db';
import { loadTechLevels } from '../../common/src/tech-db';
import { cityStratagemView, loadActiveCityEffects } from '../../common/src/stratagem-db';
import { loadHarvestRowsForCityState } from '../../common/src/harvest-order-db';
import { activeCityHarvestUntil, activeTileHarvestUntil } from '../../common/src/harvest-order';
import { currentCityId } from './city-scope';
import { loadCityArmy, type CitySnapshot } from './city-snapshot';
import { toCityView, type BuildRow, type MarchRow, type RecruitRow } from './views';

/** GET_STATE 合并读取的账号级原始行（一次 SELECT 取齐保护状态、礼金、元宝、掠夺次数、幕僚令、通商令、洛阳加成） */
export interface AccountStateRow {
  newbie_until: Date | null;
  self_truce_until: Date | null;
  self_truce_used_at: Date | null;
  nobility: number;
  item_truce_city_id: string | null;
  item_truce_until: Date | null;
  item_truce_next_at: Date | null;
  gift: number | string;
  ingot: number | string;
  plunder_day: number | null;
  plunder_day_count: number | null;
  agent_slot_count: number | null;
  agent_slot_until: Date | null;
  trade_permit_until: Date | null;
  luoyang_holder: boolean;
  db_now: Date;
}

interface ReadonlyCityBaseRow extends CityProductionRow {
  name: string;
  level: number;
  x: number | null;
  y: number | null;
  truce_until: Date | null;
  famous_name: string | null;
  famous_expires_at: Date | null;
  mutiny_next_at: Date | null;
  durability: number | null;
  durability_settled_at: Date | null;
  db_now: Date;
  main_city_id: string | null;
  fixed_city_id: number | null;
  guard_id: string | null;
  guard_name: string | null;
  guard_famous: boolean | null;
  guard_lead: number | null;
  guard_force: number | null;
  guard_wit: number | null;
  guard_level: number | null;
}

export interface ReadonlyCityLoadResult {
  snap: CitySnapshot;
  dbNow: Date;
  account: AccountStateRow;
}

/** 一次查询取齐 GET_STATE 所需的全部 accounts 列（含洛阳联盟加成与数据库当前时刻） */
export async function loadAccountStateRow(
  pool: pg.Pool,
  accountId: string,
): Promise<AccountStateRow | null> {
  const res = await pool.query(
    `SELECT a.newbie_until, a.self_truce_until, a.self_truce_used_at, a.nobility,
            a.item_truce_city_id, a.item_truce_until, a.item_truce_next_at,
            a.gift, a.ingot, a.plunder_day, a.plunder_day_count,
            a.agent_slot_count, a.agent_slot_until, a.trade_permit_until,
            COALESCE(al.luoyang_holder, false) AS luoyang_holder,
            now() AS db_now
     FROM accounts a
     LEFT JOIN alliance_members am ON am.account_id = a.id
     LEFT JOIN alliances al ON al.id = am.alliance_id
     WHERE a.id = $1`,
    [accountId],
  );
  return (res.rows[0] as AccountStateRow | undefined) ?? null;
}

function addFieldTroops(
  target: Partial<Record<TroopKind, number>>,
  troops: Partial<Record<TroopKind, number>> | null | undefined,
): void {
  for (const [troop, raw] of Object.entries(troops ?? {})) {
    const count = Math.floor(Number(raw ?? 0));
    if (count > 0) {
      target[troop as TroopKind] = (target[troop as TroopKind] ?? 0) + count;
    }
  }
}

/** 无锁只读加载单城快照并在内存中按 settled_at -> db_now 纯计算推演生产、人口与野地储量 */
export async function loadCitySnapshotReadonly(
  pool: pg.Pool,
  accountId: string,
  cityId: string | undefined = currentCityId(),
  preloadedAccount?: AccountStateRow,
): Promise<ReadonlyCityLoadResult | null> {
  const cityPromise = pool.query(
    `SELECT c.id, c.name, c.level, c.x, c.y, c.gold, c.wood, c.food, c.stone, c.iron,
            c.settled_at, c.gold_rem, c.food_rem, c.wood_rem, c.stone_rem, c.iron_rem,
            c.population, c.population_rem, c.truce_until, c.famous_name, c.famous_expires_at,
            c.mutiny_next_at, c.durability, c.durability_settled_at, now() AS db_now,
            (SELECT c2.id FROM cities c2 WHERE c2.account_id = c.account_id ORDER BY c2.created_at, c2.id LIMIT 1) AS main_city_id,
            f.id AS fixed_city_id,
            h.id AS guard_id, h.name AS guard_name, h.famous AS guard_famous,
            h.lead AS guard_lead, h.force AS guard_force, h.wit AS guard_wit, h.level AS guard_level
     FROM cities c
     LEFT JOIN fixed_cities f ON f.x = c.x AND f.y = c.y
     LEFT JOIN account_heroes h ON h.id = c.guard_hero_id
     WHERE c.account_id = $1 AND ($2::uuid IS NULL OR c.id = $2::uuid)
     ORDER BY c.created_at, c.id LIMIT 1`,
    [accountId, cityId ?? null],
  );
  const [cityRes, account] = await Promise.all([
    cityPromise,
    preloadedAccount ? Promise.resolve(preloadedAccount) : loadAccountStateRow(pool, accountId),
  ]);
  if (!cityRes.rowCount || !account) {
    return null;
  }
  const row = cityRes.rows[0] as ReadonlyCityBaseRow;
  const dbNow = row.db_now;
  const dbNowMs = dbNow.getTime();
  const mainCityId = row.main_city_id ?? row.id;
  const fixedCityId = row.fixed_city_id === null ? null : Number(row.fixed_city_id);
  const effectName = effectiveFamousEffectName(row.famous_name, fixedCityId);
  const needExpansionQuery = row.id !== mainCityId && fixedCityId !== null;

  // 在 readPool 上适度并发执行互不依赖的只读查询（绝不在同一个 PoolClient 上并发）
  const [
    buildingRes,
    techs,
    fixedCities,
    territory,
    facilityRows,
    tileArmyRes,
    harvestRows,
    queueRes,
    recruitRes,
  ] = await Promise.all([
    pool.query(`SELECT kind, level FROM city_buildings WHERE city_id = $1`, [row.id]),
    loadTechLevels(pool, accountId),
    needExpansionQuery ? loadAccountFixedCities(pool, accountId) : Promise.resolve([]),
    loadTerritory(pool, row.id),
    loadCityFacilities(pool, row.id),
    pool.query(
      `SELECT ta.troop, ta.count
       FROM tile_army ta JOIN world_tiles wt ON wt.x = ta.x AND wt.y = ta.y
       WHERE wt.owner_city_id = $1`,
      [row.id],
    ),
    loadHarvestRowsForCityState(pool, row.id, accountId, row.settled_at, dbNow),
    pool.query(
      `SELECT * FROM builds
       WHERE city_id = $1 AND status IN ('building', 'queued')
       ORDER BY CASE status WHEN 'building' THEN 0 ELSE 1 END, started_at, id`,
      [row.id],
    ),
    pool.query(
      `SELECT * FROM recruits
       WHERE city_id = $1 AND status IN ('recruiting', 'queued')
       ORDER BY CASE status WHEN 'recruiting' THEN 0 ELSE 1 END, started_at, id`,
      [row.id],
    ),
  ]);

  const [
    army,
    troopPools,
    inBattle,
    effectRows,
    defenseStock,
    defenseCrafts,
    assistsIn,
    assistsOut,
    rallyRes,
    marchRes,
  ] = await Promise.all([
    loadCityArmy(pool, row.id),
    loadCityTroopPools(pool, row.id),
    cityInBattle(pool, row.id),
    loadActiveCityEffects(pool, row.id, dbNow),
    loadCityDefenses(pool, row.id),
    loadDefenseCrafts(pool, row.id),
    loadCityAssists(pool, row.id),
    loadAssistsFromCity(pool, row.id),
    pool.query(
      `SELECT m.troops
       FROM alliance_rally_members m
       JOIN alliance_rallies r ON r.id = m.rally_id
       WHERE m.from_city_id = $1 AND r.status IN ('gathering', 'marching')`,
      [row.id],
    ),
    pool.query(
      `SELECT * FROM marches
       WHERE from_city_id = $1 AND status = 'marching'
       ORDER BY arrive_at, id`,
      [row.id],
    ),
  ]);

  const levels = emptyBuildingLevels();
  for (const b of buildingRes.rows as Array<{ kind: BuildingKind; level: number }>) {
    if ((BUILDING_KINDS as readonly string[]).includes(b.kind)) {
      levels[b.kind] = effectiveBuildingLevel(b.kind, b.level, effectName);
    }
  }
  const facilities = new Map<string, FacilityRow>();
  for (const facility of facilityRows) {
    facilities.set(`${facility.x},${facility.y}`, facility);
  }
  let expansion: CityExpansion = {
    accountId,
    mainCityId,
    isFixedBranch: false,
    totalWeight: 0,
    multiplier: 1,
  };
  if (needExpansionQuery) {
    const fixed = fixedCities.find((city) => city.id === row.id);
    const totalWeight = expansionTotalWeight(fixedCities.map((city) => city.tier));
    expansion = {
      accountId,
      mainCityId,
      isFixedBranch: Boolean(fixed),
      totalWeight,
      multiplier: fixed ? (fixedCityTierWeight(fixed.tier) || 1) * expansionDecayMultiplier(totalWeight) : 1,
    };
  }

  const marches = marchRes.rows as MarchRow[];
  const rallyRows = rallyRes.rows as Array<{ troops: Partial<Record<TroopKind, number>> | null }>;
  const fieldTroops: Partial<Record<TroopKind, number>> = {};
  for (const tileArmy of tileArmyRes.rows as Array<{ troop: TroopKind; count: number }>) {
    addFieldTroops(fieldTroops, { [tileArmy.troop]: tileArmy.count });
  }
  for (const march of marches) {
    addFieldTroops(fieldTroops, march.troops);
  }
  for (const assist of assistsOut) {
    addFieldTroops(fieldTroops, assist.troops);
  }
  for (const rally of rallyRows) {
    addFieldTroops(fieldTroops, rally.troops);
  }
  const armyFoodUsePerHour = computeArmyFoodUsePerHour(army, fieldTroops, techs);

  const guardHero = row.guard_id
    ? {
        id: row.guard_id,
        name: row.guard_name as string,
        famous: Boolean(row.guard_famous),
        lead: Number(row.guard_lead ?? 0),
        force: Number(row.guard_force ?? 0),
        wit: Number(row.guard_wit ?? 0),
        level: Number(row.guard_level ?? 0),
      }
    : null;
  const guardPercent = guardHero ? guardProductionPercent(guardHero.wit) : 0;
  const productionBonusPercent = row.famous_name ? FAMOUS_PRODUCTION_BONUS_PERCENT : 0;
  const luoyangBonusPercent = account.luoyang_holder ? 5 : 0;
  const settledAtMs = row.settled_at.getTime();
  const settlementHarvestRows = harvestRows.filter(
    (effect) => effect.starts_at.getTime() < dbNowMs && effect.ends_at.getTime() > settledAtMs,
  );
  const settled = computeCitySettlement({
    city: row,
    levels,
    now: dbNow,
    territory,
    foodUsePerHour: armyFoodUsePerHour,
    bonusPercent: productionBonusPercent + luoyangBonusPercent,
    techs,
    guardPercent,
    expansionMultiplier: expansion.multiplier,
    harvestRows: settlementHarvestRows,
  });
  applyReserveUpdates(territory, settled.reserves.updates);

  const territoryKeys = new Set(territory.map((tile) => `${tile.x},${tile.y}`));
  const activeHarvestRows = harvestRows.filter(
    (effect) =>
      effect.starts_at.getTime() <= dbNowMs &&
      effect.ends_at.getTime() > dbNowMs &&
      (effect.target_type === 'city' || (effect.x !== null && effect.y !== null && territoryKeys.has(`${effect.x},${effect.y}`))),
  );
  const harvestCityUntil = activeCityHarvestUntil(activeHarvestRows, row.id, dbNow);
  const harvestTileUntil = activeTileHarvestUntil(activeHarvestRows, row.id, dbNow);

  const snap: CitySnapshot = {
    cityId: row.id,
    name: row.name,
    cityLevel: row.level,
    x: row.x,
    y: row.y,
    truceUntil: row.truce_until,
    itemTruceUntil: account.item_truce_city_id === row.id ? account.item_truce_until : null,
    itemTruceNextAt: account.item_truce_next_at ?? null,
    newbieUntil: account.newbie_until ?? null,
    shieldUntil: account.self_truce_until ?? null,
    nobility: Math.max(0, Number(account.nobility ?? 0)),
    shieldUsedAt: account.self_truce_used_at ?? null,
    durability: row.durability,
    durabilitySettledAt: row.durability_settled_at,
    mainCityId,
    mutinyNextAt: row.mutiny_next_at,
    famousName: row.famous_name,
    fixedCityId,
    effectName,
    famousExpiresAt: row.famous_name ? row.famous_expires_at : null,
    productionBonusPercent,
    luoyangBonusPercent,
    guardProductionPercent: guardPercent,
    guardHero,
    techs,
    levels,
    resources: settled.resources,
    population: settled.population,
    army,
    armyFoodUsePerHour,
    inBattle,
    troopPools,
    stratagems: cityStratagemView(effectRows),
    queue: queueRes.rows as BuildRow[],
    recruitQueue: recruitRes.rows as RecruitRow[],
    defenseStock,
    defenseCrafts,
    assistsIn,
    assistsOut,
    ralliesOutCount: rallyRows.length,
    marches,
    territory,
    facilities,
    expansion,
    harvestCityUntil,
    harvestTileUntil,
    dbNow,
  };
  return { snap, dbNow, account };
}

/** 无锁只读查询账号当前城池状态；按 settled_at -> db_now 在内存中推演资源与野地储量 */
export async function loadCityState(
  pool: pg.Pool,
  accountId: string,
  cityId: string | undefined = currentCityId(),
): Promise<CityView | null> {
  const loaded = await loadCitySnapshotReadonly(pool, accountId, cityId);
  return loaded ? toCityView(loaded.snap, loaded.dbNow) : null;
}
