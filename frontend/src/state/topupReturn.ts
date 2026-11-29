// 充值付款后的回跳（v108，AISLG-251）：服务端把玩家付完款跳回的地址设为 <站点>/?topup=return。
// 应用启动时解析一次，并用 history.replaceState 把参数从地址栏抹掉（与 oauthReturn 同一做法）；再调用返回 null。
// 返回非 null 只表示「本次启动是从付款页回来的」，余额由登录后的 GET_STATE 刷新，不在这里改状态。
//
// AISLG-278：同时带回付款结果（topup_return 事件用）——优先读 ?result=（success / cancel / …），
// 没有该参数时把 ?topup=return 记为 success，其余 ?topup=<值> 原样带回（不认识的取原始值，不报错）。

/** 一次充值回跳：result 为 success / cancel 或其他原始值 */
export interface TopupReturn {
  result: string;
}

let consumed = false;

export function takeTopupReturn(): TopupReturn | null {
  if ((typeof __MAPP__ !== 'undefined' && __MAPP__) || consumed || typeof window === 'undefined') {
    return null;
  }
  consumed = true;
  const url = new URL(window.location.href);
  const marker = url.searchParams.get('topup');
  if (marker === null) {
    return null;
  }
  const explicit = url.searchParams.get('result');
  const result = explicit !== null && explicit !== '' ? explicit : marker === 'return' ? 'success' : marker;
  url.searchParams.delete('topup');
  url.searchParams.delete('result');
  const search = url.searchParams.toString();
  window.history.replaceState(null, '', `${url.pathname}${search ? `?${search}` : ''}${url.hash}`);
  return { result };
}