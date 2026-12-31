// 同城批量出征（BATCH_MARCH，op 180，v176，AISLG-393）的事务内 O(1) 批量预加载与校验辅助。
// 严格维持全局锁序：cities（由 lockCityForMarch 完成）→ world_tiles(x, y ASC) → account_heroes(id ASC)。
// 所有查询均为单条集合 SQL，不在循环中发单条 SQL。

import type pg from 'pg';
import type { ErrorCode } from '../../common/src/protocol';
import type { TileRow } from '../../common/src/world-db';
import { effectiveLevelSql } from '../../common/src/production';
import { ownedCityKind } from '../../common/src/branch-city';
import { isCaptive, type AccountHeroRow } from '../../common/src/hero-db';
import { getFogEnabled } from '../../common/src/fog-config';
import { ensureFogState, marchVisionSources } from '../../common/src/fog-db';
import { inAnyVision, isCellExplored, type VisionSource } from '../../common/src/fog';
import { isFriendlyRelation, relationsOf } from './fog-view';

export interface CoordKey {
  x: number;
  y: number;
}

export function tileKey(x: number, y: number): string {
  return `${x},${y}`;
}

/** 坐标去重并按 (x, y) 字典序升序排列（死锁消除核心）。 */
export function sortUniqueCoords(coords: readonly CoordKey[]): CoordKey[] {
  const seen = new Set<string>();
  const out: CoordKey[] = [];
  for (const c of coords) {
    const k = tileKey(c.x, c.y);
    if (!seen.has(k)) {
      seen.add(k);
      out.push({ x: c.x, y: c.y });
    }
  }
  out.sort((a, b) => a.x - b.x || a.y - b.y);
  return out;
}

/** 单条 SQL 按 (x, y) 升序批量加锁 world_tiles 行（严格在 cities 行锁之后调用）。 */
export async function lockTilesOrdered(
  client: pg.PoolClient,
  coords: readonly CoordKey[],
): Promise<Map<string, TileRow>> {
  const sorted = sortUniqueCoords(coords);
  const map = new Map<string, TileRow>();
  if (sorted.length === 0) {
    return map;
  }
  const res = await client.query<TileRow>(
    `SELECT wt.*
     FROM world_tiles wt
     JOIN unnest($1::int[], $2::int[]) AS req(x, y)
       ON wt.x = req.x AND wt.y = req.y
     ORDER BY wt.x, wt.y
     FOR UPDATE OF wt`,
    [sorted.map((c) => c.x), sorted.map((c) => c.y)],
  );
  for (const row of res.rows) {
    map.set(tileKey(row.x, row.y), row);
  }
  return map;
}

export interface BatchHeroUsage {
  now: Date;
  busy: boolean;
  guarding: boolean;
}

export interface BatchMarchAux {
  ownedCityIds: Set<string>;
  mainGovernment: number;
  sharedBranchCount: number;
  totalHoldingCount: number;
  cityWildernessCount: number;
  campKeys: Set<string>;
  fixedKeys: Set<string>;
  discardKeys: Set<string>;
  relicKeys: Set<string>;
  heroes: Map<string, AccountHeroRow>;
  heroUsage: Map<string, BatchHeroUsage>;
  fogEnabled: boolean;
  fogBits: Uint8Array | null;
  fogSources: VisionSource[];
  /** 迷雾开启时：目标城池所在账号中属于友盟/同盟的账号集合 */
  friendlyOwners: Set<string>;
  /** 迷雾开启时：有主地块所属账号 id 映射（owner_city_id → account_id） */
  ownerCityAccounts: Map<string, string>;
}

interface AuxJsonRow {
  owned_cities: Array<{ id: string }>;
  camps: Array<{ x: number; y: number }> | null;
  fixed_tiles: Array<{ x: number; y: number }> | null;
  relics: Array<{ x: number; y: number }> | null;
  owner_cities: Array<{ id: string; account_id: string }> | null;
}

interface OccupationAuxJsonRow extends AuxJsonRow {
  owned_cities: Array<{ id: string; level: number; famous_name: string | null; fixed_city_id: number | null }>;
  wilderness_count: number;
  city_wild_count: number;
  discards: Array<{ x: number; y: number }>;
}

const COMMON_AUX_SQL = `
  COALESCE((SELECT json_agg(cm) FROM (
    SELECT yc.x, yc.y
    FROM yt_camps yc
    JOIN unnest($2::int[], $3::int[]) AS req(x, y) ON yc.x = req.x AND yc.y = req.y
    WHERE yc.status = 'active'
  ) cm), '[]'::json) AS camps,
  COALESCE((SELECT json_agg(ft) FROM (
    SELECT fc.x, fc.y
    FROM fixed_cities fc
    JOIN unnest($2::int[], $3::int[]) AS req(x, y) ON fc.x = req.x AND fc.y = req.y
  ) ft), '[]'::json) AS fixed_tiles,
  COALESCE((SELECT json_agg(fr) FROM (
    SELECT r.x, r.y
    FROM fog_relics r
    JOIN unnest($2::int[], $3::int[]) AS req(x, y) ON r.x = req.x AND r.y = req.y
    WHERE $4::boolean AND r.claimed_by IS NULL
  ) fr), '[]'::json) AS relics,
  COALESCE((SELECT json_agg(ownc) FROM (
    SELECT id, account_id FROM cities
    WHERE $4::boolean AND id = ANY($5::uuid[])
  ) ownc), '[]'::json) AS owner_cities`;

const PLUNDER_AUX_SQL = `SELECT
  COALESCE((SELECT json_agg(oc) FROM (
    SELECT id FROM cities WHERE account_id = $1
  ) oc), '[]'::json) AS owned_cities,
  ${COMMON_AUX_SQL}`;

const OCCUPATION_AUX_SQL = `SELECT
  COALESCE((SELECT json_agg(oc ORDER BY oc.created_at, oc.id) FROM (
    SELECT c.id, c.created_at,
           COALESCE(${effectiveLevelSql('g.level', "'government'", 'c.famous_name')}, 0)::int AS level,
           c.famous_name, f.id AS fixed_city_id
    FROM cities c
    LEFT JOIN city_buildings g ON g.city_id = c.id AND g.kind = 'government'
    LEFT JOIN fixed_cities f ON f.x = c.x AND f.y = c.y
    WHERE c.account_id = $1
  ) oc), '[]'::json) AS owned_cities,
  (SELECT count(*)::int FROM world_tiles t
   WHERE t.owner_city_id = ANY(ARRAY(SELECT id FROM cities WHERE account_id = $1))
     AND t.kind = 'wilderness') AS wilderness_count,
  (SELECT count(*)::int FROM world_tiles
   WHERE owner_city_id = $6 AND kind = 'wilderness') AS city_wild_count,
  COALESCE((SELECT json_agg(cd) FROM (
    SELECT d.x, d.y
    FROM city_discards d
    JOIN unnest($2::int[], $3::int[]) AS req(x, y) ON d.x = req.x AND d.y = req.y
    WHERE d.account_id = $1 AND d.until > $7::timestamptz
  ) cd), '[]'::json) AS discards,
  ${COMMON_AUX_SQL}`;

/**
 * 一次性批量拉取整批校验所需的全部辅助数据（O(1) 条 SQL）：
 * - 基础集合查询 1 条，整批含占领时加查城池等级、野地数和放弃冷却；
 * - 若有 heroId：1 条 ORDER BY id FOR UPDATE 锁武将 + 1 条批量核 busy/guarding；
 * - 若迷雾开启：复用 ensureFogState / marchVisionSources / relationsOf。
 */
export async function loadBatchMarchAux(
  client: pg.PoolClient,
  accountId: string,
  fromCityId: string,
  tiles: Map<string, TileRow>,
  heroIds: readonly string[],
  dbNow: Date,
  scoutingLevel: number,
  checkRelics: boolean,
  hasOccupy = true,
): Promise<BatchMarchAux> {
  const fogEnabled = getFogEnabled();
  const coords = [...tiles.values()].map((t) => ({ x: t.x, y: t.y }));
  const xs = coords.map((c) => c.x);
  const ys = coords.map((c) => c.y);
  const ownerCityIds = fogEnabled
    ? [...new Set([...tiles.values()].filter((t) => t.kind === 'city' && t.owner_city_id).map((t) => t.owner_city_id as string))]
    : [];

  const params = [accountId, xs, ys, fogEnabled || checkRelics, ownerCityIds];
  const occupationRow = hasOccupy
    ? (await client.query<OccupationAuxJsonRow>(OCCUPATION_AUX_SQL, [...params, fromCityId, dbNow])).rows[0]
    : null;
  const row = occupationRow ?? (await client.query<AuxJsonRow>(PLUNDER_AUX_SQL, params)).rows[0];
  const ownedCityIds = new Set(row.owned_cities.map((c) => c.id));
  const ownedCities = occupationRow?.owned_cities ?? [];
  let mainGovernment = 0;
  let ordinaryCount = 0;
  let fixedCount = 0;
  ownedCities.forEach((c, idx) => {
    if (idx === 0) mainGovernment = Number(c.level ?? 0);
    const kind = ownedCityKind(idx === 0, c.fixed_city_id, c.famous_name);
    if (kind === 'ordinary') ordinaryCount += 1;
    else if (kind === 'fixed') fixedCount += 1;
  });
  const branchCount = Math.max(0, ownedCities.length - 1);
  const wildernessCount = Math.max(0, Number(occupationRow?.wilderness_count ?? 0));

  const campKeys = new Set((row.camps ?? []).map((c) => tileKey(Number(c.x), Number(c.y))));
  const fixedKeys = new Set((row.fixed_tiles ?? []).map((c) => tileKey(Number(c.x), Number(c.y))));
  const discardKeys = new Set((occupationRow?.discards ?? []).map((c) => tileKey(Number(c.x), Number(c.y))));
  const relicKeys = new Set((row.relics ?? []).map((c) => tileKey(Number(c.x), Number(c.y))));

  const ownerCityAccounts = new Map<string, string>();
  for (const oc of row.owner_cities ?? []) {
    ownerCityAccounts.set(oc.id, oc.account_id);
  }

  // 武将批量加锁（按 id 升序防死锁）+ 锁后批量核 busy / guarding（可见上一笔刚提交的行军）
  const heroes = new Map<string, AccountHeroRow>();
  const heroUsage = new Map<string, BatchHeroUsage>();
  const uniqueHeroIds = [...new Set(heroIds)].sort();
  if (uniqueHeroIds.length > 0) {
    const heroRes = await client.query<AccountHeroRow>(
      `SELECT * FROM account_heroes WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [uniqueHeroIds],
    );
    for (const h of heroRes.rows) {
      heroes.set(h.id.toLowerCase(), h);
    }
    const usageRes = await client.query<{ id: string; now: Date; busy: boolean; guarding: boolean }>(
      `SELECT h.id, now() AS now,
         (EXISTS (SELECT 1 FROM marches m WHERE m.account_id = $1 AND m.hero_id = h.id AND m.status = 'marching')
          OR EXISTS (SELECT 1 FROM alliance_rally_members rm JOIN alliance_rallies r ON r.id = rm.rally_id
                     WHERE rm.account_id = $1 AND rm.hero_id = h.id AND r.status IN ('gathering', 'marching'))) AS busy,
         EXISTS (SELECT 1 FROM cities c WHERE c.account_id = $1 AND c.guard_hero_id = h.id) AS guarding
       FROM unnest($2::uuid[]) AS h(id)`,
      [accountId, uniqueHeroIds],
    );
    for (const u of usageRes.rows) {
      heroUsage.set(u.id.toLowerCase(), {
        now: u.now instanceof Date ? u.now : new Date(u.now),
        busy: u.busy === true,
        guarding: u.guarding === true,
      });
    }
  }

  let fogBits: Uint8Array | null = null;
  let fogSources: VisionSource[] = [];
  const friendlyOwners = new Set<string>();
  if (fogEnabled) {
    const fogState = await ensureFogState(client, accountId, dbNow);
    const marchSources = await marchVisionSources(client, accountId, dbNow, scoutingLevel);
    fogBits = fogState.bits;
    fogSources = [...fogState.sources, ...marchSources];
    const ownerAccountIds = [...new Set(ownerCityAccounts.values())];
    if (ownerAccountIds.length > 0) {
      const rels = await relationsOf(client, accountId, ownerAccountIds);
      for (const [oid, rel] of rels) {
        if (isFriendlyRelation(rel.relation)) {
          friendlyOwners.add(oid);
        }
      }
    }
  }

  return {
    ownedCityIds,
    mainGovernment,
    sharedBranchCount: ordinaryCount + fixedCount,
    totalHoldingCount: branchCount + wildernessCount,
    cityWildernessCount: Math.max(0, Number(occupationRow?.city_wild_count ?? 0)),
    campKeys,
    fixedKeys,
    discardKeys,
    relicKeys,
    heroes,
    heroUsage,
    fogEnabled,
    fogBits,
    fogSources,
    friendlyOwners,
    ownerCityAccounts,
  };
}

/** 内存判定地块可见性（与 fog-march.ts cellVisibility 同口径）。 */
export function batchCellVisibility(
  aux: BatchMarchAux,
  tile: TileRow | null,
  x: number,
  y: number,
): 'visible' | 'explored' | 'unknown' {
  if (!aux.fogEnabled || !aux.fogBits) {
    return 'visible';
  }
  if (inAnyVision(aux.fogSources, x, y)) {
    return 'visible';
  }
  if (tile && tile.kind === 'city' && tile.owner_city_id) {
    const ownerAccountId = aux.ownerCityAccounts.get(tile.owner_city_id);
    if (ownerAccountId && aux.friendlyOwners.has(ownerAccountId)) {
      return 'visible';
    }
  }
  return isCellExplored(aux.fogBits, x, y) ? 'explored' : 'unknown';
}

/** 内存核验随队武将可出征性（与 handlers-hero.ts checkHeroMarchable 同口径）。 */
export function checkHeroFromPreload(
  aux: BatchMarchAux,
  accountId: string,
  heroId: string,
): { ok: true; hero: AccountHeroRow } | { ok: false; code: ErrorCode } {
  const hero = aux.heroes.get(heroId.toLowerCase());
  if (!hero || hero.account_id !== accountId) {
    return { ok: false, code: 'HERO_NOT_FOUND' };
  }
  if (isCaptive(hero)) {
    return { ok: false, code: 'HERO_CAPTURED' };
  }
  if (hero.train_until) {
    return { ok: false, code: 'HERO_TRAINING' };
  }
  const usage = aux.heroUsage.get(heroId.toLowerCase());
  const now = usage?.now.getTime() ?? Date.now();
  if (hero.wounded_until && new Date(hero.wounded_until).getTime() > now) {
    return { ok: false, code: 'HERO_WOUNDED' };
  }
  if (hero.arrears) {
    return { ok: false, code: 'HERO_ARREARS' };
  }
  if (usage?.busy) {
    return { ok: false, code: 'HERO_BUSY' };
  }
  if (usage?.guarding) {
    return { ok: false, code: 'GUARD_ASSIGN_DENIED' };
  }
  return { ok: true, hero };
}
