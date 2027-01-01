// 战争迷雾读路径进程内短缓存（AISLG-387 / AISLG-410）：
// 1) famous_cities 静态坐标 → 名称映射（TTL 60 秒 + singleflight + 换季失效）；
// 2) 同账号固定视野来源 ownVisionSources（TTL 3 秒 + singleflight + 容量上限 + 换季失效）；
// 3) fog_relics 本季静态遗迹坐标集合与 HERO_SITES 名将处所坐标集合（TTL 60 秒 + singleflight + 换季失效）：
//    仅用于快速判断视窗是否可能包含站点；命中时仍实时查库读取领取状态，零脏读。
// 写路径与 Worker（ensureFogState / holdLock / fog-march）仍直查数据库，不走本缓存。
import type pg from 'pg';
import type { VisionSource } from '../../common/src/fog';
import { ownVisionSources } from '../../common/src/fog-db';
import { HERO_SITES } from '../../common/src/relic';

export const FAMOUS_CITIES_CACHE_TTL_MS = 60_000;
export const OWN_VISION_CACHE_TTL_MS = 3_000;
export const OWN_VISION_CACHE_MAX_ENTRIES = 2_000;
export const SITE_COORDS_CACHE_TTL_MS = 60_000;

let famousGen = 0;
let cachedFamous: { value: Map<string, string>; expiresAt: number } | null = null;
let inflightFamous: { gen: number; promise: Promise<Map<string, string>> } | null = null;

let visionGen = 0;
const ownVisionCache = new Map<string, { sources: VisionSource[]; expiresAt: number }>();
const ownVisionInflight = new Map<string, { gen: number; promise: Promise<VisionSource[]> }>();

let relicCoordsGen = 0;
let cachedRelicCoords: { value: Set<string>; expiresAt: number } | null = null;
let inflightRelicCoords: { gen: number; promise: Promise<Set<string>> } | null = null;

let heroSiteCoordsGen = 0;
let cachedHeroSiteCoords: { value: Set<string>; expiresAt: number } | null = null;
let inflightHeroSiteCoords: { gen: number; promise: Promise<Set<string>> } | null = null;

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

/** 清空本季遗迹静态坐标集合缓存（换季或单测隔离用） */
export function resetRelicCoordsCache(): void {
  relicCoordsGen += 1;
  cachedRelicCoords = null;
  inflightRelicCoords = null;
}

/** 清空本季名将处所静态坐标集合缓存（换季或单测隔离用） */
export function resetHeroSiteCoordsCache(): void {
  heroSiteCoordsGen += 1;
  cachedHeroSiteCoords = null;
  inflightHeroSiteCoords = null;
}

/** 同时清空迷雾读路径的全部进程内缓存（season_started 时调用） */
export function resetFogVisionCache(): void {
  resetFamousCitiesCache();
  resetOwnVisionCache();
  resetRelicCoordsCache();
  resetHeroSiteCoordsCache();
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

/**
 * 读取本季遗迹的全部静态坐标集合（最多 200 处，含已领取；仅用于跳过不含遗迹的视窗查询）。
 * 带 60 秒 TTL 与 singleflight；空结果不缓存，避免测试或初始化瞬态把空集合锁死。
 */
export async function loadRelicCoordsCached(
  q: pg.PoolClient | pg.Pool,
  nowMs = Date.now(),
): Promise<ReadonlySet<string>> {
  if (cachedRelicCoords && nowMs < cachedRelicCoords.expiresAt) {
    return cachedRelicCoords.value;
  }
  if (inflightRelicCoords && inflightRelicCoords.gen === relicCoordsGen) {
    return inflightRelicCoords.promise;
  }
  const gen = relicCoordsGen;
  const promise = q
    .query(`SELECT x, y FROM fog_relics`)
    .then((res) => {
      const set = new Set((res.rows as Array<{ x: number; y: number }>).map((row) => `${row.x},${row.y}`));
      if (gen === relicCoordsGen && set.size > 0) {
        cachedRelicCoords = { value: set, expiresAt: nowMs + SITE_COORDS_CACHE_TTL_MS };
      }
      return set;
    })
    .finally(() => {
      if (inflightRelicCoords?.promise === promise) {
        inflightRelicCoords = null;
      }
    });
  inflightRelicCoords = { gen, promise };
  return promise;
}

const HERO_SITE_NAMES = HERO_SITES.map((site) => site.hero);

/**
 * 读取本季名将处所的静态坐标集合（固定 8 处；仅用于跳过不含名将处所的视窗查询）。
 * 带 60 秒 TTL 与 singleflight；空结果不缓存。
 */
export async function loadHeroSiteCoordsCached(
  q: pg.PoolClient | pg.Pool,
  nowMs = Date.now(),
): Promise<ReadonlySet<string>> {
  if (cachedHeroSiteCoords && nowMs < cachedHeroSiteCoords.expiresAt) {
    return cachedHeroSiteCoords.value;
  }
  if (inflightHeroSiteCoords && inflightHeroSiteCoords.gen === heroSiteCoordsGen) {
    return inflightHeroSiteCoords.promise;
  }
  const gen = heroSiteCoordsGen;
  const promise = q
    .query(`SELECT x, y FROM world_tiles WHERE wild_hero = ANY($1::text[])`, [HERO_SITE_NAMES])
    .then((res) => {
      const set = new Set((res.rows as Array<{ x: number; y: number }>).map((row) => `${row.x},${row.y}`));
      if (gen === heroSiteCoordsGen && set.size > 0) {
        cachedHeroSiteCoords = { value: set, expiresAt: nowMs + SITE_COORDS_CACHE_TTL_MS };
      }
      return set;
    })
    .finally(() => {
      if (inflightHeroSiteCoords?.promise === promise) {
        inflightHeroSiteCoords = null;
      }
    });
  inflightHeroSiteCoords = { gen, promise };
  return promise;
}
