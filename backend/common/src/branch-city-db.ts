// 分城与野地上限所需的账号现状（v24，AISLG-58；AISLG-370 扩展 60 共用分城上限与 500 合计上限）：
// 主城官府等级、各类城池数量与全账号所属野地总数。
// API（出征发起初核）、集结、转让与 Worker（到达复核）共用同一查询与顾问锁，口径不得各自实现。

import type pg from 'pg';
import { effectiveLevelSql } from './production';
import { BRANCH_AND_WILD_LIMIT, discardCooldownDays, ownedCityKind, type OwnedCityKind } from './branch-city';
import { territoryLimit } from './plunder';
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
  /** 除主城外的城池总数（ordinary + fixed + legacy） */
  branchCount: number;
  /** 普通分城数 */
  ordinaryCount: number;
  /** 固定城数 */
  fixedCount: number;
  /** 普通分城 + 固定城 共用计数（受 60 上限约束） */
  sharedBranchCount: number;
  /** 存量旧名城数 */
  famousCount: number;
  /** 账号下全部城（含主城）所属野地总数 */
  wildernessCount: number;
  /** 除主城外的城池 + 全部城所属野地合计（受 500 上限约束） */
  totalHoldingCount: number;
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

export interface BranchCityDetailRow extends BranchCityRow {
  durability: number | null;
  durability_settled_at: Date | null;
  truce_until: Date | null;
}

/** 一次查询同时取齐分城判定、换主城城防检查与丰收令目标城列表（GET_STATE 共享） */
export async function loadBranchCitiesDetail(q: pg.Pool | pg.PoolClient, accountId: string): Promise<BranchCityDetailRow[]> {
  const res = await q.query<Omit<BranchCityDetailRow, 'kind'>>(
    `SELECT c.id, c.name, COALESCE(${effectiveLevelSql('g.level', "'government'", 'c.famous_name')}, 0)::int AS level,
            c.x, c.y, c.famous_name, f.id AS fixed_city_id,
            c.durability, c.durability_settled_at, c.truce_until
     FROM cities c LEFT JOIN city_buildings g ON g.city_id = c.id AND g.kind = 'government'
     LEFT JOIN fixed_cities f ON f.x = c.x AND f.y = c.y
     WHERE c.account_id = $1 ORDER BY c.created_at, c.id`,
    [accountId],
  );
  return res.rows.map((row, index) => ({ ...row, kind: ownedCityKind(index === 0, row.fixed_city_id, row.famous_name) }));
}

export function branchStandingOf(cities: readonly BranchCityRow[], wildernessCount = 0): BranchStanding {
  const branchCount = Math.max(0, cities.length - 1);
  const ordinaryCount = cities.filter((city) => city.kind === 'ordinary').length;
  const fixedCount = cities.filter((city) => city.kind === 'fixed').length;
  const safeWild = Math.max(0, Math.floor(wildernessCount));
  return {
    mainGovernment: cities[0]?.level ?? 0,
    branchCount,
    ordinaryCount,
    fixedCount,
    sharedBranchCount: ordinaryCount + fixedCount,
    famousCount: cities.filter((city) => city.kind === 'legacy').length,
    wildernessCount: safeWild,
    totalHoldingCount: branchCount + safeWild,
  };
}

/** 账号下全部城（含主城）所属野地总数（走 idx_world_tiles_owner 局部索引）。 */
export async function loadWildernessCount(q: pg.Pool | pg.PoolClient, accountId: string): Promise<number> {
  const res = await q.query<{ n: number }>(
    `SELECT count(*)::int AS n
     FROM world_tiles t
     WHERE t.owner_city_id = ANY(ARRAY(SELECT id FROM cities WHERE account_id = $1))
       AND t.kind = 'wilderness'`,
    [accountId],
  );
  return Number(res.rows[0]?.n ?? 0);
}

export async function loadBranchStanding(q: pg.Pool | pg.PoolClient, accountId: string): Promise<BranchStanding> {
  const cities = await loadBranchCities(q, accountId);
  const wildernessCount = await loadWildernessCount(q, accountId);
  return branchStandingOf(cities, wildernessCount);
}

/** 账号级资产上限顾问锁（AISLG-370）：在 cities / world_tiles / accounts 行锁之后取得，
 *  串行化同一账号的 60 分城 / 500 合计上限复核（NPC 占城、PvP 夺城、占野地、集结、固定城转让接收）。 */
export async function lockAccountHoldingCap(client: pg.PoolClient, accountId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`holding_cap:${accountId}`]);
}

/** 占城到达复核：默认先取账号级 holding_cap 顾问锁，再读取最新城池与野地总数。 */
export async function loadBranchStandingForOccupy(client: pg.PoolClient, accountId: string, lock = true): Promise<BranchStanding> {
  if (lock) {
    await lockAccountHoldingCap(client, accountId);
  }
  return loadBranchStanding(client, accountId);
}

export interface WildernessOccupyCapResult {
  denial: 'TERRITORY_TOTAL_LIMIT' | 'TERRITORY_LIMIT' | null;
  owned: number;
  limit: number;
  totalHoldingCount: number;
  totalLimit: number;
}

/** 野地占领名额复核（AISLG-370）：先核账号合计 500，再核单城官府野地上限；
 *  Worker 到达结算传 lock=true 在顾问锁内读实时计数。 */
export async function checkWildernessOccupyCap(
  client: pg.PoolClient,
  accountId: string,
  fromCityId: string,
  fromGovernment: number,
  lock = false,
): Promise<WildernessOccupyCapResult> {
  if (lock) {
    await lockAccountHoldingCap(client, accountId);
  }
  const standing = await loadBranchStanding(client, accountId);
  const limit = territoryLimit(fromGovernment);
  const ownedRes = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM world_tiles WHERE owner_city_id = $1 AND kind = 'wilderness'`,
    [fromCityId],
  );
  const owned = Number(ownedRes.rows[0]?.n ?? 0);
  const denial =
    standing.totalHoldingCount >= BRANCH_AND_WILD_LIMIT
      ? 'TERRITORY_TOTAL_LIMIT'
      : owned >= limit
        ? 'TERRITORY_LIMIT'
        : null;
  return {
    denial,
    owned,
    limit,
    totalHoldingCount: standing.totalHoldingCount,
    totalLimit: BRANCH_AND_WILD_LIMIT,
  };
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
