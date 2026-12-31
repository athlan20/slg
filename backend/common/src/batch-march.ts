// 同城批量出征协议（BATCH_MARCH，op 180，v176，AISLG-393）：
// 首批仅支持高频 PvE（plunder / occupy），单批上限 1..10 队。
// 参数校验在此集中实现，供分发层（限流 1:1 扣 total）与处理器共用。

import { isEmptyArmy } from './battle';
import {
  TROOP_KINDS,
  type CityView,
  type ErrorCode,
  type MarchView,
  type TroopKind,
} from './protocol';

export const MAX_BATCH_MARCH_ITEMS = 10;

export type BatchMarchTask = 'plunder' | 'occupy';

const HERO_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BatchMarchItemRequest {
  x: number;
  y: number;
  troops: Partial<Record<TroopKind, number>>;
  task?: BatchMarchTask;
  heroId?: string | null;
}

export interface ParsedBatchMarchItem {
  x: number;
  y: number;
  troops: Partial<Record<TroopKind, number>>;
  task: BatchMarchTask;
  heroId: string | null;
}

export interface BatchMarchRequestData {
  cityId?: string;
  marches: BatchMarchItemRequest[];
}

export type BatchMarchItemResult =
  | { index: number; ok: true; march: MarchView }
  | {
      index: number;
      ok: false;
      error: ErrorCode;
      message: string;
      retryAfterSeconds?: number;
      until?: string;
      bannedUntil?: string;
      moveLockUntil?: string;
    };

export interface BatchMarchResponseData {
  results: BatchMarchItemResult[];
  city?: CityView;
}

/** 校验并规范化单批 marches 参数。任何项非法或含不支持字段（cargo / targetId / 非法 task）均返回 null。 */
export function parseBatchMarchItems(data: Record<string, unknown> | undefined): ParsedBatchMarchItem[] | null {
  const raw = data?.marches;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_BATCH_MARCH_ITEMS) {
    return null;
  }
  const items: ParsedBatchMarchItem[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return null;
    }
    const item = entry as Record<string, unknown>;
    if ('cargo' in item && item.cargo !== undefined && item.cargo !== null) {
      return null;
    }
    if ('targetId' in item && item.targetId !== undefined && item.targetId !== null) {
      return null;
    }
    if ('task' in item && item.task !== undefined && item.task !== 'plunder' && item.task !== 'occupy') {
      return null;
    }
    const x = item.x;
    const y = item.y;
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isInteger(x) || !Number.isInteger(y)) {
      return null;
    }
    const rawTroops = item.troops;
    if (rawTroops === null || typeof rawTroops !== 'object' || Array.isArray(rawTroops)) {
      return null;
    }
    const troops: Partial<Record<TroopKind, number>> = {};
    for (const [key, value] of Object.entries(rawTroops as Record<string, unknown>)) {
      if (!(TROOP_KINDS as readonly string[]).includes(key)) {
        return null;
      }
      if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isSafeInteger(value) || value < 0) {
        return null;
      }
      troops[key as TroopKind] = value;
    }
    if (isEmptyArmy(troops)) {
      return null;
    }
    let heroId: string | null = null;
    if (item.heroId !== undefined && item.heroId !== null) {
      if (typeof item.heroId !== 'string' || !HERO_UUID_RE.test(item.heroId)) {
        return null;
      }
      heroId = item.heroId.toLowerCase();
    }
    items.push({
      x,
      y,
      troops,
      task: item.task === 'occupy' ? 'occupy' : 'plunder',
      heroId,
    });
  }
  return items;
}
