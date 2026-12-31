// 同城批量出征（BATCH_MARCH，op 180，v176，AISLG-393）的单项目标判定与错误构造。
// 纯内存执行，不发任何 SQL；所有状态均由 batch-march-preload.ts 一次性预加载。

import type { ErrorCode } from '../../common/src/protocol';
import type { BatchMarchItemResult, ParsedBatchMarchItem } from '../../common/src/batch-march';
import { BRANCH_AND_WILD_LIMIT, checkOccupyNpcCity, npcCityOccupyKind } from '../../common/src/branch-city';
import { famousStage } from '../../common/src/famous-city';
import { isFactionLairTarget } from '../../common/src/faction-db';
import { inPlunderCooldown, plunderCooldownMs, territoryLimit } from '../../common/src/plunder';
import type { NpcCitySnapshot } from '../../common/src/world';
import type { TileRow } from '../../common/src/world-db';
import { ERROR_MESSAGES } from './frames';
import { tileKey, type BatchMarchAux } from './batch-march-preload';

export const NON_PVE_MESSAGE = '批量出征仅支持无主野地与无主 NPC 城池的掠夺/占领，该目标请使用单发 MARCH';
export const DUPLICATE_TARGET_MESSAGE = '同批请求不能重复出征同一坐标';

/** 失败项中需要附带城池快照刷新状态的错误码（与 MARCH 口径对齐）。 */
export const ITEM_NEEDS_CITY_STATE = new Set<ErrorCode>([
  'DEPLOY_LIMIT',
  'INSUFFICIENT_TROOPS',
  'TERRITORY_LIMIT',
  'TERRITORY_TOTAL_LIMIT',
  'GOVERNMENT_TOO_LOW',
  'BRANCH_LIMIT',
  'TARGET_LEVEL_TOO_HIGH',
  'FAMOUS_LIMIT',
  'HERO_NOT_FOUND',
  'HERO_CAPTURED',
  'HERO_TRAINING',
  'HERO_WOUNDED',
  'HERO_ARREARS',
  'HERO_BUSY',
  'GUARD_ASSIGN_DENIED',
]);

export interface ItemVerdict {
  ok: true;
  purpose: 'plunder' | 'occupy';
  targetKind: 'wilderness' | 'npc_city' | 'fog_blind';
}

export interface ItemFailure {
  ok: false;
  error: ErrorCode;
  message?: string;
  retryAfterSeconds?: number;
  until?: string;
  bannedUntil?: string;
  moveLockUntil?: string;
}

export function makeBatchItemFail(index: number, failure: ItemFailure): BatchMarchItemResult {
  return {
    index,
    ok: false,
    error: failure.error,
    message: failure.message ?? ERROR_MESSAGES[failure.error],
    ...(failure.retryAfterSeconds !== undefined ? { retryAfterSeconds: failure.retryAfterSeconds } : {}),
    ...(failure.until !== undefined ? { until: failure.until } : {}),
    ...(failure.bannedUntil !== undefined ? { bannedUntil: failure.bannedUntil } : {}),
    ...(failure.moveLockUntil !== undefined ? { moveLockUntil: failure.moveLockUntil } : {}),
  };
}

export function isMoveLockAllowedForBatch(aux: BatchMarchAux, tile: TileRow | null): boolean {
  if (!tile) return true;
  if (tile.wild_hero || tile.owner_city_id || isFactionLairTarget(tile)) return false;
  if (tile.kind === 'npc_city') {
    return !!tile.npc && !(tile.npc as NpcCitySnapshot).famous && !(tile.npc as NpcCitySnapshot).faction;
  }
  const key = tileKey(tile.x, tile.y);
  if (tile.kind !== 'wilderness' || tile.npc || aux.campKeys.has(key)) return false;
  return !aux.fogEnabled || !aux.relicKeys.has(key);
}

export function evaluateBatchTarget(
  tile: TileRow | null,
  item: ParsedBatchMarchItem,
  aux: BatchMarchAux,
  governmentLevel: number,
  runningSharedBranch: number,
  runningTotalHolding: number,
  runningCityWild: number,
  dbNow: Date,
): ItemVerdict | ItemFailure {
  if (!tile) {
    return { ok: false, error: 'TARGET_NOT_ATTACKABLE' };
  }
  const key = tileKey(tile.x, tile.y);
  if (isFactionLairTarget(tile)) {
    return { ok: false, error: 'FACTION_LAIR_TARGET', message: NON_PVE_MESSAGE };
  }
  if (tile.kind === 'city') {
    return { ok: false, error: 'TARGET_NOT_ATTACKABLE', message: NON_PVE_MESSAGE };
  }
  if (tile.kind === 'wilderness') {
    if (tile.owner_city_id || aux.campKeys.has(key)) {
      return { ok: false, error: 'TARGET_NOT_ATTACKABLE', message: NON_PVE_MESSAGE };
    }
    if (item.task === 'occupy') {
      if (tile.wild_hero) {
        return { ok: false, error: 'WILD_HERO_UNOCCUPIABLE' };
      }
      if (runningTotalHolding >= BRANCH_AND_WILD_LIMIT) {
        return { ok: false, error: 'TERRITORY_TOTAL_LIMIT' };
      }
      if (runningCityWild >= territoryLimit(governmentLevel)) {
        return { ok: false, error: 'TERRITORY_LIMIT' };
      }
      return { ok: true, purpose: 'occupy', targetKind: 'wilderness' };
    }
    if (inPlunderCooldown(tile.plundered_at, dbNow, tile.kind)) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((new Date(tile.plundered_at!).getTime() + plunderCooldownMs(tile.kind) - dbNow.getTime()) / 1000),
      );
      return { ok: false, error: 'PLUNDER_COOLDOWN', retryAfterSeconds };
    }
    return { ok: true, purpose: 'plunder', targetKind: 'wilderness' };
  }
  if (tile.kind === 'npc_city') {
    if (!tile.npc) {
      return { ok: false, error: 'TARGET_NOT_ATTACKABLE' };
    }
    const npc = tile.npc as NpcCitySnapshot;
    const isFixed = aux.fixedKeys.has(key);
    if (item.task === 'occupy') {
      const occupyKind = npcCityOccupyKind(isFixed, npc);
      const occupiable = occupyKind === 'fixed' || occupyKind === 'ordinary';
      if (!occupiable) {
        return { ok: false, error: 'NPC_CITY_NOT_OCCUPIABLE' };
      }
      const denial = checkOccupyNpcCity({
        mainGovernment: aux.mainGovernment,
        fromGovernment: governmentLevel,
        occupiable,
        sharedBranchCount: runningSharedBranch,
        totalHoldingCount: runningTotalHolding,
        targetLevel: tile.level,
        discardCooldown: aux.discardKeys.has(key),
        now: dbNow,
      });
      if (denial) {
        return { ok: false, error: denial };
      }
      return { ok: true, purpose: 'occupy', targetKind: 'npc_city' };
    }
    const famous = isFixed ? undefined : npc.famous;
    const outerStage = famous !== undefined && famousStage(famous, dbNow) === 'outer';
    if (!outerStage && inPlunderCooldown(tile.plundered_at, dbNow, tile.kind)) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((new Date(tile.plundered_at!).getTime() + plunderCooldownMs(tile.kind) - dbNow.getTime()) / 1000),
      );
      return { ok: false, error: 'PLUNDER_COOLDOWN', retryAfterSeconds };
    }
    return { ok: true, purpose: 'plunder', targetKind: 'npc_city' };
  }
  return { ok: false, error: 'TARGET_NOT_ATTACKABLE', message: NON_PVE_MESSAGE };
}
