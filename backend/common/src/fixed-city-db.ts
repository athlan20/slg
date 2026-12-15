// 固定城的归属读取与地块恢复（AISLG-316）。
// 落位 / 登记由 fixed-cities-db.ts 负责；本文件负责 API / Worker 需要的「当前归属、按坐标识别、
// 生命周期恢复 NPC 城」。归属按坐标 JOIN world_tiles + cities + accounts，不另存 owner：
// 有主 = world_tiles.kind='city' 且 owner_city_id 指向的城正在该坐标；无主 = kind='npc_city'。
// fixed_cities 由 db.ts 的 ensureSchema 建表、fixed-cities-db.ts 写入，因此这里直接查询。

import type pg from 'pg';
import { fixedCityLevel, fixedCityMarker, type FixedCityDef } from './fixed-cities';
import { fixedCityView, type FixedCityRow, type FixedCityView } from './fixed-city';
import { npcSnapshot } from './world';

type Queryable = pg.Pool | pg.PoolClient;

/** 本季全部固定城与当前归属（GET_STATE data.fixedCities） */
export async function loadFixedCities(q: Queryable, accountId: string): Promise<FixedCityView[]> {
  const res = await q.query(
    `SELECT f.id, f.name, f.tier, f.x, f.y, c.account_id AS owner_id, a.username AS owner_name
     FROM fixed_cities f
     LEFT JOIN world_tiles wt ON wt.x = f.x AND wt.y = f.y AND wt.kind = 'city'
     LEFT JOIN cities c ON c.id = wt.owner_city_id
     LEFT JOIN accounts a ON a.id = c.account_id
     ORDER BY f.id`,
  );
  return (res.rows as Array<FixedCityDef & { owner_id: string | null; owner_name: string | null }>).map((row) =>
    fixedCityView(row, accountId),
  );
}

/** 指定坐标的固定城配置；不是固定城返回 null */
export async function loadFixedCityAt(q: Queryable, x: number, y: number): Promise<FixedCityRow | null> {
  const res = await q.query(`SELECT id, name, tier, x, y FROM fixed_cities WHERE x = $1 AND y = $2`, [x, y]);
  return (res.rows[0] as FixedCityRow | undefined) ?? null;
}

/** 指定城池行所在的固定城配置；普通城 / 已知坐标不是固定城返回 null */
export async function loadFixedCityByCityId(q: Queryable, cityId: string): Promise<FixedCityRow | null> {
  const res = await q.query(
    `SELECT f.id, f.name, f.tier, f.x, f.y
     FROM fixed_cities f
     JOIN cities c ON c.x = f.x AND c.y = f.y
     WHERE c.id = $1`,
    [cityId],
  );
  return (res.rows[0] as FixedCityRow | undefined) ?? null;
}

/** 账号名下位于固定城坐标的城（重置账号时用来把地块恢复成 NPC 城，而不是变空野地） */
export async function loadOwnedFixedCities(
  q: Queryable,
  accountId: string,
  excludeCityId: string | null = null,
): Promise<FixedCityRow[]> {
  const res = await q.query(
    `SELECT f.id, f.name, f.tier, f.x, f.y
     FROM fixed_cities f
     JOIN cities c ON c.x = f.x AND c.y = f.y
     WHERE c.account_id = $1 AND c.id IS DISTINCT FROM $2::uuid
     ORDER BY f.id`,
    [accountId, excludeCityId],
  );
  return res.rows as FixedCityRow[];
}

/**
 * 把固定城地块原地恢复成 NPC 城（放弃 / 账号重置 / NPC 收回共用）：
 * 只改写 world_tiles（kind / level / owner / npc），fixed_cities 行保留 id、名字与坐标。
 * NPC 等级与 fixed 标记按静态配置（fixed-cities.ts）重建，确保下一季 / 重启仍被识别为固定城。
 * 返回 false 表示该坐标不是本季固定城（普通分城仍按原逻辑回归 / 变野地）。
 */
export async function restoreFixedCityNpc(q: Queryable, x: number, y: number): Promise<boolean> {
  const fixed = await loadFixedCityAt(q, x, y);
  if (!fixed) {
    return false;
  }
  const level = fixedCityLevel(fixed.tier);
  const npc = { ...npcSnapshot(level), fixed: fixedCityMarker(fixed) };
  await q.query(
    `UPDATE world_tiles SET kind = 'npc_city', level = $3, owner_city_id = NULL, npc = $4::jsonb
     WHERE x = $1 AND y = $2`,
    [x, y, level, JSON.stringify(npc)],
  );
  return true;
}