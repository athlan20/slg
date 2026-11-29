// 元宝事件文字（v119，AISLG-271）：`ingot_granted` 里赛季奖励那一种写成一句看得懂的话。
// detail = { reason: 'season_power_reward', seasonId, rank, amount, balance }（见 worker/src/season-ingot-reward.ts）。
// 其他 reason 返回 null 交给下一级处理：充值的入账 / 退款另有 topup_paid / topup_refunded 事件，
// 兑换码走 code_redeemed。独立成文件，mapping-world.ts 已超过单文件行数提醒线。

import type { EventView } from './protocol';
import { getCopy } from '../i18n/bundle';

/** 赛季元宝奖励事件的文字；不是这一种返回 null */
export function ingotEventText(view: EventView): string | null {
  if (view.type !== 'ingot_granted' || view.detail.reason !== 'season_power_reward') {
    return null;
  }
  const { SEASON_COPY } = getCopy();
  return SEASON_COPY.ingotRewardEvent(
    Number(view.detail.seasonId ?? 0),
    Number(view.detail.rank ?? 0),
    Number(view.detail.amount ?? 0),
  );
}