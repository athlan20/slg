// 能工巧匠令使用弹窗的纯计算与目标筛选（AISLG-363）：
// 目标来自 GET_CITIES_STATE 的各城 city.queue；仅自己主城 / 分城的四种资源建筑与官府、
// status=building 且尚未到 dueAt 的条目可用（城墙、排队中、已到期 / 已完工不可用）。
// 不依赖 React / DOM / 文案，便于 node --test 直接验证。

import type { BuildingKind, CityOperatingStateView } from '../api/protocol';

/** 与服务端一致：每张缩短 30 分钟实际剩余施工时间 */
export const ARTISAN_ORDER_REDUCE_MS = 30 * 60 * 1000;
/** 与服务端一致：可用本道具加速的建筑类型 */
export const ARTISAN_ORDER_KINDS: readonly BuildingKind[] = ['farm', 'lumber_mill', 'quarry', 'iron_mine', 'government'];

export function isArtisanOrderKind(kind: string): boolean {
  return (ARTISAN_ORDER_KINDS as readonly string[]).includes(kind);
}

export interface ArtisanOrderTarget {
  cityId: string;
  cityName: string;
  isMain: boolean;
  buildId: string;
  kind: BuildingKind;
  /** 目标等级（当前推进中的等级） */
  level: number;
  toLevel: number | null;
  status: 'building' | 'queued' | 'completed' | 'cancelled';
  dueAt: string | null;
  startedAt: string;
  /** 当前是否满足静态可用条件（建筑类型 + 在建 + 有到期时刻） */
  kindAllowed: boolean;
  active: boolean;
}

/** 从多城经营状态里收集全部队列条目（含不可用的，供弹窗列出原因） */
export function collectArtisanOrderTargets(cities: readonly CityOperatingStateView[]): ArtisanOrderTarget[] {
  const targets: ArtisanOrderTarget[] = [];
  for (const city of cities) {
    for (const build of city.queue ?? []) {
      targets.push({
        cityId: city.id,
        cityName: city.name,
        isMain: city.isMain,
        buildId: build.id,
        kind: build.kind,
        level: build.level,
        toLevel: build.toLevel,
        status: build.status,
        dueAt: build.dueAt,
        startedAt: build.startedAt,
        kindAllowed: isArtisanOrderKind(build.kind),
        active: build.status === 'building' && build.dueAt !== null,
      });
    }
  }
  return targets;
}

export interface ArtisanOrderPreview {
  remainingBeforeMs: number;
  remainingAfterMs: number;
  completes: boolean;
  spilloverMs: number;
}

/** 单张令对目标剩余时间的预览（与服务端 planArtisanAcceleration 同口径） */
export function previewArtisanOrder(target: Pick<ArtisanOrderTarget, 'dueAt'>, nowMs: number): ArtisanOrderPreview | null {
  if (!target.dueAt) {
    return null;
  }
  const dueMs = Date.parse(target.dueAt);
  if (!Number.isFinite(dueMs)) {
    return null;
  }
  const before = Math.max(0, dueMs - nowMs);
  const after = before - ARTISAN_ORDER_REDUCE_MS;
  return {
    remainingBeforeMs: before,
    remainingAfterMs: Math.max(0, after),
    completes: after <= 0 && before > 0,
    spilloverMs: after < 0 && before > 0 ? -after : 0,
  };
}
