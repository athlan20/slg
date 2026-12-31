// 城池迁移的数据库读取（AISLG-220，v91）：前置条件事实（军队在外 / 盟友驻军 / 战乱 / 名城）、
// 近邻判定、可用空野地探测、迁后出征限制的拦截判定（MARCH 与 SCOUT 共用）。
// 只读，不加锁；写入与加锁在 api/src/handlers-move-city.ts 的事务里完成。

import type pg from 'pg';
import { cityInBattle } from './city-battle';
import { MOVE_CITY_MIN_GAP, moveCityDenials, moveTooClose, type MoveCityDenialCode, type MoveCityFacts } from './move-city';
import { loadItemCount } from './items-db';
import type { ItemId } from './items';
import type { MoveCityView } from './protocol-move-city';
import type { TileRow } from './world-db';
import { isFactionLairTarget } from './faction-db';
import { loadCampAt } from './yellow-turban-db';
import { getFogEnabled } from './fog-config';
import { hasUnclaimedRelicAt } from './fog-relic-db';

type Queryable = pg.Pool | pg.PoolClient;

/** 迁城判定所需的单城事实（含是否主城、坐标、来源等级与出征限制截止时刻） */
export interface MoveCityFactsRow extends MoveCityFacts {
  isMain: boolean;
  x: number | null;
  y: number | null;
  originLevel: number | null;
  /** 指定坐标迁城后的出征限制截止时刻（仍在生效时才有值） */
  moveLockUntil: Date | null;
  /** 数据库当前时刻（与出征限制同口径） */
  dbNow: Date;
}

/** 读取单城的迁城事实；城不属于该账号返回 null */
export async function loadMoveCityFacts(q: Queryable, accountId: string, cityId: string): Promise<MoveCityFactsRow | null> {
  const res = await q.query(
    `SELECT c.famous_name, c.x, c.y, c.origin_level, c.move_lock_until, now() AS db_now,
            (SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1) = c.id AS is_main,
            EXISTS (SELECT 1 FROM fixed_cities f WHERE f.x = c.x AND f.y = c.y) AS fixed,
            ((SELECT count(*) FROM marches WHERE from_city_id = c.id AND status = 'marching')
             + (SELECT count(*) FROM city_assist WHERE from_city_id = c.id)
             + (SELECT count(*) FROM alliance_rally_members rm JOIN alliance_rallies rr ON rr.id = rm.rally_id WHERE rm.from_city_id = c.id AND rr.status IN ('gathering', 'marching')))::int AS army_outside,
            (SELECT count(*) FROM city_assist WHERE city_id = c.id AND account_id <> $1)::int AS ally_force
     FROM cities c WHERE c.id = $2 AND c.account_id = $1`,
    [accountId, cityId],
  );
  if (!res.rowCount) {
    return null;
  }
  const row = res.rows[0] as {
    famous_name: string | null; x: number | null; y: number | null; origin_level: number | null; fixed: boolean;
    move_lock_until: Date | null; db_now: Date; is_main: boolean; army_outside: number; ally_force: number;
  };
  const dbNow = row.db_now;
  return {
    fixed: row.fixed,
    famous: row.famous_name !== null,
    armyOutside: row.army_outside,
    allyForce: row.ally_force,
    inBattle: await cityInBattle(q, cityId),
    isMain: row.is_main,
    x: row.x,
    y: row.y,
    originLevel: row.origin_level,
    moveLockUntil: row.move_lock_until && row.move_lock_until.getTime() > dbNow.getTime() ? row.move_lock_until : null,
    dbNow,
  };
}

interface MoveCityBatchRow {
  id: string;
  famous_name: string | null;
  move_lock_until: Date | null;
  db_now: Date;
  fixed: boolean;
  army_outside: number;
  ally_force: number;
  in_battle: boolean;
}

/**
 * GET_STATE 的 moveCity 视图：逐城的不可迁原因、出限截止时刻，以及两种令的持有数（口径见协议文档）。
 * AISLG-326：一次查询取齐账号全部城池的事实（含敌情），再用 moveCityDenials 复用规则，
 * 往返数恒为 1；写操作仍走 loadMoveCityFacts + cityInBattle 的事务内复核。
 */
export async function loadMoveCityView(q: Queryable, accountId: string, items: Record<ItemId, number>): Promise<MoveCityView> {
  const res = await q.query(
    `WITH acct AS MATERIALIZED (
       SELECT id, famous_name, x, y, move_lock_until, created_at
       FROM cities WHERE account_id = $1
     ),
     marching_out AS (
       SELECT m.from_city_id AS city_id, count(*)::int AS n
       FROM marches m
       WHERE m.from_city_id = ANY(ARRAY(SELECT id FROM acct)) AND m.status = 'marching'
       GROUP BY m.from_city_id
     ),
     assists_out AS (
       SELECT a.from_city_id AS city_id, count(*)::int AS n
       FROM city_assist a
       WHERE a.from_city_id = ANY(ARRAY(SELECT id FROM acct))
       GROUP BY a.from_city_id
     ),
     allies AS (
       SELECT a.city_id, count(*)::int AS n
       FROM city_assist a
       WHERE a.city_id = ANY(ARRAY(SELECT id FROM acct)) AND a.account_id <> $1
       GROUP BY a.city_id
     ),
     acct_tiles AS MATERIALIZED (
       SELECT wt.owner_city_id AS city_id, wt.x, wt.y
       FROM world_tiles wt
       WHERE wt.owner_city_id = ANY(ARRAY(SELECT id FROM acct))
     ),
     battle_marches AS (
       SELECT DISTINCT t.city_id
       FROM acct_tiles t
       JOIN LATERAL (
         SELECT 1 FROM marches m
         WHERE m.status = 'marching' AND m.x = t.x AND m.y = t.y
         LIMIT 1
       ) hit ON true
     ),
     battle_npc AS (
       SELECT DISTINCT na.target_city_id AS city_id
       FROM npc_attacks na
       WHERE na.target_city_id = ANY(ARRAY(SELECT id FROM acct)) AND na.resolved_at IS NULL
     )
     SELECT c.id, c.famous_name, c.move_lock_until, now() AS db_now,
            EXISTS (SELECT 1 FROM fixed_cities f WHERE f.x = c.x AND f.y = c.y) AS fixed,
            (COALESCE(mo.n, 0) + COALESCE(ao.n, 0)
             + (SELECT count(*) FROM alliance_rally_members rm JOIN alliance_rallies rr ON rr.id = rm.rally_id WHERE rm.from_city_id = c.id AND rr.status IN ('gathering', 'marching')))::int AS army_outside,
            COALESCE(al.n, 0)::int AS ally_force,
            (bm.city_id IS NOT NULL OR bn.city_id IS NOT NULL) AS in_battle
     FROM acct c
     LEFT JOIN marching_out mo ON mo.city_id = c.id
     LEFT JOIN assists_out ao ON ao.city_id = c.id
     LEFT JOIN allies al ON al.city_id = c.id
     LEFT JOIN battle_marches bm ON bm.city_id = c.id
     LEFT JOIN battle_npc bn ON bn.city_id = c.id
     ORDER BY c.created_at`,
    [accountId],
  );
  const cities: MoveCityView['cities'] = [];
  for (const row of res.rows as MoveCityBatchRow[]) {
    const facts = {
      fixed: row.fixed,
      famous: row.famous_name !== null,
      armyOutside: row.army_outside,
      allyForce: row.ally_force,
      inBattle: row.in_battle,
    };
    const reasons: MoveCityDenialCode[] = moveCityDenials(facts).map((d) => d.code);
    const view: MoveCityView['cities'][number] = { cityId: row.id, reasons };
    if (row.move_lock_until && row.move_lock_until.getTime() > row.db_now.getTime()) {
      view.moveLockUntil = row.move_lock_until.toISOString();
    }
    cities.push(view);
  }
  return {
    cities,
    items: {
      random: { itemId: 'city_order', count: items.city_order ?? 0 },
      pointing: { itemId: 'city_order_adv', count: items.city_order_adv ?? 0 },
    },
  };
}

/** 目标地块的最小信息（迁城前置检查与拦截判定共用） */
export async function loadTileBrief(
  q: Queryable,
  x: number,
  y: number,
): Promise<{ kind: string; owner_city_id: string | null; npc: unknown } | null> {
  const res = await q.query(`SELECT kind, owner_city_id, npc FROM world_tiles WHERE x = $1 AND y = $2`, [x, y]);
  return (res.rowCount ? res.rows[0] : null) as { kind: string; owner_city_id: string | null; npc: unknown } | null;
}

/** 指定坐标 (x, y) 与他人城池格（kind = city，且城属于其他账号）的距离是否过近（< MOVE_CITY_MIN_GAP） */
export async function tooCloseToOtherCities(q: Queryable, accountId: string, x: number, y: number): Promise<boolean> {
  const res = await q.query(
    `SELECT greatest(abs(wt.x - $2), abs(wt.y - $3))::int AS d
     FROM world_tiles wt JOIN cities c ON c.id = wt.owner_city_id
     WHERE wt.kind = 'city' AND c.account_id <> $1
       AND abs(wt.x - $2) < $4 AND abs(wt.y - $3) < $4`,
    [accountId, x, y, MOVE_CITY_MIN_GAP],
  );
  return moveTooClose((res.rows as Array<{ d: number }>).map((row) => row.d));
}

/** 世界里是否还有一块可迁入的空野地（random 预览的占满判定；真正选址在 claimCityTile） */
export async function hasFreeWilderness(q: Queryable): Promise<boolean> {
  const res = await q.query(
    `SELECT 1 FROM world_tiles WHERE kind = 'wilderness' AND owner_city_id IS NULL AND npc IS NULL LIMIT 1`,
  );
  return (res.rowCount ?? 0) > 0;
}

/** 单种道具数量（迁城预检用；最终消耗在事务末尾由 consumeItem 完成） */
export async function countMoveItem(q: Queryable, accountId: string, itemId: ItemId): Promise<number> {
  return loadItemCount(q, accountId, itemId);
}

/** 未持有出发城行时（战场入场）单独读取迁城锁。 */
export async function loadMoveAttackLock(
  q: Queryable,
  cityId: string,
  dbNow: Date,
): Promise<{ retryAfterSeconds: number; moveLockUntil: string } | null> {
  const res = await q.query(`SELECT move_lock_until FROM cities WHERE id = $1`, [cityId]);
  const until = (res.rows[0] as { move_lock_until: Date | null } | undefined)?.move_lock_until ?? null;
  return moveAttackLockAt(until, dbNow);
}

/** 与出征、侦察复用同一到期判定。 */
export function moveAttackLockAt(until: Date | null, dbNow: Date) {
  if (!until || until.getTime() <= dbNow.getTime()) {
    return null;
  }
  return {
    retryAfterSeconds: Math.max(1, Math.ceil((until.getTime() - dbNow.getTime()) / 1000)),
    moveLockUntil: until.toISOString(),
  };
}

export async function isMoveLockOwnTile(q: Queryable, accountId: string, tile: TileRow): Promise<boolean> {
  if (!tile.owner_city_id) {
    return false;
  }
  const own = await q.query(`SELECT 1 FROM cities WHERE id = $1 AND account_id = $2`, [tile.owner_city_id, accountId]);
  return own.rowCount === 1;
}

/** 调用方已锁目标格。老巢仍须单独校验任务及灭亡状态。 */
export async function isMoveLockPveTarget(
  q: Queryable,
  tile: TileRow,
  ownWilderness = false,
): Promise<boolean> {
  const lair = isFactionLairTarget(tile);
  if (tile.wild_hero || (tile.owner_city_id && (!ownWilderness || lair)) ||
      (lair && tile.kind !== 'wilderness')) {
    return false;
  }
  if (tile.kind === 'npc_city') {
    return !!tile.npc && !tile.npc.famous && !tile.npc.faction;
  }
  if (tile.kind !== 'wilderness' || tile.npc || await loadCampAt(q, tile.x, tile.y)) {
    return false;
  }
  return !getFogEnabled() || !(await hasUnclaimedRelicAt(q, tile.x, tile.y));
}
