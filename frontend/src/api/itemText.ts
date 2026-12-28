// 道具文字（AISLG-222，v90）：道具事件流（item_granted / item_used / item_bought）与购买 / 消耗的错误提示。
// 文案取 ITEM_COPY（按界面语言），道具名取 ITEM_COPY.names；未知道具 id 原样显示。

import type { EventView, ErrorCode } from './protocol';
import { getCopy } from '../i18n/bundle';
import { getLang } from '../i18n/lang';

/** 幕僚令到期时刻的显示文字（v126，AISLG-291）：与战场时间一致按东八区、精确到分钟 */
export function formatAdvisorUntil(iso: string): string {
  return new Date(iso).toLocaleString(getLang() === 'en' ? 'en-US' : 'zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function itemName(itemId: unknown): string {
  const { names } = getCopy().ITEM_COPY;
  const key = String(itemId ?? '') as keyof typeof names;
  return names[key] ?? String(itemId ?? '');
}

/** 道具事件的文字；其他类型返回 null，交给 mapping-world 的下一级处理 */
export function itemEventText(view: EventView): string | null {
  const { event } = getCopy().ITEM_COPY;
  const detail = view.detail;
  switch (view.type) {
    case 'item_granted':
      return event.granted(itemName(detail.itemId), Number(detail.granted ?? 0), Number(detail.requested ?? 0));
    case 'item_used':
      return event.used(itemName(detail.itemId), Number(detail.amount ?? 0), Number(detail.left ?? 0));
    case 'item_bought':
      return event.bought(itemName(detail.itemId), Number(detail.count ?? 0), Number(detail.cost ?? 0));
    default:
      return null;
  }
}

/** 道具协议的错误码 → 提示（v108 加 INSUFFICIENT_INGOT；ITEM_PRICE_CHANGED / ITEM_STACK_FULL 的数据由调用方另行处理） */
export function itemErrorText(code: ErrorCode | undefined, message: string | undefined): string {
  const { errors } = getCopy().ITEM_COPY;
  switch (code) {
    case 'INVALID_PARAMS':
      return errors.INVALID_PARAMS;
    case 'INSUFFICIENT_GIFT':
      return errors.INSUFFICIENT_GIFT;
    case 'INSUFFICIENT_INGOT':
      return errors.INSUFFICIENT_INGOT;
    case 'INSUFFICIENT_ITEM':
      return errors.INSUFFICIENT_ITEM;
    case 'ITEM_STACK_FULL':
      return errors.ITEM_STACK_FULL;
    case 'ITEM_PRICE_CHANGED':
      return errors.ITEM_PRICE_CHANGED;
    case 'ITEM_NOT_USABLE':
      return errors.ITEM_NOT_USABLE;
    case 'ADVISOR_ORDER_MAX_DURATION':
      return errors.ADVISOR_ORDER_MAX_DURATION;
    case 'TRADE_PERMIT_ACTIVE':
      return errors.TRADE_PERMIT_ACTIVE;
    case 'TRADE_PERMIT_NO_SEASON':
      return errors.TRADE_PERMIT_NO_SEASON;
    case 'ITEM_TRUCE_ACTIVE':
      return errors.ITEM_TRUCE_ACTIVE;
    case 'ITEM_TRUCE_COOLDOWN':
      return errors.ITEM_TRUCE_COOLDOWN;
    case 'ITEM_TRUCE_INCOMING':
      return errors.ITEM_TRUCE_INCOMING;
    case 'ITEM_TRUCE_DURABILITY':
      return errors.ITEM_TRUCE_DURABILITY;
    case 'ITEM_TRUCE_NOT_ACTIVE':
      return errors.ITEM_TRUCE_NOT_ACTIVE;
    case 'ARTISAN_ORDER_TARGET_INVALID':
      return errors.ARTISAN_ORDER_TARGET_INVALID;
    case 'ARTISAN_ORDER_TARGET_NOT_ACTIVE':
      return errors.ARTISAN_ORDER_TARGET_NOT_ACTIVE;
    case 'ARTISAN_ORDER_DAILY_LIMIT':
      return errors.ARTISAN_ORDER_DAILY_LIMIT;
    case 'HARVEST_ORDER_DAILY_LIMIT':
      return errors.HARVEST_ORDER_DAILY_LIMIT;
    case 'HARVEST_ORDER_TARGET_INVALID':
      return errors.HARVEST_ORDER_TARGET_INVALID;
    default:
      return message || errors.fallback;
  }
}
