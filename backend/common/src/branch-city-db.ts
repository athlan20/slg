// 分城资格所需的账号现状（v24，AISLG-58）：主城官府等级与现有分城数。
// API（出征发起初核）与 Worker（到达复核）共用同一查询，口径不得各自实现。

import type pg from 'pg';
import { effectiveLevelSql } from './production';
import { discardCooldownDays, ownedCityKind, type OwnedCityKind } from './branch-city';
import { scaledMs } from './time-scale';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface BranchCityRow {
  id: string;
  name: string;
  level: number;
  x: number | null;
  y: number | null;
  famous_name: string | null;
  fixed_city_id: number | null;
  kind: OwnedCityKind;
}

export interface BranchStanding {
  mainGovernment: number;
  branchCount: number;
  ordinaryCount: number;
  famousCount: number;
}

/** 与 GET_STATE 共用一份分类，按本季登记清单坐标确定固定城。 */
export async function loadBranchCities(q: pg.Pool | pg.PoolClient, accountId: string): Promise<BranchCityRow[]> {
  const res = await q.query<Omit<BranchCityRow, 'kind'>>(
    `SELECT c.id, c.name, COALESCE(${effectiveLevelSql('g.level', "'government'", 'c.famous_name')}, 0)::int AS level,
            c.x, c.y, c.famous_name, f.id AS fixed_city_id
     FROM cities c LEFT JOIN city_buildings g ON g.city_id = c.id AND g.kind = 'government'
     LEFT JOIN fixed_cities f ON f.x = c.x AND f.y = c.y
     WHERE c.account_id = $1 ORDER BY c.created_at, c.id`,
    [accountId],
  );
  return res.rows.map((row, index) => ({ ...row, kind: ownedCityKind(index === 0, row.fixed_city_id, row.famous_name) }));
}

export function branchStandingOf(cities: readonly BranchCityRow[]): BranchStanding {
  return {
    mainGovernment: cities[0]?.level ?? 0,
    branchCount: Math.max(0, cities.length - 1),
    ordinaryCount: cities.filter((city) => city.kind === 'ordinary').length,
    famousCount: cities.filter((city) => city.kind === 'legacy').length,
  };
}

export async function loadBranchStanding(q: pg.Pool | pg.PoolClient, accountId: string): Promise<BranchStanding> {
  return branchStandingOf(await loadBranchCities(q, accountId));
}

/** 普通城胜利到达：锁住攻方账号的普通分城名额直至事务提交，再读取实际持有数。
 *  NPC 与 PvP 两条路径都在连胜行锁之后取得此锁；API 出征初核无需持锁。 */
export async function loadBranchStandingForOccupy(client: pg.PoolClient, accountId: string, ordinary: boolean): Promise<BranchStanding> {
  if (ordinary) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`ordinary_branch:${accountId}`]);
  }
  return loadBranchStanding(client, accountId);
}

/**
 * 本账号在该地块的放弃冷却是否未结束（v57，AISLG-153）：放弃分城后原账号不能再占回该 NPC 城，
 * 冷却截止时刻记在 city_discards；时间取数据库 now()，与其它到期判定同口径。
 */
export async function loadDiscardCooldownActive(
  q: pg.Pool | pg.PoolClient,
  accountId: string,
  x: number,
  y: number,
): Promise<boolean> {
  const res = await q.query(
    `SELECT 1 FROM city_discards WHERE x = $1 AND y = $2 AND account_id = $3 AND until > now()`,
    [x, y, accountId],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * 放弃分城同口径的占回冷却截止时刻（v57 放弃分城 / v91 迁城回归 NPC 城共用）：
 * 冷却 = 官府等级 天（按时间缩放），时刻取数据库 now() 为基准。
 */
export async function discardCooldownUntil(q: pg.Pool | pg.PoolClient, governmentLevel: number): Promise<Date> {
  const res = await q.query(`SELECT now() AS db_now`);
  const now = (res.rows[0] as { db_now: Date }).db_now;
  return new Date(new Date(now).getTime() + scaledMs(discardCooldownDays(governmentLevel) * DAY_MS));
}
