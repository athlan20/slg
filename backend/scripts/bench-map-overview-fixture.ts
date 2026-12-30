// AISLG-384：小地图 includeNpc 压测夹具（仅用于专用临时库 slg_bench_384）。
// 规模对齐 AISLG-380：10,000 个城池格（1 本方 + 1,500 玩家城 + 8 名城 + 8,491 普通 NPC）、
// 20,000 条 fog_seen 快照（4,000 玩家城 + 8 名城 + 15,992 普通 NPC）、1,000 个主城视野来源（1 主城 + 999 占领野地）。
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { FAMOUS_CITY_NAMES } from '../common/src/famous-city';
import { FOG_BITMAP_BYTES } from '../common/src/fog';
import { HERO_SITES } from '../common/src/relic';

export interface MapOverviewBenchFixture {
  accountId: string;
  cityId: string;
  ownerAccountIds: string[];
  ownerCityIds: string[];
  counts: { cities: number; seen: number; sources: number };
}

const OWNER_COUNT = 30;
const PLAYER_CITY_COUNT = 1_500;
const NPC_COUNT = 8_491;
const SEEN_CITY_COUNT = 4_000;
const SEEN_FAMOUS_COUNT = 8;
const SEEN_NPC_COUNT = 20_000 - SEEN_CITY_COUNT - SEEN_FAMOUS_COUNT;
const VISION_WILDERNESS_COUNT = 999;

function tileCoord(index: number): { x: number; y: number } {
  // 100×100 均匀网格，x/y 都是 20 + 9k，避开视野来源野地与名将处所的坐标。
  return { x: 20 + (index % 100) * 9, y: 20 + Math.floor(index / 100) * 9 };
}

export async function seedMapOverviewFixture(pool: pg.Pool): Promise<MapOverviewBenchFixture> {
  await ensureSchema(pool);
  await pool.query(`TRUNCATE TABLE world_tiles, fog_seen, fog_explored, fog_relics, famous_cities, leaderboard_snapshots,
    alliance_relations, alliance_members, alliances, cities, accounts, settings CASCADE`);

  const accountId = randomUUID();
  const ownerAccountIds = Array.from({ length: OWNER_COUNT }, () => randomUUID());
  const accountRows = [
    { id: accountId, username: `bench-viewer-${Date.now()}` },
    ...ownerAccountIds.map((id, i) => ({ id, username: `bench-owner-${i}-${Date.now()}` })),
  ];
  await pool.query(
    `INSERT INTO accounts (id, username, password_hash)
     SELECT id, username, 'x' FROM jsonb_to_recordset($1::jsonb) AS r(id uuid, username text)`,
    [JSON.stringify(accountRows)],
  );

  const cityId = randomUUID();
  const ownerCityIds = Array.from({ length: PLAYER_CITY_COUNT }, () => randomUUID());
  const cities = [
    { id: cityId, account_id: accountId, name: 'viewer-main', ...tileCoord(0) },
    ...ownerCityIds.map((id, i) => {
      const coord = tileCoord(i + 1);
      return {
        id,
        account_id: ownerAccountIds[i % OWNER_COUNT],
        name: `city-${i}`,
        x: coord.x,
        y: coord.y,
      };
    }),
  ];
  await pool.query(
    `INSERT INTO cities (id, account_id, name, gold, wood, food, stone, iron, x, y)
     SELECT id, account_id, name, 100000, 100000, 100000, 0, 0, x, y
     FROM jsonb_to_recordset($1::jsonb) AS r(id uuid, account_id uuid, name text, x int, y int)`,
    [JSON.stringify(cities)],
  );

  const tiles: Array<{
    x: number;
    y: number;
    kind: string;
    owner_city_id: string | null;
    npc: { famous: { name: string } } | null;
    wild_hero: string | null;
  }> = [];
  let nextIndex = 0;
  const pushGridTile = (kind: string, ownerCityId: string | null = null, npc: { famous: { name: string } } | null = null) => {
    const coord = tileCoord(nextIndex);
    nextIndex += 1;
    tiles.push({ ...coord, kind, owner_city_id: ownerCityId, npc, wild_hero: null });
  };
  pushGridTile('city', cityId);
  for (const ownerCityId of ownerCityIds) pushGridTile('city', ownerCityId);
  FAMOUS_CITY_NAMES.forEach((name) => pushGridTile('npc_city', null, { famous: { name } }));
  for (let i = 0; i < NPC_COUNT; i += 1) pushGridTile('npc_city');

  // 999 块占领野地 + 主城 = 1,000 个视野来源；坐标避开 10,000 城池网格（x ≡ 6 mod 9）。
  for (let i = 0; i < VISION_WILDERNESS_COUNT; i += 1) {
    tiles.push({
      x: 15 + (i % 40) * 24,
      y: 15 + Math.floor(i / 40) * 25,
      kind: 'wilderness',
      owner_city_id: cityId,
      npc: null,
      wild_hero: null,
    });
  }
  // 8 处名将处所（野地；与城池网格和视野来源坐标都错开）。
  HERO_SITES.forEach((site, i) => {
    tiles.push({
      x: 25 + i * 30,
      y: 15,
      kind: 'wilderness',
      owner_city_id: null,
      npc: null,
      wild_hero: site.hero,
    });
  });
  await pool.query(
    `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, npc, wild_hero)
     SELECT x, y, 'plain', kind, 3, owner_city_id, npc, wild_hero
     FROM jsonb_to_recordset($1::jsonb) AS r(x int, y int, kind text, owner_city_id uuid, npc jsonb, wild_hero text)`,
    [JSON.stringify(tiles)],
  );

  await pool.query(
    `INSERT INTO famous_cities (name, x, y)
     SELECT name, x, y FROM jsonb_to_recordset($1::jsonb) AS r(name text, x int, y int)`,
    [JSON.stringify(FAMOUS_CITY_NAMES.map((name, i) => ({ name, ...tileCoord(1 + PLAYER_CITY_COUNT + i) })))],
  );

  // 位图全探索，让全图 10k 城池与 20k 历史快照都进入裁剪计算。
  await pool.query(
    `INSERT INTO fog_explored (account_id, bits, reached_at) VALUES ($1, $2, now())`,
    [accountId, Buffer.alloc(FOG_BITMAP_BYTES, 0xff)],
  );

  const seen: Array<{
    x: number;
    y: number;
    kind: string;
    owner_account_id: string | null;
    owner_username: string | null;
    owner_city_id: string | null;
    owner_city_name: string | null;
  }> = [];
  let seenIndex = 0;
  const seenCoord = () => {
    const x = 3 + (seenIndex % 250) * 4;
    const y = 3 + Math.floor(seenIndex / 250) * 12;
    seenIndex += 1;
    return { x, y };
  };
  for (let i = 0; i < SEEN_CITY_COUNT; i += 1) {
    const owner = i % OWNER_COUNT;
    seen.push({
      ...seenCoord(),
      kind: 'city',
      owner_account_id: ownerAccountIds[owner],
      owner_username: `bench-owner-${owner}`,
      owner_city_id: ownerCityIds[i % ownerCityIds.length],
      owner_city_name: `city-${i}`,
    });
  }
  FAMOUS_CITY_NAMES.forEach((_, i) => {
    const coord = tileCoord(1 + PLAYER_CITY_COUNT + i);
    seen.push({
      ...coord,
      kind: 'npc_city',
      owner_account_id: null,
      owner_username: null,
      owner_city_id: null,
      owner_city_name: null,
    });
  });
  for (let i = 0; i < SEEN_NPC_COUNT; i += 1) {
    seen.push({
      ...seenCoord(),
      kind: 'npc_city',
      owner_account_id: null,
      owner_username: null,
      owner_city_id: null,
      owner_city_name: null,
    });
  }
  await pool.query(
    `INSERT INTO fog_seen (account_id, x, y, kind, level, owner_account_id, owner_username, owner_city_id, owner_city_name, wild_famous, seen_at)
     SELECT $1, x, y, kind, 3, owner_account_id, owner_username, owner_city_id, owner_city_name, false, now()
     FROM jsonb_to_recordset($2::jsonb) AS r(x int, y int, kind text, owner_account_id uuid, owner_username text, owner_city_id uuid, owner_city_name text)`,
    [accountId, JSON.stringify(seen)],
  );

  const checks = await pool.query<{ cities: number; seen: number; sources: number }>(
    `SELECT
       (SELECT count(*)::int FROM world_tiles WHERE kind <> 'wilderness') AS cities,
       (SELECT count(*)::int FROM fog_seen WHERE account_id = $1) AS seen,
       ((SELECT count(*)::int FROM cities WHERE account_id = $1)
        + (SELECT count(*)::int FROM world_tiles wt JOIN cities c ON c.id = wt.owner_city_id
           WHERE c.account_id = $1 AND wt.kind = 'wilderness')) AS sources`,
    [accountId],
  );
  const counts = checks.rows[0];
  if (counts.cities !== 10_000 || counts.seen !== 20_000 || counts.sources !== 1_000) {
    throw new Error(`bench fixture scale mismatch: ${JSON.stringify(counts)}`);
  }
  return { accountId, cityId, ownerAccountIds, ownerCityIds, counts };
}
