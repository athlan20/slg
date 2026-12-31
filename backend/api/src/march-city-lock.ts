// 出征 / 侦察专用轻量锁城快照（AISLG-319，AISLG-352 去重查询，AISLG-391 合并 SQL）：
// 与 lockCitySnapshot 保持相同锁序（cities FOR UPDATE OF c）与资源懒结算口径：
// 1. 锁城查询联表 accounts / account_heroes / alliance_members / alliances / fixed_cities /
//    city_stratagem_effects，一次往返取齐免战卡、城守智力、洛阳加成与政令、十面埋伏与主城标识；
// 2. snapshot_ms 把建筑 / 科技 / 领地 / 野地驻军 / 城内驻军 / 在途行军 / 协防 / 集结 /
//    丰收令区间 / 固定分城扩张权重合并为单条 SQL（消除 8+ 次串行往返与 tile_army 重复扫描）；
// 3. 把已加载字段全部透传给 settleCityProduction，production_ms 仅执行必要落库 UPDATE。

import type pg from 'pg';
import {
  BUILDING_KINDS,
  TROOP_KINDS,
  type BuildingKind,
  type Resources,
  type TerrainKind,
  type TroopKind,
} from '../../common/src/protocol';
import {
  computeArmyFoodUsePerHour,
  emptyBuildingLevels,
  settleCityProduction,
  type BuildingLevels,
  type CityProductionRow,
} from '../../common/src/production';
import { effectiveBuildingLevel } from '../../common/src/rules';
import { emptyTechLevels, isTechKind, type TechLevels } from '../../common/src/tech';
import { FAMOUS_PRODUCTION_BONUS_PERCENT } from '../../common/src/famous-city';
import { effectiveFamousEffectName } from '../../common/src/fixed-cities';
import { guardProductionPercent } from '../../common/src/hero';
import { isDecreeKind, type DecreeKind } from '../../common/src/luoyang';
import { moveAttackLockAt } from '../../common/src/move-city-db';
import {
  expansionDecayMultiplier,
  expansionTotalWeight,
  fixedCityTierWeight,
  type CityExpansion,
} from '../../common/src/city-economy';
import type { HarvestEffectRow } from '../../common/src/harvest-order';
import type { TerritoryRow } from '../../common/src/world';
import { phase } from '../../common/src/perf';
import { currentCityId } from './city-scope';
import { marchStage } from './march-diagnostics';
import { marchPhase } from './march-phase-timing';

export interface MarchCitySnapshot {
  cityId: string;
  x: number | null;
  y: number | null;
  famousName: string | null;
  effectName: string | null;
  levels: BuildingLevels;
  techs: TechLevels;
  resources: Resources;
  army: Record<TroopKind, number>;
  /** 本城在外部队数：进行中非商队行军 + 名下野地数 + 派出协防数 + 进行中集结数（与 deployCountOf 同口径） */
  deployCount: number;
  /** 锁城时刻的数据库时钟 */
  dbNow: Date;
  moveLock: ReturnType<typeof moveAttackLockAt>;
  /** 当前城生效的道具免战卡截止时刻（联表 accounts 取回，无或已过期为 null） */
  itemTruceUntil: Date | null;
  /** 洛阳之主联盟当前生效政令（联表 alliances 取回，非洛阳之主或已过期为 null） */
  activeDecree: { kind: DecreeKind; until: Date } | null;
  /** 十面埋伏阻塞出兵剩余秒数（联表 city_stratagem_effects 取回，无或已过期为 null） */
  ambushLeftSeconds: number | null;
}

interface LockCityRow extends CityProductionRow {
  x: number | null;
  y: number | null;
  famous_name: string | null;
  db_now: Date;
  move_lock_until: Date | null;
  fixed_id: number | null;
  main_city_id: string | null;
  item_truce_city_id: string | null;
  item_truce_until: Date | null;
  guard_wit: number | string | null;
  luoyang_holder: boolean | null;
  decree_kind: string | null;
  decree_until: Date | null;
  ambush_until: Date | null;
}

interface SnapshotQueryRow {
  buildings: Array<{ kind: string; level: number }> | null;
  techs: Array<{ tech: string; level: number }> | null;
  territory: Array<{
    x: number;
    y: number;
    terrain: TerrainKind;
    level: number;
    reserve: number | null;
    reserve_at: string | Date | null;
  }> | null;
  tile_army: Array<{ x: number; y: number; troop: string; count: number }> | null;
  city_army: Array<{ troop: string; count: number }> | null;
  marches: Array<{ purpose?: string; troops: Partial<Record<TroopKind, number>> | null }> | null;
  assists: Array<{ troops: Partial<Record<TroopKind, number>> | null }> | null;
  rallies: Array<{ troops: Partial<Record<TroopKind, number>> | null }> | null;
  harvest_orders: Array<{
    target_type: 'city' | 'tile';
    city_id: string;
    x: number | null;
    y: number | null;
    starts_at: string | Date;
    ends_at: string | Date;
  }> | null;
  fixed_cities: Array<{ id: string; tier: string }> | null;
}

const LOCK_CITY_SQL = `SELECT c.id, c.x, c.y, c.gold, c.wood, c.food, c.stone, c.iron,
       c.settled_at, c.gold_rem, c.food_rem, c.wood_rem, c.stone_rem, c.iron_rem,
       c.population, c.population_rem, c.famous_name, c.move_lock_until,
       now() AS db_now,
       f.id AS fixed_id,
       (SELECT c2.id FROM cities c2 WHERE c2.account_id = c.account_id ORDER BY c2.created_at, c2.id LIMIT 1) AS main_city_id,
       a.item_truce_city_id, a.item_truce_until,
       h.wit AS guard_wit,
       COALESCE(al.luoyang_holder, false) AS luoyang_holder,
       al.decree_kind, al.decree_until,
       cse.until AS ambush_until
FROM cities c
LEFT JOIN fixed_cities f ON f.x = c.x AND f.y = c.y
LEFT JOIN accounts a ON a.id = c.account_id
LEFT JOIN account_heroes h ON h.id = c.guard_hero_id
LEFT JOIN alliance_members am ON am.account_id = c.account_id
LEFT JOIN alliances al ON al.id = am.alliance_id
LEFT JOIN city_stratagem_effects cse ON cse.city_id = c.id AND cse.kind = 'ambush_all_sides'
WHERE c.account_id = $1 AND ($2::uuid IS NULL OR c.id = $2::uuid)
ORDER BY c.created_at LIMIT 1
FOR UPDATE OF c`;

// 单条 SQL 拉取锁城后的全部出征与结算快照（JSON 子查询避免笛卡尔积与重复往返）。
const MARCH_SNAPSHOT_SQL = `SELECT
  COALESCE((SELECT json_agg(b) FROM (
    SELECT kind, level FROM city_buildings WHERE city_id = $1
  ) b), '[]'::json) AS buildings,
  COALESCE((SELECT json_agg(t) FROM (
    SELECT tech, level FROM account_techs WHERE account_id = $2
  ) t), '[]'::json) AS techs,
  COALESCE((SELECT json_agg(wt ORDER BY wt.y, wt.x) FROM (
    SELECT x, y, terrain, level, reserve, reserve_at
    FROM world_tiles WHERE owner_city_id = $1 AND kind = 'wilderness'
  ) wt), '[]'::json) AS territory,
  COALESCE((SELECT json_agg(ta) FROM (
    SELECT ta.x, ta.y, ta.troop, ta.count
    FROM tile_army ta JOIN world_tiles wt ON wt.x = ta.x AND wt.y = ta.y
    WHERE wt.owner_city_id = $1
  ) ta), '[]'::json) AS tile_army,
  COALESCE((SELECT json_agg(ca) FROM (
    SELECT troop, count FROM city_army WHERE city_id = $1
  ) ca), '[]'::json) AS city_army,
  COALESCE((SELECT json_agg(m) FROM (
    SELECT purpose, troops FROM marches WHERE from_city_id = $1 AND status = 'marching'
  ) m), '[]'::json) AS marches,
  COALESCE((SELECT json_agg(asst) FROM (
    SELECT troops FROM city_assist WHERE from_city_id = $1
  ) asst), '[]'::json) AS assists,
  COALESCE((SELECT json_agg(rl) FROM (
    SELECT m.troops
    FROM alliance_rally_members m JOIN alliance_rallies r ON r.id = m.rally_id
    WHERE m.from_city_id = $1 AND r.status IN ('gathering', 'marching')
  ) rl), '[]'::json) AS rallies,
  COALESCE((SELECT json_agg(ho ORDER BY ho.starts_at, ho.ends_at) FROM (
    SELECT h.target_type, h.city_id, h.x, h.y, h.starts_at, h.ends_at
    FROM harvest_orders h
    WHERE $4::timestamptz > $3::timestamptz
      AND h.city_id = $1 AND h.account_id = $2
      AND h.starts_at < $4::timestamptz AND h.ends_at > $3::timestamptz
  ) ho), '[]'::json) AS harvest_orders,
  COALESCE((SELECT json_agg(fc) FROM (
    SELECT c.id, f.tier
    FROM cities c JOIN fixed_cities f ON f.x = c.x AND f.y = c.y
    WHERE $5::boolean AND c.account_id = $2 AND c.id <> $6::uuid
  ) fc), '[]'::json) AS fixed_cities`;

function toDate(value: string | Date): Date {
  return value instanceof Date ? value : new Date(value);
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

export async function lockCityForMarch(
  client: pg.PoolClient,
  accountId: string,
  cityId: string | undefined = currentCityId(),
): Promise<MarchCitySnapshot | null> {
  const sel = await client.query({ name: 'slg_march_lock_v1', text: LOCK_CITY_SQL, values: [accountId, cityId ?? null] });
  if (!sel.rowCount) {
    return null;
  }
  const row = sel.rows[0] as LockCityRow;
  const dbNow = toDate(row.db_now);
  const dbNowMs = dbNow.getTime();
  const settledAt = toDate(row.settled_at);
  const fixedId = row.fixed_id === null || row.fixed_id === undefined ? null : Number(row.fixed_id);
  const mainCityId = row.main_city_id ?? row.id;
  const needExpansion = row.id !== mainCityId && fixedId !== null;
  const effectName = effectiveFamousEffectName(row.famous_name, fixedId);

  // AISLG-377 / AISLG-391：snapshot_ms 覆盖单条合并快照 SQL 与内存聚合
  const parsed = await marchPhase('snapshot_ms', async () => {
    const res = await client.query({
      name: 'slg_march_snapshot_v1',
      text: MARCH_SNAPSHOT_SQL,
      values: [
        row.id,
        accountId,
        settledAt,
        dbNow,
        needExpansion,
        mainCityId,
      ],
    });
    const snap = (res.rows[0] ?? {}) as SnapshotQueryRow;

    const levels = emptyBuildingLevels();
    for (const b of snap.buildings ?? []) {
      if ((BUILDING_KINDS as readonly string[]).includes(b.kind)) {
        levels[b.kind as BuildingKind] = effectiveBuildingLevel(b.kind as BuildingKind, Number(b.level), effectName);
      }
    }

    const techs = emptyTechLevels();
    for (const t of snap.techs ?? []) {
      if (isTechKind(t.tech)) {
        techs[t.tech] = Number(t.level);
      }
    }

    const cityArmy = Object.fromEntries(TROOP_KINDS.map((kind) => [kind, 0])) as Record<TroopKind, number>;
    for (const a of snap.city_army ?? []) {
      if (a.troop in cityArmy) {
        cityArmy[a.troop as TroopKind] = Number(a.count);
      }
    }

    const fieldCounts: Partial<Record<TroopKind, number>> = {};
    const garrisonByTile = new Map<string, number>();
    for (const ta of snap.tile_army ?? []) {
      const cnt = Number(ta.count);
      if (cnt > 0) {
        const key = `${ta.x},${ta.y}`;
        garrisonByTile.set(key, (garrisonByTile.get(key) ?? 0) + cnt);
        addFieldTroops(fieldCounts, { [ta.troop]: cnt });
      }
    }

    const territory: TerritoryRow[] = (snap.territory ?? []).map((wt) => ({
      x: Number(wt.x),
      y: Number(wt.y),
      terrain: wt.terrain,
      level: Number(wt.level),
      reserve: wt.reserve === null || wt.reserve === undefined ? null : Number(wt.reserve),
      reserve_at: wt.reserve_at === null || wt.reserve_at === undefined ? null : toDate(wt.reserve_at),
      garrison: garrisonByTile.get(`${wt.x},${wt.y}`) ?? 0,
      famous_name: effectName,
    }));

    const marches = snap.marches ?? [];
    let deployMarches = 0;
    for (const m of marches) {
      if (m.purpose !== 'caravan') {
        deployMarches += 1;
      }
      addFieldTroops(fieldCounts, m.troops);
    }
    const assists = snap.assists ?? [];
    for (const asst of assists) {
      addFieldTroops(fieldCounts, asst.troops);
    }
    const rallies = snap.rallies ?? [];
    for (const rl of rallies) {
      addFieldTroops(fieldCounts, rl.troops);
    }

    const harvestRows: HarvestEffectRow[] = (snap.harvest_orders ?? []).map((h) => ({
      target_type: h.target_type,
      city_id: h.city_id,
      x: h.x === null || h.x === undefined ? null : Number(h.x),
      y: h.y === null || h.y === undefined ? null : Number(h.y),
      starts_at: toDate(h.starts_at),
      ends_at: toDate(h.ends_at),
    }));

    let expansion: CityExpansion = {
      accountId,
      mainCityId,
      isFixedBranch: false,
      totalWeight: 0,
      multiplier: 1,
    };
    if (needExpansion) {
      const fixedRows = snap.fixed_cities ?? [];
      const fixed = fixedRows.find((fc) => fc.id === row.id);
      const totalWeight = expansionTotalWeight(fixedRows.map((fc) => fc.tier));
      expansion = {
        accountId,
        mainCityId,
        isFixedBranch: Boolean(fixed),
        totalWeight,
        multiplier: fixed ? (fixedCityTierWeight(fixed.tier) || 1) * expansionDecayMultiplier(totalWeight) : 1,
      };
    }

    const foodUsePerHour = computeArmyFoodUsePerHour(cityArmy, fieldCounts, techs);
    return {
      levels,
      techs,
      territory,
      cityArmy,
      foodUsePerHour,
      deployCount: deployMarches + territory.length + assists.length + rallies.length,
      harvestRows,
      expansion,
    };
  });

  const guardPercent = row.guard_wit !== null && row.guard_wit !== undefined ? guardProductionPercent(Number(row.guard_wit)) : 0;
  const bonusPercent = (row.famous_name ? FAMOUS_PRODUCTION_BONUS_PERCENT : 0) + (row.luoyang_holder ? 5 : 0);

  marchStage('production');
  const settled = await phase('production_ms', () => settleCityProduction(
    client,
    { ...row, settled_at: settledAt },
    parsed.levels,
    dbNow,
    parsed.territory,
    parsed.foodUsePerHour,
    {
      techs: parsed.techs,
      guardPercent,
      bonusPercent,
      expansion: parsed.expansion,
      harvestRows: parsed.harvestRows,
    },
  ));

  const itemTruceRaw = row.item_truce_city_id === row.id && row.item_truce_until ? toDate(row.item_truce_until) : null;
  const itemTruceUntil = itemTruceRaw && itemTruceRaw.getTime() > dbNowMs ? itemTruceRaw : null;

  const decreeUntil = row.decree_until ? toDate(row.decree_until) : null;
  const activeDecree = row.luoyang_holder && row.decree_kind && isDecreeKind(row.decree_kind) &&
    decreeUntil && decreeUntil.getTime() > dbNowMs
    ? { kind: row.decree_kind as DecreeKind, until: decreeUntil }
    : null;

  const ambushUntil = row.ambush_until ? toDate(row.ambush_until) : null;
  const ambushLeftSeconds = ambushUntil && ambushUntil.getTime() > dbNowMs
    ? Math.max(1, Math.ceil((ambushUntil.getTime() - dbNowMs) / 1000))
    : null;

  return {
    cityId: row.id,
    x: row.x,
    y: row.y,
    famousName: row.famous_name,
    effectName,
    levels: parsed.levels,
    techs: parsed.techs,
    resources: settled.resources,
    army: parsed.cityArmy,
    deployCount: parsed.deployCount,
    dbNow,
    moveLock: moveAttackLockAt(row.move_lock_until ? toDate(row.move_lock_until) : null, dbNow),
    itemTruceUntil,
    activeDecree,
    ambushLeftSeconds,
  };
}
