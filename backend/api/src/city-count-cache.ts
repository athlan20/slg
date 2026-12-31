// GET_CITIES_STATE 账号自有城池 ID 集合短 TTL 缓存（AISLG-401，v178）：
// - 查全城时直接取 ownedIds.size 作为 1:1 扣费与防死锁判定依据；
// - 显式传 cityIds 时先用缓存快速核对归属，发现未命中项时强制刷新一次避免误杀新建 / 新占城池，
//   确保混入他人城池或不存在 UUID 时仅扣 1 份额度并返回 INVALID_PARAMS。
// 使用短 TTL（2 秒）+ 同账号并发合并（singleflight）并走只读池，防止限流重试打穿数据库。

import type pg from 'pg';

export const CITY_COUNT_CACHE_TTL_MS = 2_000;
const MAX_CACHE_ENTRIES_BEFORE_SWEEP = 1024;

interface CacheEntry {
  ids: ReadonlySet<string>;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<ReadonlySet<string>>>();
const latestSeq = new Map<string, number>();
let querySeq = 0;
let generation = 0;

function pruneExpired(now: number): void {
  for (const [accountId, entry] of cache) {
    if (entry.expiresAt <= now) {
      cache.delete(accountId);
    }
  }
}

/** 读取账号当前自有城池 ID 集合（小写 UUID；默认命中 2s 缓存与 singleflight，forceRefresh 绕过缓存并发起最新查询）。 */
export async function getAccountOwnedCityIds(
  pool: pg.Pool,
  accountId: string,
  options?: { now?: number; forceRefresh?: boolean },
): Promise<ReadonlySet<string>> {
  const now = options?.now ?? Date.now();
  const forceRefresh = options?.forceRefresh === true;
  if (!forceRefresh) {
    const cached = cache.get(accountId);
    if (cached && cached.expiresAt > now) {
      return cached.ids;
    }
    const existing = inflight.get(accountId);
    if (existing) {
      return existing;
    }
  }
  const gen = generation;
  const seq = ++querySeq;
  latestSeq.set(accountId, seq);
  const pending = pool
    .query<{ id: string }>(
      `SELECT id FROM cities WHERE account_id = $1`,
      [accountId],
    )
    .then((res) => {
      const ids = new Set<string>();
      for (const row of res.rows) {
        if (typeof row?.id === 'string') {
          ids.add(row.id.toLowerCase());
        }
      }
      if (gen === generation && latestSeq.get(accountId) === seq) {
        const doneAt = Date.now();
        if (cache.size >= MAX_CACHE_ENTRIES_BEFORE_SWEEP) {
          pruneExpired(doneAt);
        }
        cache.set(accountId, { ids, expiresAt: doneAt + CITY_COUNT_CACHE_TTL_MS });
      }
      return ids;
    })
    .finally(() => {
      if (gen === generation && inflight.get(accountId) === pending) {
        inflight.delete(accountId);
      }
    });
  inflight.set(accountId, pending);
  return pending;
}

/** 读取账号当前城池总数（复用自有城池 ID 集合缓存）。 */
export async function getAccountCityCount(
  pool: pg.Pool,
  accountId: string,
  now: number = Date.now(),
): Promise<number> {
  const ids = await getAccountOwnedCityIds(pool, accountId, { now });
  return ids.size;
}

/** 测试或换季用：清空缓存与在途标记。 */
export function clearCityCountCache(): void {
  generation += 1;
  cache.clear();
  inflight.clear();
  latestSeq.clear();
}

/** 测试用：当前缓存条目数。 */
export function cityCountCacheSize(): number {
  return cache.size;
}
