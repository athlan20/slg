// AISLG-356 / AISLG-405：仅比较已看到的原始事实与同账号历史。
import { isInterestingFact, syncSeenFacts, syncSeenTiles, type Coord, type ObservedTileFact, type SeenRow, type TileFact } from '../../common/src/fog-db';
import { addMetric } from '../../common/src/perf';
import type { FogRequest } from './fog-view';
import type { TileView } from '../../common/src/protocol';
import type { ObservedTile } from './tile-query-row';

export function needsSeenSync(fact: TileFact, old: SeenRow | undefined, now: Date): boolean {
  const interesting = isInterestingFact(fact);
  if (!old) return interesting;
  const age = now.getTime() - old.seenAt.getTime();
  if (age < 0) return false;
  return !interesting || age > 60_000 ||
    old.kind !== fact.kind || old.level !== fact.level || old.wildFamous !== fact.wildFamous ||
    old.facilityLevel !== fact.facilityLevel || old.ownerCityId !== fact.ownerCityId ||
    old.ownerCityName !== fact.ownerCityName || old.ownerAccountId !== fact.ownerAccountId ||
    old.ownerUsername !== fact.ownerUsername;
}

export async function syncLiveChanges(req: FogRequest, live: ObservedTile<TileView>[], seen: Map<string, SeenRow>): Promise<void> {
  if (!live.length) return;
  const pending: ObservedTileFact[] = [];
  const fallback: Coord[] = [];
  for (const { tile, fact } of live) {
    if (!fact) fallback.push(tile);
    else if (needsSeenSync(fact, seen.get(`${fact.x},${fact.y}`), req.now)) pending.push(fact);
  }
  // 空批次也保留 AISLG-354 的零值，方便对照实际写入量和预检过滤量。
  addMetric('seen_skipped', live.length - pending.length - fallback.length);
  addMetric('seen_inserted', 0);
  addMetric('seen_updated', 0);
  addMetric('seen_deleted', 0);
  await syncSeenFacts(req.client, req.accountId, pending, req.now);
  if (fallback.length) await syncSeenTiles(req.client, req.accountId, fallback, req.now);
}
