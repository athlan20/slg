// GET_MAP_OVERVIEW 请求解析（v174，AISLG-384）：可选 includeNpc=false 让小地图省略普通 NPC 城点位，
// 缺省 / true 保持完整响应；非布尔值按 INVALID_PARAMS 拒绝（同 GET_STATE.cityOnly）。

export type MapOverviewRequest =
  | { ok: true; includeNpc: boolean }
  | { ok: false };

/** 解析 data.includeNpc；缺省 = 返回普通 NPC 城，只有显式 false 才裁剪 */
export function parseMapOverviewRequest(data: Record<string, unknown> | undefined): MapOverviewRequest {
  const raw = data?.includeNpc;
  if (raw === undefined) {
    return { ok: true, includeNpc: true };
  }
  if (typeof raw !== 'boolean') {
    return { ok: false };
  }
  return { ok: true, includeNpc: raw };
}
