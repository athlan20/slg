// 主动免战动作（TRUCE，v38 AISLG-122）：每周一次免费、持续 12 小时基准随缩放；CANCEL_TRUCE（v71，AISLG-190）提前解除。
// 成功后按需查询对齐 city.shieldUntil / shieldNextAt；失败把人读错误返回给按钮处展示。
// 与 exchangeAction 同形态拆出以控制 useGameSession 行数。

import { ApiClient } from '../api/client';
import { Op } from '../api/protocol';
import { getCopy } from '../i18n/bundle';
import type { Actor } from '../types';

export interface TruceActionDeps {
  clientRef: { current: ApiClient | null };
  appendLocalEvent: (actor: Actor, text: string) => void;
  scheduleSync: () => void;
}

export function createTruceAction(deps: TruceActionDeps): {
  startTruce: () => Promise<string | null>;
  cancelTruce: () => Promise<string | null>;
  cancelCityTruce: (cityId: string) => Promise<string | null>;
} {
  const { clientRef, appendLocalEvent, scheduleSync } = deps;

  /** 开启免战：成功返回 null，失败返回人读错误（按钮旁展示） */
  const startTruce = async (): Promise<string | null> => {
    const { COPY } = getCopy();
    const client = clientRef.current;
    if (!client?.connected) {
      return COPY.session.connectFailed;
    }
    try {
      const res = await client.request(Op.TRUCE, {});
      if (res.ok) {
        const data = res.data as { shieldUntil?: string } | undefined;
        appendLocalEvent('player', COPY.truce.startedText(data?.shieldUntil ?? null));
        scheduleSync();
        return null;
      }
      const retry = res.data?.retryAfterSeconds as number | undefined;
      switch (res.error?.code) {
        case 'TRUCE_ALREADY_ACTIVE':
          return COPY.truce.errAlreadyActive;
        case 'ITEM_TRUCE_ACTIVE':
          return COPY.truce.errItemTruceActive;
        case 'TRUCE_WEEKLY_USED':
          return retry && retry > 0 ? COPY.truce.errWeeklyUsedLeft(retry) : COPY.truce.errWeeklyUsed;
        default:
          return res.error?.message ?? COPY.truce.errFallback;
      }
    } catch (err) {
      return err instanceof Error ? err.message : COPY.truce.errFallback;
    }
  };

  /** 提前解除免战（v71）：本周次数不返还；成功返回 null，失败返回人读错误 */
  const cancelTruce = async (): Promise<string | null> => {
    const { COPY } = getCopy();
    const client = clientRef.current;
    if (!client?.connected) {
      return COPY.session.connectFailed;
    }
    try {
      const res = await client.request(Op.CANCEL_TRUCE, {});
      if (res.ok) {
        appendLocalEvent('player', COPY.truce.cancelledText);
        scheduleSync();
        return null;
      }
      switch (res.error?.code) {
        case 'TRUCE_NOT_ACTIVE':
          return COPY.truce.errNotActive;
        case 'PASSIVE_TRUCE_NOT_CANCELLABLE':
          return COPY.truce.errPassive;
        default:
          return res.error?.message ?? COPY.truce.cancelFallback;
      }
    } catch (err) {
      return err instanceof Error ? err.message : COPY.truce.cancelFallback;
    }
  };

  /** 提前解除指定城池的道具免战（v158，AISLG-342）：道具与账号共享冷却不返还 */
  const cancelCityTruce = async (cityId: string): Promise<string | null> => {
    const { COPY } = getCopy();
    const client = clientRef.current;
    if (!client?.connected) {
      return COPY.session.connectFailed;
    }
    try {
      const res = await client.request(Op.CANCEL_CITY_TRUCE, { cityId });
      if (res.ok) {
        appendLocalEvent('player', COPY.truce.itemTruceCancelledText);
        scheduleSync();
        return null;
      }
      switch (res.error?.code) {
        case 'ITEM_TRUCE_NOT_ACTIVE':
          return COPY.truce.errItemTruceNotActive;
        default:
          return res.error?.message ?? COPY.truce.cancelFallback;
      }
    } catch (err) {
      return err instanceof Error ? err.message : COPY.truce.cancelFallback;
    }
  };

  return { startTruce, cancelTruce, cancelCityTruce };
}
