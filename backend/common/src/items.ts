// 道具（AISLG-222，v90）：配置表 ITEM_DEFS 与纯规则。道具定义在代码里，不进数据库；日后调价只改 shopPrice 并重启。
// 背包的存取（发放 / 消耗 / 读取）在 items-db.ts，购买事务在 api/src/handlers-items.ts。
// 首批两种：迁城令（random 模式）与高级迁城令（pointing 模式），由 AISLG-220 的 MOVE_CITY 消耗。

/** 道具 id（新增道具：在 ITEM_IDS 与 ITEM_DEFS 各加一行） */
export const ITEM_IDS = ['city_order', 'city_order_adv', 'advisor_order', 'governance_order'] as const;
export type ItemId = (typeof ITEM_IDS)[number];

/** 道具种类（目前只有令类） */
export type ItemKind = 'order';

export interface ItemDef {
  id: ItemId;
  name: string;
  nameEn: string;
  desc: string;
  descEn: string;
  kind: ItemKind;
  /** 礼金单价；null = 不卖（只能靠任务 / 活动获得） */
  shopPrice: number | null;
  /**
   * 元宝单价（v108，AISLG-251）：独立字段，数值目前与礼金价 1:1（用户拍板），以后某个道具要分开定价
   * 时不用改结构。null = 不收元宝（只能礼金买 / 任务获得）。
   */
  ingotPrice: number | null;
  /** 每种道具的堆叠上限（发放超出的部分作废） */
  stackMax: number;
}

/**
 * 道具配置表（数值已定：AISLG-254 迁城令 30 / 高级迁城令 50，礼金价与元宝价 1:1）。
 * 测试可临时改 shopPrice 验证调价，用完还原。
 */
export const ITEM_DEFS: ItemDef[] = [
  {
    id: 'city_order',
    name: '迁城令',
    nameEn: 'City Move Order',
    desc: '消耗 1 张，随机迁城一次。',
    descEn: 'Uses 1 order to relocate the city once to a random spot.',
    kind: 'order',
    shopPrice: 30,
    ingotPrice: 30,
    stackMax: 99,
  },
  {
    id: 'city_order_adv',
    name: '高级迁城令',
    nameEn: 'Advanced City Move Order',
    desc: '消耗 1 张，指定坐标迁城一次。',
    descEn: 'Uses 1 order to relocate the city once to chosen coordinates.',
    kind: 'order',
    shopPrice: 50,
    ingotPrice: 50,
    stackMax: 99,
  },
  {
    id: 'advisor_order',
    name: '幕僚令',
    nameEn: 'Advisor Order',
    desc: '使用后 Agent 连接上限 +1，Agent 请求额度提升一档（最多计 3 张），并把所有额外连接延期 7 天；Agent 连接总数最多 10 条，到期时间最长为 28 天后。',
    descEn: 'On use, the Agent connection limit +1, the Agent request quota goes up one step (at most 3 orders count), and all extra connections are extended by 7 days; at most 10 Agent connections in total, and the expiry is at most 28 days from now.',
    kind: 'order',
    shopPrice: 100,
    ingotPrice: 100,
    stackMax: 99,
  },
  {
    id: 'governance_order',
    name: '执政令',
    nameEn: 'Governance Order',
    desc: '7天内恢复20%的扩张损失，适用于固定分城非粮产出、人口增长和账号掠夺。最多3张，独立计时。',
    descEn: 'Restores 20% of expansion losses on non-food production, population growth and raid loot for 7 days. Up to 3 independent timers.',
    kind: 'order',
    shopPrice: 100,
    ingotPrice: 100,
    stackMax: 99,
  },
];

/** 幕僚令（AISLG-291 / AISLG-292）：每张延长的有效期（真实时间，不随 time_scale 缩放：连接名额与游戏内时间无关） */
export const ADVISOR_ORDER_DURATION_MS = 7 * 24 * 3600_000;
/** 到期时间不超过「使用时刻 + 28 天」 */
export const ADVISOR_ORDER_MAX_REMAIN_MS = 28 * 24 * 3600_000;
/** 额外条数已满时，到期时刻延长不足这个值视为「没有变化」（真实时钟下到期时刻总会相差毫秒，不能靠严格相等判断已到 28 天上限） */
export const ADVISOR_ORDER_NOOP_TOLERANCE_MS = 60_000;
/** 每账号 Agent 连接总数（基础上限 + 额外名额）的封顶（AISLG-292） */
export const AGENT_CONN_TOTAL_MAX = 10;
/** 计入 Agent 请求额度的幕僚令张数上限（AISLG-318）：第 4 张起只加连接名额 */
export const ADVISOR_QUOTA_MAX = 3;

/** 基础上限为 base 时，幕僚令最多能加的额外条数 */
export function advisorExtraMax(base: number): number {
  return Math.max(0, AGENT_CONN_TOTAL_MAX - base);
}

/** 生效中的额外名额：到期时刻晚于 now 才算，数量不超过 10 − 基础上限 */
export function effectiveExtraSlots(count: number, until: Date | null, now: Date, base: number): number {
  if (!until || until.getTime() <= now.getTime()) {
    return 0;
  }
  return Math.min(Math.max(0, Math.floor(count)), advisorExtraMax(base));
}

/**
 * 生效中且计入 Agent 请求额度的幕僚令张数（AISLG-318）：到期时刻晚于 now 才算，最多 ADVISOR_QUOTA_MAX 张。
 * 与本账号实际在线的 Agent 连接数无关；额度表见 rate-limit-config.ts 的 agentRateLimitQuota。
 */
export function advisorQuotaOrders(count: number, until: Date | null, now: Date): number {
  if (!until || until.getTime() <= now.getTime()) {
    return 0;
  }
  return Math.min(Math.max(0, Math.floor(count)), ADVISOR_QUOTA_MAX);
}

/**
 * 使用一张幕僚令后的新状态（AISLG-292）：已过期（或没有）视为 count=0、until=now；
 * count = min(count+1, 10−base)；until = min(until+7 天, now+28 天)。
 * count 没有变化且 until 延长不足 1 分钟（已满额且到期时间已到上限）返回 null（拒绝使用，不消耗）。
 */
export function advisorOrderNext(
  count: number,
  until: Date | null,
  now: Date,
  base: number,
): { count: number; until: Date } | null {
  const active = until !== null && until.getTime() > now.getTime();
  const curCount = active ? Math.max(0, Math.floor(count)) : 0;
  const curUntil = active ? until.getTime() : now.getTime();
  const nextCount = Math.min(curCount + 1, advisorExtraMax(base));
  const nextUntil = Math.min(curUntil + ADVISOR_ORDER_DURATION_MS, now.getTime() + ADVISOR_ORDER_MAX_REMAIN_MS);
  if (active && nextCount === curCount && nextUntil - curUntil < ADVISOR_ORDER_NOOP_TOLERANCE_MS) {
    return null;
  }
  return { count: nextCount, until: new Date(nextUntil) };
}

/**
 * 购买时选用的货币（v108，AISLG-251）：礼金（免费，换季清零）或元宝（付费，永久保留）。
 * 不自动混用——选哪种就只扣哪种，不够就返回对应的 INSUFFICIENT_GIFT / INSUFFICIENT_INGOT。
 * 缺省 gift，保证旧客户端不受影响。
 */
export type ItemCurrency = 'gift' | 'ingot';

export const ITEM_CURRENCIES: readonly ItemCurrency[] = ['gift', 'ingot'];

export function isItemCurrency(value: unknown): value is ItemCurrency {
  return value === 'gift' || value === 'ingot';
}

/** 该货币下这个道具的单价（null = 这个货币不卖这个道具） */
export function itemPrice(def: ItemDef, currency: ItemCurrency): number | null {
  return currency === 'ingot' ? def.ingotPrice : def.shopPrice;
}

/** 在某个货币下可买的道具（null 单价的不算），按配置表顺序 */
export function shopItemDefsFor(currency: ItemCurrency): ItemDef[] {
  return ITEM_DEFS.filter((def) => itemPrice(def, currency) !== null);
}

/** 购买数量的合法范围（整数）；堆叠上限另由每种道具的 stackMax 决定 */
export const BUY_COUNT_MIN = 1;
export const BUY_COUNT_MAX = 99;

/** 消耗失败的错误码（数量不足时返回，数量与其他数据都不变） */
export const INSUFFICIENT_ITEM = 'INSUFFICIENT_ITEM' as const;

/** 是否为已定义的道具 id（未知 id 一律拒绝） */
export function isItemId(value: unknown): value is ItemId {
  return typeof value === 'string' && (ITEM_IDS as readonly string[]).includes(value);
}

/** 道具定义（未知 id 返回 null） */
export function itemDef(id: unknown): ItemDef | null {
  if (!isItemId(id)) {
    return null;
  }
  return ITEM_DEFS.find((def) => def.id === id) ?? null;
}

/** 在商店里出售的道具（shopPrice 非 null），按配置表顺序 */
export function shopItemDefs(): ItemDef[] {
  return ITEM_DEFS.filter((def) => def.shopPrice !== null);
}

/** 背包全量（每种道具都有键，缺省 0），用于 GET_ITEMS / GET_STATE 的 items 字段 */
export function emptyItems(): Record<ItemId, number> {
  const items = {} as Record<ItemId, number>;
  for (const def of ITEM_DEFS) {
    items[def.id] = 0;
  }
  return items;
}

/** 数量参数是否为正整数（发放 / 消耗 / 购买的数量校验共用） */
export function isPositiveCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}
