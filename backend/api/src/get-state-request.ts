// GET_STATE 请求模式解析（v149，AISLG-329）：可选 cityOnly=true 只取单城，
// 缺省 / false 保持完整响应；非布尔值按 INVALID_PARAMS 拒绝。

export type GetStateMode =
  | { ok: true; cityOnly: boolean }
  | { ok: false };

/** 解析 data.cityOnly；缺省 = 完整模式，只有 true 才进入单城模式 */
export function parseGetStateMode(data: Record<string, unknown> | undefined): GetStateMode {
  const raw = data?.cityOnly;
  if (raw === undefined) {
    return { ok: true, cityOnly: false };
  }
  if (typeof raw !== 'boolean') {
    return { ok: false };
  }
  return { ok: true, cityOnly: raw };
}
