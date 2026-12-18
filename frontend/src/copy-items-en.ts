// 英文文案孪生（AISLG-222；v108 AISLG-251）：copy-items.ts 的英文版；satisfies 校验结构与函数签名一致。
import { ITEM_COPY } from './copy-items';

export const ITEM_COPY_EN = {
  menu: 'Bag / Shop',
  title: 'Bag and shop',
  tabBag: 'Bag',
  tabShop: 'Shop',
  balanceGift: (balance: number) => `Gift ${balance} (reset each season)`,
  governanceUsed: 'Governance Order activated.',
  governanceActive: (n: number) => `${n}/3 Governance Orders · ${n * 20}% of expansion losses restored · Expires (UTC+8)`,
  names: {
    governance_order: 'Governance Order',
    city_order: 'City Move Order',
    city_order_adv: 'Advanced City Move Order',
    advisor_order: 'Advisor Order',
  },
  descs: {
    governance_order: 'Restores 20% of expansion losses on non-food output, population growth and raid loot for 7 days. Up to 3 independent timers.',
    city_order: 'Uses 1 order to relocate the city once to a random spot.',
    city_order_adv: 'Uses 1 order to relocate the city once to chosen coordinates.',
    advisor_order: 'On use, the Agent connection limit +1, the Agent request quota goes up one step (at most 3 orders count), and all extra connections are extended by 7 days; at most 10 Agent connections in total, and the expiry is at most 28 days from now.',
  },
  owned: (count: number) => `Owned ${count}`,
  paidKept: (count: number) => `${count} kept across seasons`,
  price: (price: number) => `${price} gift`,
  priceIngot: (price: number) => `${price} ingots`,
  currencyChoice: 'Pay with',
  currencyGift: 'Gift',
  currencyIngot: 'Ingots',
  currencyNotSold: 'Not accepted',
  stackMax: (max: number) => `Stack limit ${max}`,
  qty: 'Qty',
  qtyDown: 'Decrease quantity',
  qtyUp: 'Increase quantity',
  buy: 'Buy',
  reasonFull: 'Stack limit reached',
  reasonGift: 'Not enough gift credits',
  reasonIngot: 'Not enough ingots. You can top up first.',
  use: 'Use',
  advisorActive: (count: number, limit: number | null, until: string) =>
    `Advisor Order active: ${count} extra${limit === null ? '' : ` (Agent limit ${limit})`}, until ${until}`,
  advisorUsed: (until: string, count: number, limit: number, extended: boolean) =>
    `${extended ? 'Extended' : 'Activated'}: ${count} extra Agent connection(s) (limit ${limit}), until ${until}`,
  seasonNote: 'Items bought with gift credits are cleared at each season change; items bought with ingots are kept',
  priceChanged: (price: number, currency: 'gift' | 'ingot') =>
    `The price is now ${price} ${currency === 'ingot' ? 'ingots' : 'gift credits'}. Please confirm again.`,
  bought: (name: string, count: number, gift: number) => `Bought ${name} × ${count}, ${gift} gift credits left`,
  boughtIngot: (name: string, count: number, ingot: number) => `Bought ${name} × ${count} with ingots, ${ingot} ingots left`,
  shopEmpty: 'Nothing to buy right now',
  loading: 'Loading…',
  errors: {
    INVALID_PARAMS: 'Invalid request. Refresh and try again.',
    INSUFFICIENT_GIFT: 'Not enough gift credits (1000 per season, reset at each season change)',
    INSUFFICIENT_INGOT: 'Not enough ingots. You can top up first.',
    INSUFFICIENT_ITEM: 'Not enough of this item',
    ITEM_STACK_FULL: 'This item is at its stack limit. Lower the quantity.',
    ITEM_PRICE_CHANGED: 'The price has changed. Refresh and confirm again.',
    GOVERNANCE_ORDER_LIMIT: '3 Governance Orders active. Wait for one to expire.',
    ITEM_NOT_USABLE: 'This item cannot be used directly.',
    ADVISOR_ORDER_MAX_DURATION: 'Advisor Order is maxed out: all extra connections are in use and the expiry is already 28 days away, so another one would change nothing.',
    fallback: 'Something went wrong. Please try again later.',
  },
  event: {
    granted: (name: string, granted: number, requested: number) =>
      granted < requested
        ? `Received ${name} × ${granted} (${requested - granted} dropped at the stack limit)`
        : `Received ${name} × ${granted}`,
    used: (name: string, amount: number, left: number) => `Used ${name} × ${amount}, ${left} left`,
    bought: (name: string, count: number, cost: number) => `Bought ${name} × ${count} for ${cost} gift credits`,
  },
} satisfies typeof ITEM_COPY;
