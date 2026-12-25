// 通商令二次确认弹窗的纯计算（AISLG-349，v168）：
// 复用 advisorOrderConfirm 的赛季剩余时间拆分，判断是否已生效、赛季是否进行中、是否允许确认使用。
// 不依赖 React / DOM / 文案，便于 node --test 直接验证。

import { computeSeasonRemain, type SeasonRemainParts } from './advisorOrderConfirm.ts';

export interface TradePermitConfirmState {
  hasSeason: boolean;
  seasonActive: boolean;
  remain: SeasonRemainParts | null;
  alreadyActive: boolean;
  canConfirm: boolean;
}

export function buildTradePermitConfirmState(input: {
  endsAt: string | null;
  now: number;
  tradePermitUntil: string | null;
  busy: boolean;
  owned: number;
}): TradePermitConfirmState {
  const remain = input.endsAt ? computeSeasonRemain(input.endsAt, input.now) : null;
  const hasSeason = remain !== null;
  const seasonActive = remain !== null && !remain.expired;
  const alreadyActive =
    input.tradePermitUntil !== null &&
    Number.isFinite(Date.parse(input.tradePermitUntil)) &&
    Date.parse(input.tradePermitUntil) > input.now;
  return {
    hasSeason,
    seasonActive,
    remain,
    alreadyActive,
    canConfirm: !input.busy && input.owned > 0 && seasonActive && !alreadyActive,
  };
}
