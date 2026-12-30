// 战争迷雾读路径进程内短缓存（AISLG-387）：
// 1) famous_cities 静态坐标 → 名称映射（TTL 60 秒 + singleflight + 换季失效）；
// 2) 同账号固定视野来源 ownVisionSources（TTL 3 秒 + singleflight + 容量上限 + 换季失效）。
// 写路径与 Worker（ensureFogState / holdLock / fog-march）仍直查数据库，不走本缓存。
import type pg from 'pg';
import type { VisionSource } from '../../common/src/fog';
import { ownVisionSources } from '../../common/src/fog-db';

export const FAMOUS_CITIES_CACHE_TTL_MS = 60_000;
export const OWN_VISION_CACHE_TTL_MS = 3_000;
export const OWN_VISION_CACHE_MAX_ENTRIES = 2_000;

let famousGen = 0;
let cachedFamous: { value: Map<string, string>; expiresAt: number } | null = null;
let inflightFamous: { gen: number; promise: Promise<Map<string, string>> } | null = null;

let visionGen = 0;
const ownVisionCache = new Map<string, { sources: VisionSource[]; expiresAt: number }>();
const ownVisionInflight = new Map<string, { gen: number; promise: Promise<VisionSource[]> }>();

/** 清空名城静态坐标缓存（换季或单测隔离用；generation 防止旧回源覆盖新缓存） */
export function resetFamousCitiesCache(): void {
  famousGen += 1;
  cachedFamous = null;
  inflightFamous = null;
}

/** 清空账号固定视野来源缓存（换季或单测隔离用；generation 防止旧回源覆盖新缓存） */
export function resetOwnVisionCache(): void {
  visionGen += 1;
  ownVisionCache.clear();
  ownVisionInflight.clear();
}

/** 同时清空迷雾读路径的全部进程内缓存（season_started 时调用） */
export function resetFogVisionCache(): void {
  resetFamousCitiesCache();
  resetOwnVisionCache();
}

/** 读取名城静态登记（坐标 → 名称），带 60 秒 TTL 与 singleflight 并发回源合并 */
export async function loadRegisteredFamous(
  q: pg.PoolClient | pg.Pool,
  nowMs = Date.now(),
): Promise<Map<string, string>> {
  if (cachedFamous && nowMs < cachedFamous.expiresAt) {
    return cachedFamous.value;
  }
  if (inflightFamous && inflightFamous.gen === famousGen) {
    return inflightFamous.promise;
  }
  const gen = famousGen;
  const promise = q
    .query(`SELECT name, x, y FROM famous_cities`)
    .then((res) => {
      const map = new Map(
        (res.rows as Array<{ name: string; x: number; y: number }>).map((row) => [`${row.x},${row.y}`, row.name]),
      );
      if (gen === famousGen) {
        cachedFamous = { value: map, expiresAt: nowMs + FAMOUS_CITIES_CACHE_TTL_MS };
      }
      return map;
    })
    .finally(() => {
      if (inflightFamous?.promise === promise) {
        inflightFamous = null;
      }
    });
  inflightFamous = { gen, promise };
  return promise;
}

/** 写入账号固定视野来源缓存并维护 LRU 容量上限 */
function storeOwnVision(accountId: string, sources: VisionSource[], expiresAt: number): void {
  if (ownVisionCache.has(accountId)) {
    ownVisionCache.delete(accountId);
  } else if (ownVisionCache.size >= OWN_VISION_CACHE_MAX_ENTRIES) {
    const oldest = ownVisionCache.keys().next().value;
    if (oldest !== undefined) {
      ownVisionCache.delete(oldest);
    }
  }
  ownVisionCache.set(accountId, { sources, expiresAt });
}

/**
 * 读取账号的固定视野来源（城池 + 领地），带 3 秒 TTL、singleflight 与容量上限。
 * 返回数组视为只读，调用方不得原地修改。
 */
export async function loadOwnVisionSourcesCached(
  q: pg.PoolClient | pg.Pool,
  accountId: string,
  nowMs = Date.now(),
): Promise<VisionSource[]> {
  const cached = ownVisionCache.get(accountId);
  if (cached) {
    if (nowMs < cached.expiresAt) {
      // 刷新 LRU 顺序
      ownVisionCache.delete(accountId);
      ownVisionCache.set(accountId, cached);
      return cached.sources;
    }
    ownVisionCache.delete(accountId);
  }
  const inflight = ownVisionInflight.get(accountId);
  if (inflight && inflight.gen === visionGen) {
    return inflight.promise;
  }
  const gen = visionGen;
  const promise = ownVisionSources(q, accountId)
    .then((sources) => {
      if (gen === visionGen) {
        storeOwnVision(accountId, sources, nowMs + OWN_VISION_CACHE_TTL_MS);
      }
      return sources;
    })
    .finally(() => {
      if (ownVisionInflight.get(accountId)?.promise === promise) {
        ownVisionInflight.delete(accountId);
      }
    });
  ownVisionInflight.set(accountId, { gen, promise });
  return promise;
}
