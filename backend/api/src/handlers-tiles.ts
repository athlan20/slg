import { currentTrace, addMetric } from '../../common/src/perf';
import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';
import { Op } from '../../common/src/protocol';
import { WORLD_SIZE } from '../../common/src/world';
import type { Coord } from '../../common/src/fog-db';
import { getFogEnabled } from '../../common/src/fog-config';
import { tileVisibility } from './fog-tile-visibility';
import { loadFogTileDetails, loadFogWindow } from './fog-view';
import { respondError, respondOk } from './frames';
import { readPoolOf } from './pool-config';

export async function handleGetTiles(
  ctx: HandlerContext, conn: ConnInfo, seq: number | undefined, points: Coord[] | null, detail: boolean,
): Promise<void> {
  const trace = currentTrace();
  if (trace && detail) trace.op = 'tiles_detail';
  addMetric('points', points?.length ?? 0);
  if (!points) {
    respondError(ctx.registry, conn, Op.GET_TILES, seq, 'INVALID_PARAMS');
    return;
  }
  const fogEnabled = getFogEnabled();
  const accountId = conn.accountId as string;
  const pool = readPoolOf(ctx);
  if (detail) {
    const shown = await loadFogTileDetails(pool, accountId, points);
    const byCoord = new Map(shown.map(entry => [`${entry.tile.x},${entry.tile.y}`, entry]));
    const ordered = points.map(point => byCoord.get(`${point.x},${point.y}`));
    const tiles = ordered.flatMap(entry => entry?.tile ?? []);
    const visibility = points.map((point, index) => tileVisibility(point, ordered[index]));
    respondOk(ctx.registry, conn, Op.GET_TILES, seq, { size: WORLD_SIZE, fogEnabled, tiles, visibility });
    return;
  }
  const visible = await loadFogWindow(pool, accountId, points);
  const byCoord = new Map(visible.map(tile => [`${tile.x},${tile.y}`, tile]));
  const tiles = points.flatMap(point => byCoord.get(`${point.x},${point.y}`) ?? []);
  respondOk(ctx.registry, conn, Op.GET_TILES, seq, { size: WORLD_SIZE, fogEnabled, tiles });
}
