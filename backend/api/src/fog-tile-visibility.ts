import type { TileVisibility } from '../../common/src/batch-tiles';
import type { Coord } from '../../common/src/fog-db';
import type { TileDetailView } from '../../common/src/protocol';

/** 单格与批量共用的已裁剪地块；状态在裁剪时记录，区分无快照的已探索格与公开营地。 */
export interface ShownTileDetail {
  tile: TileDetailView;
  status: TileVisibility['status'];
  garrisonSource: TileVisibility['garrisonSource'];
}

export function liveDetail(tile: TileDetailView): ShownTileDetail {
  const garrisonSource = tile.kind === 'wilderness' ? 'live' : tile.npc ? 'scout' : 'unknown';
  return { tile, status: 'visible', garrisonSource };
}

export function tileVisibility(point: Coord, shown: ShownTileDetail | undefined): TileVisibility {
  return {
    ...point,
    status: shown?.status ?? 'hidden',
    hasTile: shown !== undefined,
    seenAt: shown?.tile.seenAt ?? null,
    scoutedAt: shown?.tile.scoutedAt ?? null,
    garrisonSource: shown?.garrisonSource ?? 'unknown',
  };
}
