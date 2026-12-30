// 小地图的遗迹与名将处所点位（AISLG-227，v93）：只给实时视野或已探索的格；遗迹还要未领取。
// 与 fog-overview.ts 的城池点位合并（map-overview.ts 调用）。fog_enabled 关闭时不会走到这里。
import { WORLD_SIZE } from '../../common/src/world';
import { createVisionIndex, isCellExplored } from '../../common/src/fog';
import { allUnclaimedRelics, heroSitesInWindow } from '../../common/src/fog-relic-db';
import { fogOverview, type OverviewRow } from './fog-overview';
import type { FogRequest } from './fog-view';

/** 城池点位（fogOverview）+ 遗迹 / 名将处所点位，合并后统一按坐标排序一次 */
export async function fogOverviewWithSites(
  req: FogRequest,
  rows: readonly OverviewRow[],
  opts: { includeNpc?: boolean } = {},
) {
  const vision = req.vision ?? createVisionIndex(req.sources);
  const base = await fogOverview(req, rows, { sort: false, vision, includeNpc: opts.includeNpc });
  const known = (x: number, y: number): boolean => isCellExplored(req.bits, x, y) || vision.has(x, y);
  const cities = base.cities;
  for (const relic of await allUnclaimedRelics(req.client)) {
    if (known(relic.x, relic.y)) {
      cities.push([relic.x, relic.y, 'relic']);
    }
  }
  for (const site of await heroSitesInWindow(req.client, req.accountId, 0, 0, WORLD_SIZE, WORLD_SIZE)) {
    if (known(site.x, site.y)) {
      cities.push([site.x, site.y, site.claimed ? 'hero_site_claimed' : 'hero_site']);
    }
  }
  cities.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  return base;
}
