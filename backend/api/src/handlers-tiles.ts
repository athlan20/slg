import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';
import { Op } from '../../common/src/protocol';
import { WORLD_SIZE } from '../../common/src/world';
import type { Coord } from '../../common/src/fog-db';
import { getFogEnabled } from '../../common/src/fog-config';
import { loadFogTileDetails, loadFogWindow } from './fog-view';
import { respondError, respondOk } from './frames';

export async function handleGetTiles(
  ctx: HandlerContext, conn: ConnInfo, seq: number | undefined, points: Coord[] | null, detail: boolean,
): Promise<void> {
  if (!points) {
    respondError(ctx.registry, conn, Op.GET_TILES, seq, 'INVALID_PARAMS');
    return;
  }
  const fogEnabled = getFogEnabled();
  const accountId = conn.accountId as string;
  const visible = detail
    ? await loadFogTileDetails(ctx.pool, accountId, points)
    : await loadFogWindow(ctx.pool, accountId, points);
  const byCoord = new Map(visible.map(tile => [`${tile.x},${tile.y}`, tile]));
  const tiles = points.flatMap(point => byCoord.get(`${point.x},${point.y}`) ?? []);
  respondOk(ctx.registry, conn, Op.GET_TILES, seq, { size: WORLD_SIZE, fogEnabled, tiles });
}
