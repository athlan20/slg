// 固定城池的落位与登记（AISLG-316）：把 common/src/fixed-cities.ts 的 50 座静态配置
// 变成「本季的固定城」，写进 fixed_cities 登记表，并保证地图上对应地块是 NPC 驻守的固定城。
//
// 调用点（都必须先于玩家出生与其他实体落位）：
// - 换季重置（worker/src/season-reset.ts）：新图生成后、名城 / 势力 / 野外名将 / 遗迹之前；
// - 世界引导（common/src/world-db.ts 的 ensureWorld）：新图生成（generateWorldTiles 已预留 50 格）后、
//   存量城池落位（claimCityTile）之前。让本次上线在**现有地图**上补刷固定城。
//
// 规则：
// - 幂等：fixed_cities 里已有该编号就什么都不动（重启不重复刷、不重置归属，被玩家占下的城也不回退）。
// - 本季补刷不挪任何已有资产：坐标上是玩家主城 / 分城、被占的野地、名城、势力老巢、
//   在野名将或遗迹时跳过这一座（本季少一座，不覆盖、不另找坐标）。
// - 无主野地与「没有任何归属的普通 NPC 城」可以就地转成固定城（地形强制平原；NPC 城沿用分级档位重建快照）。
// - 换季时 fixed_cities 随 RESET_TABLES 清空，新图由 generateWorldTiles 预留全部 50 格，因此换季后 50 座必然齐全。
// - 归属不写在这张表里：谁占着这座城看地块（world_tiles.owner_city_id → cities.account_id）。

import type pg from 'pg';
import {
  FIXED_CITIES,
  fixedCityLevel,
  fixedCityMarker,
  type FixedCityDef,
} from './fixed-cities';
import { npcSnapshot, type NpcCitySnapshot } from './world';

type Queryable = pg.Pool | pg.PoolClient;

/** 本季没能落位的固定城（原因只用于日志与验收核对；不改变归属、不挪任何东西） */
export type FixedCitySkipReason =
  | 'no-tile'
  | 'player-city'
  | 'occupied-tile'
  | 'famous-city'
  | 'faction-city'
  | 'faction-lair'
  | 'wild-hero'
  | 'relic'
  | 'conflict';

export interface FixedCityPlacementResult {
  /** 无主野地就地转成固定城 */
  placed: number;
  /** 现有普通 NPC 城就地改成固定城 */
  adopted: number;
  /** 地块已经是这座固定城、只补登记行（世界生成后 / 事务恢复） */
  healed: number;
  /** 之前已登记，本次未动任何东西（重启幂等） */
  kept: number;
  /** 本季跳过的固定城 */
  skipped: Array<{ id: number; name: string; reason: FixedCitySkipReason }>;
}

interface TileProbe {
  kind: string;
  terrain: string;
  level: number;
  owner_city_id: string | null;
  npc: NpcCitySnapshot | null;
  faction_lair: string | null;
  wild_hero: string | null;
  relic: boolean;
}

/** 读一格地块（含遗迹判定），只用于决定落位方式 */
async function probeTile(client: Queryable, def: FixedCityDef): Promise<TileProbe | null> {
  const res = await client.query(
    `SELECT kind, terrain, level, owner_city_id, npc, faction_lair, wild_hero,
            EXISTS (SELECT 1 FROM fog_relics fr WHERE fr.x = wt.x AND fr.y = wt.y) AS relic
     FROM world_tiles wt WHERE x = $1 AND y = $2`,
    [def.x, def.y],
  );
  return res.rowCount ? (res.rows[0] as TileProbe) : null;
}

/** 地块上已有的东西 → 跳过原因（顺序即优先级） */
function skipReasonOf(tile: TileProbe): FixedCitySkipReason {
  if (tile.owner_city_id) {
    return tile.kind === 'city' ? 'player-city' : 'occupied-tile';
  }
  if (tile.faction_lair) {
    return 'faction-lair';
  }
  if (tile.relic) {
    return 'relic';
  }
  if (tile.wild_hero) {
    return 'wild-hero';
  }
  if (tile.kind === 'npc_city') {
    if (tile.npc?.famous) {
      return 'famous-city';
    }
    if (tile.npc?.faction) {
      return 'faction-city';
    }
  }
  return 'occupied-tile';
}

/** 固定城地块的 NPC 快照（按分级档位满编 + 固定城标记） */
function fixedSnapshot(def: FixedCityDef): NpcCitySnapshot {
  const level = fixedCityLevel(def.tier);
  return { ...npcSnapshot(level), fixed: fixedCityMarker(def) };
}

/** 插入登记行（编号或坐标已被占用时不动，返回 false） */
async function insertRow(client: Queryable, def: FixedCityDef): Promise<boolean> {
  const res = await client.query(
    `INSERT INTO fixed_cities (id, name, tier, x, y) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING`,
    [def.id, def.name, def.tier, def.x, def.y],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * 无主野地 → 固定 NPC 城（地形强制平原、按分级档位满编）。整条语句原子完成：
 * 地块仍满足「无主野地」才转换，转换成功才写登记行；任何并发写入抢先时两处都不生效。
 */
async function convertWilderness(client: Queryable, def: FixedCityDef): Promise<boolean> {
  const level = fixedCityLevel(def.tier);
  const res = await client.query(
    `WITH converted AS (
       UPDATE world_tiles
       SET terrain = 'plain', kind = 'npc_city', level = $3, npc = $4::jsonb
       WHERE x = $1 AND y = $2 AND kind = 'wilderness' AND owner_city_id IS NULL AND npc IS NULL
         AND faction_lair IS NULL AND wild_hero IS NULL
         AND NOT EXISTS (SELECT 1 FROM fog_relics fr WHERE fr.x = $1 AND fr.y = $2)
         AND NOT EXISTS (SELECT 1 FROM fixed_cities f WHERE f.id = $5)
       RETURNING 1
     )
     INSERT INTO fixed_cities (id, name, tier, x, y)
     SELECT $5, $6, $7, $1, $2 FROM converted
     ON CONFLICT DO NOTHING`,
    [def.x, def.y, level, JSON.stringify(fixedSnapshot(def)), def.id, def.name, def.tier],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * 势力 NPC 城只添加标识，保留守军、库存与势力。现有普通 NPC 城 → 固定城（原地、坐标不变）：只对「无主、非名城、非势力城、非势力吞下的玩家城」
 * 重置为分级档位的满编快照并打 fixed 标记，因此不会拿走任何玩家资产。
 */
async function adoptNpcCity(client: Queryable, def: FixedCityDef): Promise<boolean> {
  const level = fixedCityLevel(def.tier);
  const res = await client.query(
    `WITH converted AS (
       UPDATE world_tiles
       SET level = CASE WHEN npc->>'faction' IS NULL THEN $3 ELSE level END,
           npc = CASE WHEN npc->>'faction' IS NULL THEN $4::jsonb
                      ELSE jsonb_set(npc, '{fixed}', $4::jsonb->'fixed') END
       WHERE x = $1 AND y = $2 AND kind = 'npc_city' AND npc IS NOT NULL AND owner_city_id IS NULL
         AND npc->'fixed' IS NULL AND npc->'famous' IS NULL
         AND npc->>'fromPlayer' IS NULL
         AND NOT EXISTS (SELECT 1 FROM fixed_cities f WHERE f.id = $5)
       RETURNING 1
     )
     INSERT INTO fixed_cities (id, name, tier, x, y)
     SELECT $5, $6, $7, $1, $2 FROM converted
     ON CONFLICT DO NOTHING`,
    [def.x, def.y, level, JSON.stringify(fixedSnapshot(def)), def.id, def.name, def.tier],
  );
  return (res.rowCount ?? 0) > 0;
}

/** 地块已是这座固定城（世界生成时预留 / 上次已写地块但登记缺失）：只补登记行 */
async function healMarker(client: Queryable, def: FixedCityDef): Promise<boolean> {
  const res = await client.query(
    `INSERT INTO fixed_cities (id, name, tier, x, y)
     SELECT $1, $2, $3, $4, $5
     WHERE EXISTS (
       SELECT 1 FROM world_tiles wt
       WHERE wt.x = $4 AND wt.y = $5 AND wt.kind = 'npc_city' AND wt.npc->'fixed'->>'id' = $6
     )
     ON CONFLICT DO NOTHING`,
    [def.id, def.name, def.tier, def.x, def.y, String(def.id)],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * 已登记的固定城：只补地块快照上的 fixed 标记（生命周期把固定城恢复成 NPC 城时可能重建过快照），
 * 不动守军 / 库存 / 归属 / 登记行。地块已是玩家城 / 野地时什么都不做。
 */
async function stampMarkerIfMissing(client: Queryable, def: FixedCityDef): Promise<void> {
  await client.query(
    `UPDATE world_tiles
     SET npc = jsonb_set(npc, '{fixed}', $3::jsonb)
     WHERE x = $1 AND y = $2 AND kind = 'npc_city' AND npc IS NOT NULL AND npc->'fixed' IS NULL
       AND npc->'famous' IS NULL AND npc->>'faction' IS NULL`,
    [def.x, def.y, JSON.stringify(fixedCityMarker(def))],
  );
}

/**
 * 保证本季的固定城落位并登记（幂等，调用方持有世界锁 / 换季事务锁）。
 * 新生成的地图 50 座全部就位（generateWorldTiles 在生成时预留），这里主要是写登记行；
 * 本次上线补刷存量地图时，与既有实体冲突的城池跳过本季并返回原因，供日志与验收核对。
 */
export async function ensureFixedCities(client: Queryable): Promise<FixedCityPlacementResult> {
  const result: FixedCityPlacementResult = { placed: 0, adopted: 0, healed: 0, kept: 0, skipped: [] };
  const existing = await client.query(`SELECT id, x, y FROM fixed_cities`);
  const registered = new Set((existing.rows as Array<{ id: number }>).map((row) => Number(row.id)));
  const skips = await client.query('SELECT id, reason FROM fixed_city_skips');
  const previous = new Map<number, FixedCitySkipReason>(skips.rows.map(row => [row.id, row.reason]));
  for (const def of FIXED_CITIES) {
    const reason = previous.get(def.id);
    if (reason) {
      result.skipped.push({ id: def.id, name: def.name, reason });
      continue;
    }
    if (registered.has(def.id)) {
      await stampMarkerIfMissing(client, def);
      result.kept += 1;
      continue;
    }
    const tile = await probeTile(client, def);
    if (!tile) {
      result.skipped.push({ id: def.id, name: def.name, reason: 'no-tile' });
      continue;
    }
    if (tile.npc?.fixed?.id === def.id) {
      result.healed += await healMarker(client, def) ? 1 : 0;
      continue;
    }
    const convertibleNpc = tile.kind === 'npc_city' && tile.npc !== null && !tile.npc.fixed &&
      !tile.npc.famous && !tile.npc.fromPlayer && tile.owner_city_id === null;
    const convertibleWild = tile.kind === 'wilderness' && tile.owner_city_id === null && tile.npc === null &&
      !tile.faction_lair && !tile.wild_hero && !tile.relic;
    if (!convertibleNpc && !convertibleWild) {
      result.skipped.push({ id: def.id, name: def.name, reason: skipReasonOf(tile) });
      continue;
    }
    const done = convertibleNpc ? await adoptNpcCity(client, def) : await convertWilderness(client, def);
    if (done) {
      if (convertibleNpc) {
        result.adopted += 1;
      } else {
        result.placed += 1;
      }
      continue;
    }
    // 条件语句没生效：并发写入抢先（READ COMMITTED）或坐标已被别的登记行占用
    result.skipped.push({ id: def.id, name: def.name, reason: 'conflict' });
  }
  const fresh = result.skipped.filter(row => !previous.has(row.id));
  if (fresh.length) {
    await client.query(
      'INSERT INTO fixed_city_skips (id, reason) SELECT * FROM unnest($1::int[], $2::text[]) ON CONFLICT DO NOTHING',
      [fresh.map(row => row.id), fresh.map(row => row.reason)],
    );
  }
  return result;
}
