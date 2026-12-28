// 丰收令（AISLG-364）：纯规则与生效区间计算。数据库存取见 harvest-order-db.ts，
// / 商城与使用入口见 api/src/handlers-item-harvest.ts，生产结算接入见 harvest-order-settle.ts。
//
// 规则摘要：
// - 道具 harvest_order：50 礼金或 50 元宝，堆叠上限 99；每周任务免费领 1 张；无等级门槛。
// - 每次使用 1 张，对「自己的一座城（主城或分城）」或「自己已占领的一块野地」生效 12 小时
//   （基准，随全局时间缩放）；同一目标重复使用延长 12 小时，倍率维持 2 倍；不同目标可同时生效。
// - 城池模式：仅该城农田 / 伐木场 / 采石场 / 铁矿 / 官府的建筑产量翻倍（含金币），
//   基础产量、所属野地、人口增长不翻倍。
// - 野地模式：仅该块地的占领收益与驻军实际采集收益翻倍，连片加成正常计算、不扩散到相邻野地；
//   储量上限、扣减与恢复速度不变；采空后只对实际可采到的部分加倍。
// - 每账号每游戏日最多成功使用 10 张（按道具 id 各自计数，与其它道具独立）；
//   所有目标、来源与玩家 / Agent 共用额度。优先扣免费（礼金 / 任务）库存的规则沿用 consumeItem。
// - 失去目标（城池易主 / 放弃 / 删除，野地被抢 / 放弃 / 收回）立即终止，新占领者不继承。

import { getTimeScale } from './time-scale';
import { arenaDayMs, arenaNextDayAt } from './arena';
import { advanceTile } from './wilderness-reserve';
import type { TerritorySettle } from './wilderness-reserve';
import {
  TERRAIN_INFO,
  clusterBonusMultiplier,
  territoryClusterSizes,
  type TerritoryRow,
} from './world';
import { famousTerritoryMultiplier } from './famous-effects';
import type { ProducedResource } from './production';

export const HARVEST_ORDER_ITEM_ID = 'harvest_order' as const;
/** 单张持续时长基准：12 小时（随全局 time_scale 缩放） */
export const HARVEST_ORDER_DURATION_MS = 12 * 60 * 60 * 1000;
/** 每账号每游戏日最多成功使用的张数（按账号 + 游戏日 + 道具 id） */
export const HARVEST_ORDER_DAILY_LIMIT = 10;
/** 生效时的产量倍率（2 倍） */
export const HARVEST_ORDER_MULTIPLIER = 2;
/** 期限延长时的新增时长（每张 +12 小时） */
export const HARVEST_ORDER_EXTEND_MS = HARVEST_ORDER_DURATION_MS;

/** 使用目标类型：city = 单城建筑；tile = 单块野地 */
export type HarvestTargetType = 'city' | 'tile';

/** 结算 / 状态读取用的一行生效记录（数据库行映射） */
export interface HarvestEffectRow {
  target_type: HarvestTargetType;
  city_id: string;
  x: number | null;
  y: number | null;
  starts_at: Date;
  ends_at: Date;
}

export interface HarvestInterval {
  startMs: number;
  endMs: number;
}

/** 目标是否合法：城池模式不带坐标，野地模式必须带坐标 */
export function isHarvestTargetValid(targetType: HarvestTargetType, x: number | null, y: number | null): boolean {
  return targetType === 'city' ? x === null && y === null : x !== null && y !== null;
}

/** 游戏日范围（与竞技场 / 每日掠夺同口径：缩放为 1 时即东八区自然日） */
export function harvestGameDayRange(now: Date, scale: number = getTimeScale()): { startAt: Date; endAt: Date } {
  const dayMs = arenaDayMs(scale);
  const endAt = arenaNextDayAt(now, scale);
  return { startAt: new Date(endAt.getTime() - dayMs), endAt };
}

/** 把区间裁到 [fromMs, toMs] 并合并重叠 / 相邻区间 */
export function mergeHarvestIntervals(
  intervals: readonly HarvestInterval[],
  fromMs: number,
  toMs: number,
): HarvestInterval[] {
  if (toMs <= fromMs) {
    return [];
  }
  const clipped = intervals
    .map((interval) => ({
      startMs: Math.max(fromMs, interval.startMs),
      endMs: Math.min(toMs, interval.endMs),
    }))
    .filter((interval) => interval.endMs > interval.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: HarvestInterval[] = [];
  for (const interval of clipped) {
    const last = merged[merged.length - 1];
    if (last && interval.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, interval.endMs);
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

/** 某时刻是否落在合并后的生效区间内（左闭右开） */
export function harvestIntervalsActiveAt(intervals: readonly HarvestInterval[], ms: number): boolean {
  for (const interval of intervals) {
    if (ms >= interval.startMs && ms < interval.endMs) {
      return true;
    }
  }
  return false;
}

/** 从生效记录中汇总某类目标的区间（按 x/y 过滤；city 过滤 x=y=null） */
export function harvestIntervalsFor(
  rows: readonly HarvestEffectRow[],
  filter: { targetType: HarvestTargetType; x?: number | null; y?: number | null; cityId?: string | null },
  fromMs: number,
  toMs: number,
): HarvestInterval[] {
  const intervals: HarvestInterval[] = [];
  for (const row of rows) {
    if (row.target_type !== filter.targetType) {
      continue;
    }
    if (filter.cityId !== undefined && filter.cityId !== null && row.city_id !== filter.cityId) {
      continue;
    }
    if (filter.targetType === 'tile' && (row.x !== filter.x || row.y !== filter.y)) {
      continue;
    }
    if (filter.targetType === 'city' && (row.x !== null || row.y !== null)) {
      continue;
    }
    intervals.push({ startMs: row.starts_at.getTime(), endMs: row.ends_at.getTime() });
  }
  return mergeHarvestIntervals(intervals, fromMs, toMs);
}

/** 把一组城 / 野地生效记录整理为结算用的生效区间（只保留 territory 中仍存在的野地） */
export interface HarvestSettlementPlan {
  fromMs: number;
  toMs: number;
  boundaries: number[];
  cityIntervals: HarvestInterval[];
  tileIntervals: Map<string, HarvestInterval[]>;
}

export function buildHarvestSettlementPlan(
  rows: readonly HarvestEffectRow[],
  territory: readonly TerritoryRow[],
  fromMs: number,
  toMs: number,
): HarvestSettlementPlan {
  const cityIntervals = harvestIntervalsFor(rows, { targetType: 'city' }, fromMs, toMs);
  const keys = new Set(territory.map((tile) => `${tile.x},${tile.y}`));
  const tileIntervals = new Map<string, HarvestInterval[]>();
  const boundarySet = new Set<number>([fromMs, toMs]);
  for (const interval of cityIntervals) {
    boundarySet.add(interval.startMs);
    boundarySet.add(interval.endMs);
  }
  for (const row of rows) {
    if (row.target_type !== 'tile' || row.x === null || row.y === null) {
      continue;
    }
    const key = `${row.x},${row.y}`;
    if (!keys.has(key)) {
      continue;
    }
    const bucket = tileIntervals.get(key) ?? [];
    bucket.push({ startMs: row.starts_at.getTime(), endMs: row.ends_at.getTime() });
    tileIntervals.set(key, bucket);
  }
  for (const [key, intervals] of tileIntervals) {
    const merged = mergeHarvestIntervals(intervals, fromMs, toMs);
    if (merged.length === 0) {
      tileIntervals.delete(key);
      continue;
    }
    tileIntervals.set(key, merged);
    for (const interval of merged) {
      boundarySet.add(interval.startMs);
      boundarySet.add(interval.endMs);
    }
  }
  const boundaries = [...boundarySet].filter((ms) => ms >= fromMs && ms <= toMs).sort((a, b) => a - b);
  return {
    fromMs,
    toMs,
    boundaries: boundaries.length >= 2 ? boundaries : [fromMs, toMs],
    cityIntervals,
    tileIntervals,
  };
}

export interface HarvestSegmentGather {
  fromMs: number;
  toMs: number;
  gather: Partial<Record<ProducedResource, number>>;
}

export interface HarvestTerritorySettle extends TerritorySettle {
  segmentGather: HarvestSegmentGather[];
}

/**
 * 野地储量推进（按生效区间分段，纯函数）。储量扣减与恢复完全按原有速率推进，
 * 丰收令只把对应地块在生效区间内的产出（采集 + 占领加成经由调用方）放大 2 倍，
 * 不改储量上限 / 扣减 / 恢复；采空后仅对实际 yielded 的部分加倍。
 */
export function settleTerritoryReservesWithHarvest(
  tiles: readonly TerritoryRow[],
  from: Date,
  to: Date,
  plan: HarvestSettlementPlan,
): HarvestTerritorySettle {
  const sizes = territoryClusterSizes([...tiles]);
  const segmentGather: HarvestSegmentGather[] = [];
  for (let i = 0; i < plan.boundaries.length - 1; i += 1) {
    segmentGather.push({ fromMs: plan.boundaries[i], toMs: plan.boundaries[i + 1], gather: {} });
  }
  const result: HarvestTerritorySettle = { gather: {}, updates: [], depletions: [], segmentGather };
  for (const tile of tiles) {
    const key = `${tile.x},${tile.y}`;
    const intervals = plan.tileIntervals.get(key) ?? [];
    const resource = TERRAIN_INFO[tile.terrain].resource;
    const multiplier = clusterBonusMultiplier(sizes.get(key) ?? 1) * famousTerritoryMultiplier(tile.famous_name, resource);
    let reserve = tile.reserve ?? null;
    let reserveAt = tile.reserve_at ?? null;
    let lastStep: ReturnType<typeof advanceTile> | null = null;
    let depletedRecorded = false;
    for (let i = 0; i < plan.boundaries.length - 1; i += 1) {
      const a = plan.boundaries[i];
      const b = plan.boundaries[i + 1];
      if (b <= a) {
        continue;
      }
      const step = advanceTile({ ...tile, reserve, reserve_at: reserveAt }, new Date(a), new Date(b), true);
      reserve = step.reserve;
      reserveAt = new Date(b);
      lastStep = step;
      const boost = harvestIntervalsActiveAt(intervals, a) ? HARVEST_ORDER_MULTIPLIER : 1;
      const amount = step.yielded * multiplier * boost;
      result.gather[resource] = (result.gather[resource] ?? 0) + amount;
      const segment = segmentGather[i];
      segment.gather[resource] = (segment.gather[resource] ?? 0) + amount;
      if (step.depletedAt && !depletedRecorded) {
        result.depletions.push({ x: tile.x, y: tile.y, terrain: tile.terrain, level: tile.level, at: step.depletedAt });
        depletedRecorded = true;
      }
    }
    const finalReserve = lastStep ? lastStep.reserve : (tile.reserve ?? 0);
    result.updates.push({
      x: tile.x,
      y: tile.y,
      reserve: finalReserve,
      reserveAt: to,
      emptyAt: lastStep ? lastStep.emptyAt : null,
    });
  }
  return result;
}

/** 展示用：当前生效的野地 key 集合（供 territoryDisplayRates 使用） */
export function activeHarvestTileKeys(rows: readonly HarvestEffectRow[], now: Date): Set<string> {
  const keys = new Set<string>();
  for (const row of rows) {
    if (row.target_type === 'tile' && row.x !== null && row.y !== null && row.starts_at <= now && row.ends_at > now) {
      keys.add(`${row.x},${row.y}`);
    }
  }
  return keys;
}

/** 展示用：当前生效的单城丰收令到期时刻（未生效为 null） */
export function activeCityHarvestUntil(rows: readonly HarvestEffectRow[], cityId: string, now: Date): Date | null {
  let until: Date | null = null;
  for (const row of rows) {
    if (
      row.target_type === 'city' &&
      row.city_id === cityId &&
      row.x === null &&
      row.y === null &&
      row.starts_at <= now &&
      row.ends_at > now
    ) {
      if (!until || row.ends_at > until) {
        until = row.ends_at;
      }
    }
  }
  return until;
}

/** 展示用：当前生效的野地丰收令到期时刻 map（key = "x,y"） */
export function activeTileHarvestUntil(rows: readonly HarvestEffectRow[], cityId: string, now: Date): Map<string, Date> {
  const map = new Map<string, Date>();
  for (const row of rows) {
    if (
      row.target_type === 'tile' &&
      row.city_id === cityId &&
      row.x !== null &&
      row.y !== null &&
      row.starts_at <= now &&
      row.ends_at > now
    ) {
      const key = `${row.x},${row.y}`;
      const prev = map.get(key);
      if (!prev || row.ends_at > prev) {
        map.set(key, row.ends_at);
      }
    }
  }
  return map;
}
