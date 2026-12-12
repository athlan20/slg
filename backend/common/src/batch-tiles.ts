import type { Coord } from './fog-db';
import { inWorld } from './world';

// 额度口径（v139）：摘要整批只占 1 份 GET_WORLD_MAP 共用额度，与点数无关；
// 详情按去重后的坐标数逐格占 GET_TILE 额度，所以上限仍是 16。
export const MAX_DETAIL_POSITIONS = 16;
export const MAX_TILE_POSITIONS = 32;

/** 原始长度先限，再按首次出现顺序去重。不能根据可见性计费，否则会泄露迷雾信息。 */
export function tilePositions(input: unknown, detail: unknown = false): Coord[] | null {
  if (typeof detail !== 'boolean') return null;
  const limit = detail ? MAX_DETAIL_POSITIONS : MAX_TILE_POSITIONS;
  if (!Array.isArray(input) || input.length === 0 || input.length > limit) return null;
  const points = new Map<string, Coord>();
  for (const entry of input) {
    if (!entry || typeof entry !== 'object' || !inWorld(entry.x, entry.y)) return null;
    const { x, y } = entry;
    points.set(`${x},${y}`, { x, y });
  }
  return [...points.values()];
}
