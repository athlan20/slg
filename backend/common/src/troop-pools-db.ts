// 城池部队池（伤兵 / 俘虏 / 逃兵，AISLG-212；AISLG-379 治理碎片与读侧聚合）的表结构与读写。
// 所有世界地图战斗的结算出口共用 recordPoolTroops 入账（wounded / captive），断粮兵变共用
// deserter 入账；治疗 / 招降 / 劝回与放弃 / 释放按「最早一批优先」的 FIFO 从池子里扣（先扣快过期的）。
// 入账按 1 小时时间桶向上取整对齐 expires_at 并合并累加 JSONB 各兵种数量（同城同池 72h 至多约 73 行），
// 在调用方持有的城池行锁（FOR UPDATE）内查桶 UPDATE / INSERT，无需新增唯一索引即可兼容历史重复行。
// 读取侧在 PostgreSQL 内按 (city_id, pool) 聚合，返回至多 城数 × 3 行（单城 ≤3 行）。
// 过期（expires_at <= now()）由 Worker 周期清理；读取时也过滤过期行，两边都兜住。

import type pg from 'pg';
import { TROOP_KINDS, type ArmyCounts, type TroopKind, type TroopPoolKind, type TroopPoolView } from './protocol';
import { scaledMs } from './time-scale';
import { CAPTIVE_TTL_HOURS, DESERTER_TTL_HOURS, WOUNDED_TTL_HOURS } from './battle-casualties';

export type { TroopPoolKind, TroopPoolView };

export const TROOP_POOL_KINDS: readonly TroopPoolKind[] = ['wounded', 'captive', 'deserter'];

/** 入账合桶粒度（小时）：expires_at 按 UTC 整点向上取整，绝不提前过期，单批正向取整 ≤1 个桶长 */
export const TROOP_POOL_BUCKET_HOURS = 1;

export function isTroopPoolKind(value: unknown): value is TroopPoolKind {
  return typeof value === 'string' && (TROOP_POOL_KINDS as readonly string[]).includes(value);
}

/** 各池子的过期时长（小时基准，入账时按当时全局时间缩放换算成 wall-clock 写死） */
export function poolTtlHours(pool: TroopPoolKind): number {
  if (pool === 'wounded') {
    return WOUNDED_TTL_HOURS;
  }
  return pool === 'captive' ? CAPTIVE_TTL_HOURS : DESERTER_TTL_HOURS;
}

export function emptyPoolView(): TroopPoolView {
  const troops = {} as ArmyCounts;
  for (const kind of TROOP_KINDS) {
    troops[kind] = 0;
  }
  return { troops, earliestExpireAt: null };
}

/** 过滤出「兵种 → 正整数」的非空记录（入账用）；空编队返回 null（不写行） */
export function normalizePoolTroops(value: unknown): Partial<Record<TroopKind, number>> | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const out: Partial<Record<TroopKind, number>> = {};
  for (const kind of TROOP_KINDS) {
    const raw = (value as Record<string, unknown>)[kind];
    const count = typeof raw === 'number' && Number.isInteger(raw) ? raw : Math.floor(Number(raw));
    if (Number.isFinite(count) && count > 0) {
      out[kind] = count;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * 战斗 / 兵变入账（AISLG-379 按 1 小时 UTC 整点桶向上取整合并）：
 * 过期时刻 = ceil_hour(数据库 now() + 时长 ÷ 时间缩放)，绝不提前过期且正向取整 < 1 小时。
 * 同城、同池、同桶 expires_at 合并累加 JSONB 各兵种数量（清掉 ≤0 键）；空编队不写行。
 * 调用方持有城池行锁（cities FOR UPDATE），单条 CTE 先查桶 UPDATE，未命中再 INSERT；
 * 无需强依赖唯一索引，100% 兼容存量历史重复行。
 */
export async function recordPoolTroops(
  client: pg.PoolClient,
  cityId: string,
  pool: TroopPoolKind,
  troops: Partial<Record<TroopKind, number>>,
): Promise<void> {
  const filtered = normalizePoolTroops(troops);
  if (!filtered) {
    return;
  }
  const ttlMs = scaledMs(poolTtlHours(pool) * 3_600_000);
  await client.query(
    `WITH bucket AS (
       SELECT CASE
         WHEN date_trunc('hour', raw AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' = raw THEN raw
         ELSE (date_trunc('hour', raw AT TIME ZONE 'UTC') + interval '1 hour') AT TIME ZONE 'UTC'
       END AS expires_at
       FROM (SELECT now() + make_interval(secs => $4::double precision / 1000) AS raw) r
     ),
     target AS (
       SELECT p.id, p.troops
       FROM city_troop_pools p
       JOIN bucket b ON p.expires_at = b.expires_at
       WHERE p.city_id = $1 AND p.pool = $2
       ORDER BY p.created_at, p.id
       LIMIT 1
     ),
     merged AS (
       SELECT
         t.id,
         COALESCE(
           (SELECT jsonb_object_agg(k, v)
            FROM (
              SELECT key AS k, sum(val)::bigint AS v
              FROM (
                SELECT key, floor(value::numeric)::bigint AS val FROM jsonb_each_text(t.troops)
                UNION ALL
                SELECT key, floor(value::numeric)::bigint AS val FROM jsonb_each_text($3::jsonb)
              ) u
              GROUP BY key
              HAVING sum(val) > 0
            ) agg),
           '{}'::jsonb
         ) AS troops
       FROM target t
     ),
     upd AS (
       UPDATE city_troop_pools p
       SET troops = m.troops
       FROM merged m
       WHERE p.id = m.id
       RETURNING p.id
     )
     INSERT INTO city_troop_pools (city_id, pool, troops, expires_at)
     SELECT $1, $2, $3::jsonb, b.expires_at
     FROM bucket b
     WHERE NOT EXISTS (SELECT 1 FROM upd)`,
    [cityId, pool, JSON.stringify(filtered), ttlMs],
  );
}

interface AggPoolRow {
  city_id?: string;
  pool: TroopPoolKind;
  troops: Record<string, string | number> | null;
  earliest_expire_at: Date | null;
}

/** 三个池子的空记录（三池全空的城也有完整结构） */
export function emptyPoolRecord(): Record<TroopPoolKind, TroopPoolView> {
  return {
    wounded: emptyPoolView(),
    captive: emptyPoolView(),
    deserter: emptyPoolView(),
  };
}

/** 把 DB 聚合后的 (pool, troops, earliest_expire_at) 行写入目标记录 */
function applyAggRow(out: Record<TroopPoolKind, TroopPoolView>, row: AggPoolRow): void {
  const view = out[row.pool];
  if (!view) {
    return;
  }
  const troops = row.troops;
  if (troops) {
    for (const kind of TROOP_KINDS) {
      const raw = troops[kind];
      if (raw !== undefined) {
        view.troops[kind] += Math.max(0, Math.floor(Number(raw)));
      }
    }
  }
  if (row.earliest_expire_at !== null && view.earliestExpireAt === null) {
    view.earliestExpireAt = row.earliest_expire_at.toISOString();
  }
}

/**
 * 读取一城三个池子的聚合视图（AISLG-379：在 PostgreSQL 内按 pool 聚合，至多返回 3 行）。
 * 显式限定 pool = ANY($2) 以便命中 idx_city_troop_pools_city (city_id, pool, expires_at)。
 */
export async function loadCityTroopPools(
  q: pg.Pool | pg.PoolClient,
  cityId: string,
): Promise<Record<TroopPoolKind, TroopPoolView>> {
  const res = await q.query(
    `SELECT agg.pool,
            min(agg.earliest_expire_at) AS earliest_expire_at,
            COALESCE(
              jsonb_object_agg(agg.troop, agg.total) FILTER (WHERE agg.troop IS NOT NULL AND agg.total > 0),
              '{}'::jsonb
            ) AS troops
     FROM (
       SELECT p.pool,
              kv.key AS troop,
              sum(floor(kv.value::numeric))::bigint AS total,
              min(p.expires_at) AS earliest_expire_at
       FROM city_troop_pools p
       LEFT JOIN LATERAL jsonb_each_text(p.troops) kv ON true
       WHERE p.city_id = $1 AND p.pool = ANY($2::text[]) AND p.expires_at > now()
       GROUP BY p.pool, kv.key
     ) agg
     GROUP BY agg.pool`,
    [cityId, TROOP_POOL_KINDS],
  );
  const out = emptyPoolRecord();
  for (const row of res.rows as AggPoolRow[]) {
    applyAggRow(out, row);
  }
  return out;
}

/**
 * 批量读取多座城的三个池子（AISLG-379：在 PostgreSQL 内按 (city_id, pool) 聚合，
 * 返回至多 城数 × 3 行；显式限定 pool = ANY($2) 命中 idx_city_troop_pools_city）。
 * 返回的 Map 只包含「有活跃池子行的城」。
 */
export async function loadCitiesTroopPools(
  q: pg.Pool | pg.PoolClient,
  cityIds: readonly string[],
): Promise<Map<string, Record<TroopPoolKind, TroopPoolView>>> {
  const out = new Map<string, Record<TroopPoolKind, TroopPoolView>>();
  if (cityIds.length === 0) {
    return out;
  }
  const res = await q.query(
    `SELECT agg.city_id,
            agg.pool,
            min(agg.earliest_expire_at) AS earliest_expire_at,
            COALESCE(
              jsonb_object_agg(agg.troop, agg.total) FILTER (WHERE agg.troop IS NOT NULL AND agg.total > 0),
              '{}'::jsonb
            ) AS troops
     FROM (
       SELECT p.city_id,
              p.pool,
              kv.key AS troop,
              sum(floor(kv.value::numeric))::bigint AS total,
              min(p.expires_at) AS earliest_expire_at
       FROM city_troop_pools p
       LEFT JOIN LATERAL jsonb_each_text(p.troops) kv ON true
       WHERE p.city_id = ANY($1::uuid[]) AND p.pool = ANY($2::text[]) AND p.expires_at > now()
       GROUP BY p.city_id, p.pool, kv.key
     ) agg
     GROUP BY agg.city_id, agg.pool`,
    [cityIds, TROOP_POOL_KINDS],
  );
  for (const row of res.rows as AggPoolRow[]) {
    const cityId = row.city_id as string;
    let record = out.get(cityId);
    if (!record) {
      record = emptyPoolRecord();
      out.set(cityId, record);
    }
    applyAggRow(record, row);
  }
  return out;
}

/**
 * 账号全部城的三个池子（v88，AISLG-218；AISLG-379 改为数据库内按 (city_id, pool) 聚合）。
 * 返回至多 城数 × 3 行（61 城 ≤183 行），不再把明细行拖回 Node.js 排序归并。
 * 返回的 Map 只包含「有活跃池子行的城」——调用方给没有行的城用 emptyPoolRecord() 补空结构。
 */
export async function loadAccountTroopPools(
  q: pg.Pool | pg.PoolClient,
  accountId: string,
): Promise<Map<string, Record<TroopPoolKind, TroopPoolView>>> {
  const res = await q.query(
    `SELECT agg.city_id,
            agg.pool,
            min(agg.earliest_expire_at) AS earliest_expire_at,
            COALESCE(
              jsonb_object_agg(agg.troop, agg.total) FILTER (WHERE agg.troop IS NOT NULL AND agg.total > 0),
              '{}'::jsonb
            ) AS troops
     FROM (
       SELECT p.city_id,
              p.pool,
              kv.key AS troop,
              sum(floor(kv.value::numeric))::bigint AS total,
              min(p.expires_at) AS earliest_expire_at
       FROM city_troop_pools p
       LEFT JOIN LATERAL jsonb_each_text(p.troops) kv ON true
       WHERE p.city_id IN (SELECT id FROM cities WHERE account_id = $1)
         AND p.pool = ANY($2::text[])
         AND p.expires_at > now()
       GROUP BY p.city_id, p.pool, kv.key
     ) agg
     GROUP BY agg.city_id, agg.pool`,
    [accountId, TROOP_POOL_KINDS],
  );
  const out = new Map<string, Record<TroopPoolKind, TroopPoolView>>();
  for (const row of res.rows as AggPoolRow[]) {
    const cityId = row.city_id as string;
    let record = out.get(cityId);
    if (!record) {
      record = emptyPoolRecord();
      out.set(cityId, record);
    }
    applyAggRow(record, row);
  }
  return out;
}

/** 某兵种在池子里的现有量（handler 校验「数量超过现有」用） */
export function poolCountOf(view: TroopPoolView, kind: TroopKind): number {
  return Math.max(0, Math.floor(view.troops[kind] ?? 0));
}

/**
 * FIFO 扣减：按最早一批优先（先扣快过期的），逐行 UPDATE / DELETE。
 * 调用方已校验数量充足（handler 在同一城池行锁内先读后扣）；扣到负数不会发生。
 */
export async function consumePoolTroops(
  client: pg.PoolClient,
  cityId: string,
  pool: TroopPoolKind,
  troops: Partial<Record<TroopKind, number>>,
): Promise<void> {
  for (const kind of TROOP_KINDS) {
    let remaining = Math.floor(troops[kind] ?? 0);
    if (remaining <= 0) {
      continue;
    }
    const res = await client.query(
      `SELECT id, troops FROM city_troop_pools
       WHERE city_id = $1 AND pool = $2 AND expires_at > now()
       ORDER BY expires_at, created_at, id`,
      [cityId, pool],
    );
    for (const row of res.rows as Array<{ id: string; troops: Partial<Record<TroopKind, number>> }>) {
      if (remaining <= 0) {
        break;
      }
      const have = Math.max(0, Math.floor(row.troops?.[kind] ?? 0));
      if (have <= 0) {
        continue;
      }
      const take = Math.min(have, remaining);
      remaining -= take;
      const left = have - take;
      if (left <= 0) {
        const next = { ...row.troops, [kind]: 0 };
        const stillHas = TROOP_KINDS.some((k) => Math.max(0, Math.floor(next[k] ?? 0)) > 0);
        if (!stillHas) {
          await client.query(`DELETE FROM city_troop_pools WHERE id = $1`, [row.id]);
        } else {
          await client.query(`UPDATE city_troop_pools SET troops = $2::jsonb WHERE id = $1`, [row.id, JSON.stringify(next)]);
        }
      } else {
        await client.query(
          `UPDATE city_troop_pools SET troops = jsonb_set(troops, ARRAY[$2::text], to_jsonb($3::int)) WHERE id = $1`,
          [row.id, kind, left],
        );
      }
    }
  }
}

/** 城池易主（被占 / 放弃 / 合并 / 换主）时清空三池：伤兵、俘虏、逃兵一起消失 */
export async function clearCityTroopPools(client: pg.PoolClient, cityId: string): Promise<void> {
  await client.query(`DELETE FROM city_troop_pools WHERE city_id = $1`, [cityId]);
}

/** Worker 周期清理：删除已过期的批次（读取侧也过滤，两边都兜住） */
export async function cleanupExpiredTroopPools(pool: pg.Pool): Promise<number> {
  const res = await pool.query(`DELETE FROM city_troop_pools WHERE expires_at <= now()`);
  return res.rowCount ?? 0;
}
