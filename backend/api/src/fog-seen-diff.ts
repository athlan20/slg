// AISLG-356：只比较本次请求已经看见的地块和同账号历史。只读视图用于排除无需写入的格，
// 有变化的格仍通过 syncSeenTiles 以数据库当前事实为准，避免将协议裁剪结果写入历史。
import type { TileView } from '../../common/src/protocol';
import { isInterestingFact, syncSeenTiles, type SeenRow } from '../../common/src/fog-db';
import { addMetric } from '../../common/src/perf';
import type { FogRequest } from './fog-view';

export function needsSeenSync(tile: TileView, old: SeenRow | undefined, now: Date): boolean {
  const ownerCityId = tile.owner?.cityId ?? null;
  const interesting = isInterestingFact({ kind: tile.kind, wildFamous: tile.wildFamous, ownerCityId });
  if (!old) return interesting;
  const age = now.getTime() - old.seenAt.getTime();
  if (age < 0) return false;
  return !interesting || age > 60_000 ||
    old.kind !== tile.kind || old.level !== tile.level || old.wildFamous !== tile.wildFamous ||
    old.facilityLevel !== (tile.facility?.level ?? 0) || old.ownerCityId !== ownerCityId ||
    old.ownerCityName !== (tile.owner?.cityName ?? null) || old.ownerAccountId !== (tile.owner?.accountId ?? null) ||
    old.ownerUsername !== (tile.owner?.username ?? null);
}

export async function syncLiveChanges(req: FogRequest, live: TileView[], seen: Map<string, SeenRow>): Promise<void> {
  if (!live.length) return;
  const pending = live.filter(tile => needsSeenSync(tile, seen.get(`${tile.x},${tile.y}`), req.now));
  // 空批次也保留 AISLG-354 的零值，方便对照实际写入量和预检过滤量。
  addMetric('seen_skipped', live.length - pending.length);
  addMetric('seen_inserted', 0);
  addMetric('seen_updated', 0);
  addMetric('seen_deleted', 0);
  if (pending.length) await syncSeenTiles(req.client, req.accountId, pending, req.now);
}
