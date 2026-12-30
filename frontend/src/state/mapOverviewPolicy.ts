// 世界小地图总览的请求与轮询策略（AISLG-384）：单独放纯函数，方便单测验证展开 / 离线 / 周期刷新与请求参数。
// 网页小地图不画普通 NPC 城，显式传 includeNpc=false 让后端省略这部分点位（旧客户端 / Agent 缺省仍拿完整结果）。

/** 展开时的刷新间隔（毫秒）：城池变化（占领 / 被占）不要求秒级 */
export const OVERVIEW_REFETCH_MS = 30_000;

/** 小地图请求参数：v174 起显式省略普通 NPC 城（side=npc），保留名城 / 玩家城 / 遗迹 / 名将等点位 */
export const MAP_OVERVIEW_REQUEST = { includeNpc: false } as const;

export type MapOverviewPolling = 'clear' | 'idle' | 'poll';

/** 小地图轮询决策：离线清空点位；收起不请求；连接中且展开才拉取并按 OVERVIEW_REFETCH_MS 周期刷新 */
export function mapOverviewPolling(connected: boolean, open: boolean): MapOverviewPolling {
  if (!connected) {
    return 'clear';
  }
  if (!open) {
    return 'idle';
  }
  return 'poll';
}
