// 行军的探索写入与探索简报（AISLG-224 第二步）。两个调用方：
// - worker/src/fog-tick.ts：去程结算后（到达 / 撤回已在 march 行上记 resolved_at）批量写入；
// - api/src/handlers-battle.ts 的 RECALL_MARCH：撤回时在同一事务里写入走过的那一段。
// 返程（purpose = return）不写入：它走的是同一条路。行军途中的实时视野现算，不写已探索。
import type pg from 'pg';
import { EventType } from './protocol';
import { insertEvent } from './events';
import { NOTIFY_CHANNEL } from './db';
import { FOG_REPORT_CELL_LIMIT, FOG_VISION, markRoute, routeBandKeys, scoutVisionRadius, walkedRoute } from './fog';
import { chunkCoords, ensureFogState, readFogBits, syncSeenTiles, type Coord, type TileFact } from './fog-db';
import { chunkIndexOf } from './fog';
import { loadTechLevels } from './tech-db';
import { getFogEnabled } from './fog-config';
import { recordFirstExplores } from './fog-first';
import { allUnclaimedRelics, type RelicRow } from './fog-relic-db';

/** 一趟去程的几何与身份（写入探索时需要） */
export interface ExplorationTrip {
  marchId: string;
  accountId: string;
  fromCityId: string;
  homeX: number;
  homeY: number;
  targetX: number;
  targetY: number;
  troops: Record<string, number>;
}

/** 探索简报（事件 exploration_report 的 detail） */
export interface ExplorationBriefing {
  chunks: number;
  npcCities: { total: number; byLevel: Record<string, number> };
  goldMines: number;
  highWilderness: number;
  wildHeroes: number;
  playerCities: number;
  famous: number;
  /** 新探索区块里未领取的遗迹（v93，AISLG-227）：总数与按种类计数 */
  relics: { total: number; byKind: Record<string, number> };
  cells: Array<{ x: number; y: number; kind: BriefingCellKind; level?: number }>;
}

export type BriefingCellKind = 'famous' | 'relic' | 'wild_hero' | 'gold_mine' | 'player_city' | 'npc_city' | 'high_wilderness';

/** 坐标上限的优先级（需求第二节 / 第六节）：名城 > 遗迹 > 在野名将 > 金矿 > 玩家城 > NPC 城 > 高级野地 */
const CELL_PRIORITY: BriefingCellKind[] = ['famous', 'relic', 'wild_hero', 'gold_mine', 'player_city', 'npc_city', 'high_wilderness'];

/** 高级野地的等级线（Lv5 及以上） */
const HIGH_WILDERNESS_LEVEL = 5;

/** 新探索区块里的东西按类别计数，并挑出最多 10 个坐标（按优先级、同级按 y、x 排序） */
export function buildBriefing(
  facts: readonly TileFact[],
  accountId: string,
  chunks: number,
  relics: readonly RelicRow[] = [],
): ExplorationBriefing {
  const briefing: ExplorationBriefing = {
    chunks,
    npcCities: { total: 0, byLevel: {} },
    goldMines: 0,
    highWilderness: 0,
    wildHeroes: 0,
    playerCities: 0,
    famous: 0,
    relics: { total: 0, byKind: {} },
    cells: [],
  };
  const candidates: Array<{ x: number; y: number; kind: BriefingCellKind; level?: number }> = [];
  for (const relic of relics) {
    briefing.relics.total += 1;
    briefing.relics.byKind[relic.kind] = (briefing.relics.byKind[relic.kind] ?? 0) + 1;
    candidates.push({ x: relic.x, y: relic.y, kind: 'relic' });
  }
  for (const fact of facts) {
    if (fact.kind === 'npc_city') {
      briefing.npcCities.total += 1;
      const key = String(fact.level);
      briefing.npcCities.byLevel[key] = (briefing.npcCities.byLevel[key] ?? 0) + 1;
      if (fact.famous) {
        briefing.famous += 1;
        candidates.push({ x: fact.x, y: fact.y, kind: 'famous', level: fact.level });
      } else {
        candidates.push({ x: fact.x, y: fact.y, kind: 'npc_city', level: fact.level });
      }
      continue;
    }
    if (fact.kind === 'city' && fact.ownerAccountId !== accountId) {
      briefing.playerCities += 1;
      candidates.push({ x: fact.x, y: fact.y, kind: 'player_city', level: fact.level });
      continue;
    }
    if (fact.wildFamous) {
      briefing.wildHeroes += 1;
      candidates.push({ x: fact.x, y: fact.y, kind: 'wild_hero', level: fact.level });
      continue;
    }
    if (fact.kind === 'wilderness' && fact.terrain === 'gold_mine') {
      briefing.goldMines += 1;
      candidates.push({ x: fact.x, y: fact.y, kind: 'gold_mine', level: fact.level });
      continue;
    }
    if (fact.kind === 'wilderness' && fact.level >= HIGH_WILDERNESS_LEVEL) {
      briefing.highWilderness += 1;
      candidates.push({ x: fact.x, y: fact.y, kind: 'high_wilderness', level: fact.level });
    }
  }
  candidates.sort((a, b) => CELL_PRIORITY.indexOf(a.kind) - CELL_PRIORITY.indexOf(b.kind) || a.y - b.y || a.x - b.x);
  briefing.cells = candidates.slice(0, FOG_REPORT_CELL_LIMIT);
  return briefing;
}

/** 计算行军视野半径：仅含斥候时才查科技，普通行军固定 FOG_VISION.march（AISLG-409） */
export async function resolveExplorationRadius(
  q: pg.Pool | pg.PoolClient,
  accountId: string,
  troops: Record<string, number>,
): Promise<number> {
  if ((troops.scout ?? 0) <= 0) {
    return FOG_VISION.march;
  }
  const scoutingLevel = (await loadTechLevels(q, accountId)).scouting ?? 0;
  return scoutVisionRadius(scoutingLevel);
}

/** 路线视野带内的全部坐标（去重）；供无新区块快路径与合批复用 */
export function collectRouteBandCoords(
  route: readonly Coord[],
  radius: number,
  out: Map<string, Coord> = new Map(),
): Map<string, Coord> {
  for (const key of routeBandKeys(route, radius)) {
    if (!out.has(key)) {
      const [x, y] = key.split(',').map(Number);
      out.set(key, { x, y });
    }
  }
  return out;
}

/**
 * 写入一趟去程的探索（fraction ∈ [0,1]：到达为 1，撤回为撤回时已走的比例）：
 * - AISLG-409 快路径：若账号已有 fog_explored 位图且本趟路线全部落在已探索区块内，
 *   无需锁主城、无需锁 fog_explored、无需重算 ownVisionSources，仅刷新路线视野带快照。
 * - 慢路径（未初始化或有新区块）：按锁序锁主城 → ensureFogState(holdLock) → 沿路线写视野带 →
 *   新区块刷新全部地块快照 → 更新 fog_explored、首探与探索简报。
 */
export async function recordMarchExploration(
  client: pg.PoolClient,
  trip: ExplorationTrip,
  fraction: number,
  now: Date,
): Promise<{ freshChunks: number; eventId: number | null }> {
  const radius = await resolveExplorationRadius(client, trip.accountId, trip.troops);
  const route = walkedRoute(trip.homeX, trip.homeY, trip.targetX, trip.targetY, fraction);

  // 无锁预检：fog_explored 位图在单赛季内单调递增，若当前已覆盖全部路线区块，
  // 则本趟不可能产生新区块、首探或探索简报，直接跳过主城与位图行锁。
  const existingBits = await readFogBits(client, trip.accountId);
  if (existingBits !== null && markRoute(new Uint8Array(existingBits), route, radius).length === 0) {
    const coordSet = collectRouteBandCoords(route, radius);
    await syncSeenTiles(client, trip.accountId, [...coordSet.values()], now);
    return { freshChunks: 0, eventId: null };
  }

  const fogOn = getFogEnabled();
  if (fogOn) {
    // 锁序（v93）：主城（首探奖励发到主城）→ fog_explored，与 API 的城 → 探索顺序一致，不成环
    await client.query(`SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at, id LIMIT 1 FOR UPDATE`, [trip.accountId]);
  }
  // 先并入城池与领地视野：它们带来的新区块不算“部队走出来的”，不进简报
  const state = await ensureFogState(client, trip.accountId, now, { holdLock: true });
  const fresh = [...new Set(markRoute(state.bits, route, radius))];
  // 需要刷新快照的坐标：新区块全部格 + 路线视野带内的格（带内格所在区块都已探索）
  const coordSet = new Map<string, Coord>();
  for (const index of fresh) {
    for (const coord of chunkCoords(index)) {
      coordSet.set(`${coord.x},${coord.y}`, coord);
    }
  }
  collectRouteBandCoords(route, radius, coordSet);
  const facts = await syncSeenTiles(client, trip.accountId, [...coordSet.values()], now);
  if (fresh.length === 0) {
    // AISLG-325：没有新探索区块时不再写 fog_explored（不改写 reached_at，也避免 100% 玩家每次行军写库）
    return { freshChunks: 0, eventId: null };
  }
  await client.query(
    `UPDATE fog_explored SET bits = $2, updated_at = now(), reached_at = now() WHERE account_id = $1`,
    [trip.accountId, Buffer.from(state.bits)],
  );
  // 首探：名城 / 处所所在区块是这趟新探索的才算（开局、城池视野、返程都不是这趟新探索的）
  if (fogOn) {
    await recordFirstExplores(client, { marchId: trip.marchId, accountId: trip.accountId, fromCityId: trip.fromCityId }, new Set(fresh), now);
  }
  const freshSet = new Set(fresh);
  const freshFacts = facts.filter((fact) => freshSet.has(chunkIndexOf(fact.x, fact.y)));
  const freshRelics = fogOn ? (await allUnclaimedRelics(client)).filter((relic) => freshSet.has(chunkIndexOf(relic.x, relic.y))) : [];
  const briefing = buildBriefing(freshFacts, trip.accountId, fresh.length, freshRelics);
  const eventId = await insertEvent(client, {
    accountId: trip.accountId,
    cityId: trip.fromCityId,
    buildId: trip.marchId,
    type: EventType.EXPLORATION_REPORT,
    initiator: null,
    detail: { ...briefing, marchId: trip.marchId },
  });
  await client.query('SELECT pg_notify($1, $2)', [
    NOTIFY_CHANNEL,
    JSON.stringify({ reason: 'exploration_report', accountId: trip.accountId, eventId }),
  ]);
  return { freshChunks: fresh.length, eventId };
}
