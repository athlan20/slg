// GET_CITIES_STATE 全城查询的账号城池数短 TTL 缓存（AISLG-401，v178）：
// 查全城时需按账号实际城数 1:1 扣减 GET_STATE 与 total 额度，同时防死锁判定也需要城数。
// 使用短 TTL（2 秒）+ 同账号并发合并（singleflight）并走只读池，避免被限流重试时打穿数据库，
// 同时保证建城 / 占城 / 放弃后很快反映最新城数。

import type pg from 'pg';

export const CITY_COUNT_CACHE_TTL_MS = 2_000;
const MAX_CACHE_ENTRIES_BEFORE_SWEEP = 1024;

interface CacheEntry {
  count: number;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<number>>();
let generation = 0;

function pruneExpired(now: number): void {
  for (const [accountId, entry] of cache) {
    if (entry.expiresAt <= now) {
      cache.delete(accountId);
    }
  }
}

/** 读取账号当前城池总数（未命中或过期时走 readPool，同账号并发合并）。 */
export async function getAccountCityCount(
  pool: pg.Pool,
  accountId: string,
  now: number = Date.now(),
): Promise<number> {
  const cached = cache.get(accountId);
  if (cached && cached.expiresAt > now) {
    return cached.count;
  }
  const existing = inflight.get(accountId);
  if (existing) {
    return existing;
  }
  const gen = generation;
  const pending = pool
    .query<{ count: number | string }>(
      `SELECT COUNT(*)::int AS count FROM cities WHERE account_id = $1`,
      [accountId],
    )
    .then((res) => {
      const raw = Number(res.rows[0]?.count ?? 0);
      const count = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
      if (gen === generation) {
        const doneAt = Date.now();
        if (cache.size >= MAX_CACHE_ENTRIES_BEFORE_SWEEP) {
          pruneExpired(doneAt);
        }
        cache.set(accountId, { count, expiresAt: doneAt + CITY_COUNT_CACHE_TTL_MS });
      }
      return count;
    })
    .finally(() => {
      if (gen === generation && inflight.get(accountId) === pending) {
        inflight.delete(accountId);
      }
    });
  inflight.set(accountId, pending);
  return pending;
}

/** 测试或换季用：清空缓存与在途标记。 */
export function clearCityCountCache(): void {
  generation += 1;
  cache.clear();
  inflight.clear();
}

/** 测试用：当前缓存条目数。 */
export function cityCountCacheSize(): number {
  return cache.size;
}
