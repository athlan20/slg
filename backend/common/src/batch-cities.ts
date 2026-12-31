// GET_CITIES_STATE（op 161，v149，AISLG-328）的请求参数校验。
// `cityIds` 省略或 null 表示查询账号全部城；显式传入时必须为 1..100 个 UUID（原始长度先限，
// 再按首次出现顺序去重）。任何非法值返回 null，由分发层整批返回 INVALID_PARAMS。
// 归属校验不在这里做：调用方必须把 id 列表与 account_id 一起作为参数查询，不能只按 id 查。
// 额度口径（v178，AISLG-401）：按实际城数 / 去重后城数严格 1:1 扣减 GET_STATE 与 total 额度。

export const MAX_CITIES_STATE_IDS = 100;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CitiesStateSelection =
  | { kind: 'all' }
  | { kind: 'ids'; ids: string[] };

export function parseCitiesStateSelection(data: Record<string, unknown> | undefined): CitiesStateSelection | null {
  const raw = data?.cityIds;
  if (raw === undefined || raw === null) {
    return { kind: 'all' };
  }
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CITIES_STATE_IDS) {
    return null;
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string' || !UUID_RE.test(entry)) {
      return null;
    }
    const normalized = entry.toLowerCase();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      ids.push(normalized);
    }
  }
  return { kind: 'ids', ids };
}
