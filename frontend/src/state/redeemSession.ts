// 兑换码切片（v109 AISLG-253，AISLG-255 起并入充值面板）：输入原文、REDEEM_CODE（op 156）提交与结果 / 错误；
// 充值面板关闭时由界面调用 reset() 清空输入与结果。
// 码原样发送：不 trim、不转大小写、不校验格式（规范化由服务端负责，见 backend/common/src/redeem-code.ts），
// 前端只在输入为空时不提交、并限制输入长度（够带空格与横线的码，留出富余）。
// 成功响应自带全量背包与元宝余额，直接写回 useCityList（applyItems）；其他在线连接走 PUSH_ACCOUNT_STATE。
// 只有玩家连接有这个入口：网页端固定以玩家身份登录（见 useGameSession），Agent 令牌不经本界面。

import { useCallback, useMemo, useState } from 'react';
import type { ApiClient } from '../api/client';
import { Op, type ErrorCode, type RedeemCodeResponseData, type RedeemErrorDetail } from '../api/protocol';
import { redeemErrorText, redeemRewardText } from '../api/redeemText';
import { getCopy } from '../i18n/bundle';
import type { CityList } from './useCityList';
import { track } from '../analytics';

/** 输入框长度上限：16 位码带横线是 19 字符，留出空格 / 复制粘贴的富余，但不接受整段文本 */
export const REDEEM_CODE_MAX_LENGTH = 40;

export interface RedeemSession {
  /** 输入框原文（原样发给服务端） */
  code: string;
  setCode: (text: string) => void;
  busy: boolean;
  /** 成功后领到的内容（「元宝 +500、迁城令 ×2」）；失败为 null */
  result: string | null;
  /** 失败提示；成功为 null */
  error: string | null;
  submit: () => Promise<void>;
  /** 清空输入、结果与错误（充值面板关闭时调用；不碰输入中的提交） */
  reset: () => void;
  clear: () => void;
}

export interface RedeemSessionOptions {
  /** 写回背包与元宝余额（useCityList.applyItems） */
  applyItems: CityList['applyItems'];
}

export function useRedeemSession(clientRef: { current: ApiClient | null }, options: RedeemSessionOptions): RedeemSession {
  const { applyItems } = options;
  const [code, setCodeState] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const setCode = useCallback((text: string) => {
    setCodeState(text);
    // 用户开始改码：上一轮的结果 / 错误不再对应当前输入
    setError(null);
    setResult(null);
  }, []);

  const reset = useCallback(() => {
    setCodeState('');
    setError(null);
    setResult(null);
  }, []);

  const submit = useCallback(async () => {
    const { REDEEM_COPY } = getCopy();
    const client = clientRef.current;
    if (!client?.connected) {
      setError(REDEEM_COPY.errors.fallback);
      return;
    }
    // 空输入不提交（不做码的格式校验：只判空，避免把空白串当码发出去）
    if (code.trim().length === 0) {
      return;
    }
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const res = await client.request(Op.REDEEM_CODE, { code });
      if (!res.ok) {
        // AISLG-278：兑换失败（reason = 服务端错误码；没有码时给 unknown）
        track('redeem_fail', { reason: res.error?.code ?? 'unknown' });
        setError(redeemErrorText(res.error?.code as ErrorCode | undefined, res.data as RedeemErrorDetail | undefined, res.error?.message));
        return;
      }
      const data = res.data as unknown as RedeemCodeResponseData;
      applyItems({ items: data.items, ingot: data.ingot });
      // AISLG-278：兑换成功（不带上兑换码与奖励内容）
      track('redeem_ok');
      setResult(REDEEM_COPY.success(redeemRewardText(data.rewards)));
      // 成功后清空输入框，避免重复提交同一个码
      setCodeState('');
    } catch (err) {
      // 网络 / 连接异常不是服务端错误码，单独给一个固定值，便于漏斗区分
      track('redeem_fail', { reason: 'network' });
      setError(err instanceof Error ? err.message : REDEEM_COPY.errors.fallback);
    } finally {
      setBusy(false);
    }
  }, [clientRef, code, applyItems]);

  const clear = useCallback(() => {
    setCodeState('');
    setBusy(false);
    setResult(null);
    setError(null);
  }, []);

  return useMemo(
    () => ({ code, setCode, busy, result, error, submit, reset, clear }),
    [code, setCode, busy, result, error, submit, reset, clear],
  );
}