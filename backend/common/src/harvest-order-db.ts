// 丰收令的数据库读取与状态组装（AISLG-364）。
// 规则与区间计算见 harvest-order.ts；写入 / 使用事务在 api/src/handlers-item-harvest.ts。

import type pg from 'pg';
import { arenaNextDayAt } from './arena';
import { getTimeScale } from './time-scale';
import {
  HARVEST_ORDER_DAILY_LIMIT,
  HARVEST_ORDER_ITEM_ID,
  harvestGameDayRange,
  type HarvestEffectRow,
} from './harvest-order';
import type { HarvestOrderActiveView, HarvestOrderStateView } from './protocol-items';

type Queryable = pg.Pool | pg.PoolClient;

interface HarvestEffectDbRow {
  target_type: 'city' | 'tile';
  city_id: string;
  x: number | null;
  y: number | null;
  starts_at: Date;
  ends_at: Date;
}

function toEffectRow(row: HarvestEffectDbRow): HarvestEffectRow {
  return {
    target_type: row.target_type,
    city_id: row.city_id,
    x: row.x === null ? null : Number(row.x),
    y: row.y === null ? null : Number(row.y),
    starts_at: row.starts_at,
    ends_at: row.ends_at,
  };
}

/** 今日（游戏日）已成功使用的丰收令张数：按 ITEM_USED 事件统计，与其它道具独立计数 */
export async function loadHarvestOrderDailyUsed(q: Queryable, accountId: string, now: Date): Promise<number> {
  const range = harvestGameDayRange(now);
  const res = await q.query(
    `SELECT count(*)::int AS n FROM events
     WHERE account_id = $1 AND type = 'item_used'
       AND detail->>'itemId' = $2
       AND created_at >= $3::timestamptz AND created_at < $4::timestamptz`,
    [accountId, HARVEST_ORDER_ITEM_ID, range.startAt.toISOString(), range.endAt.toISOString()],
  );
  return Math.max(0, Number((res.rows[0] as { n: number } | undefined)?.n ?? 0));
}

export interface HarvestDailySummary {
  dailyUsed: number;
  dailyLimit: number;
  dailyRemaining: number;
  resetAt: string;
}

export function harvestDailySummary(used: number, now: Date): HarvestDailySummary {
  const clamped = Math.max(0, Math.floor(used));
  const scale = getTimeScale();
  const resetAt = arenaNextDayAt(now, scale);
  return {
    dailyUsed: clamped,
    dailyLimit: HARVEST_ORDER_DAILY_LIMIT,
    dailyRemaining: Math.max(0, HARVEST_ORDER_DAILY_LIMIT - clamped),
    resetAt: resetAt.toISOString(),
  };
}

/** 结算用：某城在 [from, to] 内重叠的丰收令记录（只取当前城主的记录，易主后旧主人的不生效） */
export async function loadHarvestRowsForSettlement(
  q: Queryable,
  cityId: string,
  from: Date,
  to: Date,
): Promise<HarvestEffectRow[]> {
  if (to.getTime() <= from.getTime()) {
    return [];
  }
  const res = await q.query(
    `SELECT h.target_type, h.city_id, h.x, h.y, h.starts_at, h.ends_at
     FROM harvest_orders h
     JOIN cities c ON c.id = h.city_id AND c.account_id = h.account_id
     WHERE h.city_id = $1 AND h.starts_at < $3 AND h.ends_at > $2
     ORDER BY h.starts_at, h.ends_at`,
    [cityId, from, to],
  );
  return (res.rows as HarvestEffectDbRow[]).map(toEffectRow);
}

/** 展示用：该城当前生效的丰收令记录（单城 + 名下野地；已过期 / 已失去目标的忽略） */
export async function loadActiveHarvestRowsForCity(
  q: Queryable,
  cityId: string,
  accountId: string,
  now: Date,
): Promise<HarvestEffectRow[]> {
  const res = await q.query(
    `SELECT h.target_type, h.city_id, h.x, h.y, h.starts_at, h.ends_at
     FROM harvest_orders h
     LEFT JOIN world_tiles wt
       ON h.target_type = 'tile' AND wt.x = h.x AND wt.y = h.y
      AND wt.kind = 'wilderness' AND wt.owner_city_id = h.city_id
     WHERE h.city_id = $1 AND h.account_id = $2
       AND h.starts_at <= $3 AND h.ends_at > $3
       AND (h.target_type = 'city' OR wt.x IS NOT NULL)
     ORDER BY h.ends_at, h.created_at`,
    [cityId, accountId, now],
  );
  return (res.rows as HarvestEffectDbRow[]).map(toEffectRow);
}

/** 单城只读快照用：一次查询取齐 [min(settledAt, now), now] 的丰收令记录（含结算区间重叠与当前生效） */
export async function loadHarvestRowsForCityState(
  q: Queryable,
  cityId: string,
  accountId: string,
  settledAt: Date,
  now: Date,
): Promise<HarvestEffectRow[]> {
  const from = settledAt.getTime() < now.getTime() ? settledAt : now;
  const res = await q.query(
    `SELECT h.target_type, h.city_id, h.x, h.y, h.starts_at, h.ends_at
     FROM harvest_orders h
     WHERE h.city_id = $1 AND h.account_id = $2
       AND h.starts_at <= $4 AND h.ends_at > $3
     ORDER BY h.starts_at, h.ends_at, h.created_at`,
    [cityId, accountId, from, now],
  );
  return (res.rows as HarvestEffectDbRow[]).map(toEffectRow);
}

/** 批量展示 / 批量结算用：按城市 id 取从各城最早结算时刻起有交集的记录（含 now 时刻刚生效的记录） */
export async function loadHarvestRowsForCities(
  q: Queryable,
  cityIds: readonly string[],
  minSettledAt: Date,
  now: Date,
): Promise<Map<string, HarvestEffectRow[]>> {
  const out = new Map<string, HarvestEffectRow[]>();
  if (cityIds.length === 0) {
    return out;
  }
  const from = minSettledAt.getTime() < now.getTime() ? minSettledAt : now;
  const res = await q.query(
    `SELECT h.target_type, h.city_id, h.x, h.y, h.starts_at, h.ends_at
     FROM harvest_orders h
     JOIN cities c ON c.id = h.city_id AND c.account_id = h.account_id
     WHERE h.city_id = ANY($1::uuid[]) AND h.starts_at <= $3 AND h.ends_at > $2
     ORDER BY h.starts_at, h.ends_at`,
    [cityIds, from, now],
  );
  for (const raw of res.rows as HarvestEffectDbRow[]) {
    const row = toEffectRow(raw);
    const bucket = out.get(row.city_id);
    if (bucket) {
      bucket.push(row);
    } else {
      out.set(row.city_id, [row]);
    }
  }
  return out;
}

interface ActiveRow extends HarvestEffectDbRow {
  city_name: string;
}

interface CityTargetRow {
  id: string;
  name: string;
  is_main: boolean;
}

interface TileTargetRow {
  x: number;
  y: number;
  terrain: string;
  level: number;
  city_id: string;
  city_name: string;
}

export interface HarvestOrderRawExtras {
  used: number;
  activeRows: ActiveRow[];
  tiles: TileTargetRow[];
}

/** 并发拉取丰收令状态中不依赖城池列表的 3 条查询（GET_STATE 共享） */
export async function loadHarvestOrderExtras(
  q: Queryable,
  accountId: string,
  now: Date,
  parallel = false,
): Promise<HarvestOrderRawExtras> {
  const runUsed = () => loadHarvestOrderDailyUsed(q, accountId, now);
  const runActive = () => q.query(
    `SELECT h.target_type, h.city_id, h.x, h.y, h.starts_at, h.ends_at, c.name AS city_name
     FROM harvest_orders h
     JOIN cities c ON c.id = h.city_id AND c.account_id = h.account_id
     LEFT JOIN world_tiles wt
       ON h.target_type = 'tile' AND wt.x = h.x AND wt.y = h.y
      AND wt.kind = 'wilderness' AND wt.owner_city_id = h.city_id
     WHERE h.account_id = $1 AND h.starts_at <= $2 AND h.ends_at > $2
       AND (h.target_type = 'city' OR wt.x IS NOT NULL)
     ORDER BY h.ends_at, h.created_at`,
    [accountId, now],
  );
  const runTiles = () => q.query(
    `WITH my_cities AS MATERIALIZED (
       SELECT id, name, created_at FROM cities WHERE account_id = $1
     ),
     my_tiles AS MATERIALIZED (
       SELECT wt.x, wt.y, wt.terrain, wt.level, wt.owner_city_id
       FROM world_tiles wt
       WHERE wt.owner_city_id = ANY(ARRAY(SELECT id FROM my_cities))
         AND wt.kind = 'wilderness'
     )
     SELECT t.x, t.y, t.terrain, t.level, c.id AS city_id, c.name AS city_name
     FROM my_tiles t
     JOIN my_cities c ON c.id = t.owner_city_id
     ORDER BY c.created_at, c.id, t.y, t.x`,
    [accountId],
  );
  if (parallel) {
    const [used, activeRes, tilesRes] = await Promise.all([runUsed(), runActive(), runTiles()]);
    return { used, activeRows: activeRes.rows as ActiveRow[], tiles: tilesRes.rows as TileTargetRow[] };
  }
  const used = await runUsed();
  const activeRes = await runActive();
  const tilesRes = await runTiles();
  return { used, activeRows: activeRes.rows as ActiveRow[], tiles: tilesRes.rows as TileTargetRow[] };
}

/** 由已查出的城池列表与丰收令原始记录组装状态视图（纯函数） */
export function buildHarvestOrderState(
  extras: HarvestOrderRawExtras,
  cityTargets: readonly CityTargetRow[],
  now: Date,
): HarvestOrderStateView {
  const active: HarvestOrderActiveView[] = extras.activeRows.map((row) => ({
    targetType: row.target_type,
    cityId: row.city_id,
    cityName: row.city_name,
    ...(row.target_type === 'tile' ? { x: Number(row.x), y: Number(row.y) } : {}),
    until: row.ends_at.toISOString(),
  }));
  const cityUntil = new Map<string, Date>();
  const tileUntil = new Map<string, Date>();
  for (const row of extras.activeRows) {
    if (row.target_type === 'city') {
      cityUntil.set(row.city_id, row.ends_at);
    } else if (row.x !== null && row.y !== null) {
      tileUntil.set(`${Number(row.x)},${Number(row.y)}`, row.ends_at);
    }
  }
  const cities = cityTargets.map((row) => ({
    cityId: row.id,
    cityName: row.name,
    isMain: row.is_main === true,
    until: cityUntil.get(row.id)?.toISOString() ?? null,
  }));
  const tiles = extras.tiles.map((row) => ({
    x: Number(row.x),
    y: Number(row.y),
    terrain: row.terrain,
    level: Number(row.level),
    cityId: row.city_id,
    cityName: row.city_name,
    until: tileUntil.get(`${Number(row.x)},${Number(row.y)}`)?.toISOString() ?? null,
  }));
  return {
    ...harvestDailySummary(extras.used, now),
    active,
    targets: { cities, tiles },
  };
}

/** GET_ITEMS / GET_STATE / PUSH_ACCOUNT_STATE 的丰收令状态 */
export async function loadHarvestOrderState(
  q: Queryable,
  accountId: string,
  now: Date = new Date(),
): Promise<HarvestOrderStateView> {
  const extras = await loadHarvestOrderExtras(q, accountId, now, false);
  const citiesRes = await q.query(
    `SELECT c.id, c.name,
            c.id = (SELECT c2.id FROM cities c2 WHERE c2.account_id = $1 ORDER BY c2.created_at, c2.id LIMIT 1) AS is_main
     FROM cities c WHERE c.account_id = $1 ORDER BY c.created_at, c.id`,
    [accountId],
  );
  return buildHarvestOrderState(extras, citiesRes.rows as CityTargetRow[], now);
}
