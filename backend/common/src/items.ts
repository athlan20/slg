// 道具（AISLG-222，v90）：配置表 ITEM_DEFS 与纯规则。道具定义在代码里，不进数据库；日后调价只改 shopPrice 并重启。
// 背包的存取（发放 / 消耗 / 读取）在 items-db.ts，购买事务在 api/src/handlers-items.ts。
// 首批两种：迁城令（random 模式）与高级迁城令（pointing 模式），由 AISLG-220 的 MOVE_CITY 消耗。

/** 道具 id（新增道具：在 ITEM_IDS 与 ITEM_DEFS 各加一行） */
export const ITEM_IDS = ['city_order', 'city_order_adv', 'advisor_order', 'truce_card', 'trade_permit', 'artisan_order', 'harvest_order'] as const;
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
    desc: '使用后 Agent 连接上限 +1，Agent 请求额度提升一档（最多计 3 张），本赛季有效，新赛季清空；Agent 连接总数最多 10 条。',
    descEn: 'On use, the Agent connection limit +1 and the Agent request quota goes up one step (at most 3 orders count). Valid for the current season only and cleared when the new season starts; at most 10 Agent connections in total.',
    kind: 'order',
    shopPrice: 500,
    ingotPrice: 500,
    stackMax: 99,
  },
  {
    id: 'truce_card',
    name: '免战牌',
    nameEn: 'City Truce Card',
    desc: '指定自己一座城免受玩家攻击 6 小时，账号共享冷却 24 小时。',
    descEn: 'Protect one of your cities from player attacks for 6 hours, with a 24-hour account-wide cooldown.',
    kind: 'order',
    shopPrice: 50,
    ingotPrice: 50,
    stackMax: 99,
  },
  {
    id: 'trade_permit',
    name: '通商令',
    nameEn: 'Trade Permit',
    desc: '使用后本赛季交易所每日成交上限 +500,000（× 全局时间缩放），同时挂单上限 +5（5 → 10 张）。本赛季有效、不可叠加，新赛季清空。',
    descEn: 'On use, increases Market daily trade limit by +500,000 (× global time scale) and max open orders by +5 (5 → 10). Valid for the current season only, non-stackable, and cleared when the new season starts.',
    kind: 'order',
    shopPrice: 150,
    ingotPrice: 150,
    stackMax: 99,
  },
  {
    id: 'artisan_order',
    name: '能工巧匠令',
    nameEn: 'Artisan Order',
    desc: '消耗 1 张，令自己主城 / 分城一座在建的农田、伐木场、采石场、铁矿或官府缩短 30 分钟实际剩余施工时间；新建与升级均可用，连续升级剩余时间顺延至同一建筑后续等级。仅对正在施工的任务使用（排队中 / 已完成 / 城墙等其它建筑不可用）。每账号每游戏日最多成功使用 10 张（与其它道具独立计数），礼金购买 / 任务发放部分换季清空，元宝购买部分跨季保留。',
    descEn: 'Uses 1 order to shorten an active construction or upgrade of your Farm, Lumber Mill, Quarry, Iron Mine or Government in your main or branch city by 30 minutes of actual remaining time. Works for new builds and upgrades; leftover reduction carries over to later levels of the same continuous upgrade. Only active construction tasks qualify (queued, completed, walls and other buildings are rejected). At most 10 successful uses per account per game day (counted separately from other items). Gift-bought or quest-granted copies are cleared at season reset; ingot-bought copies are kept.',
    kind: 'order',
    shopPrice: 10,
    ingotPrice: 10,
    stackMax: 99,
  },
  {
    id: 'harvest_order',
    name: '丰收令',
    nameEn: 'Harvest Order',
    desc: '指定自己一座城或一块已占领野地，对应产出翻倍 12 小时。城池仅农田/伐木场/采石场/铁矿/官府建筑产量翻倍（含金币）；野地仅该地占领收益与驻军采集翻倍（储量与扣减不变）。同目标再用延长 12 小时，不同目标可同时生效；每账号每日最多使用 10 张（按游戏日）。',
    descEn: 'Target one of your cities or one occupied wilderness tile to double its matching output for 12 hours. City mode doubles farm/lumber mill/quarry/iron mine/government building output only (including gold); wilderness mode doubles only that tile\'s occupation income and garrison gathering (reserve cap, drain and recovery unchanged). Reusing on the same target adds 12 hours; different targets can run together; at most 10 uses per account per game day.',
    kind: 'order',
    shopPrice: 50,
    ingotPrice: 50,
    stackMax: 99,
  },
];

/** 幕僚令（AISLG-344）：本赛季有效，新赛季清空；每账号 Agent 连接总数（基础上限 + 额外名额）的封顶 */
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
 * 使用一张幕僚令后的新状态（AISLG-344）：本赛季有效，新赛季清空。
 * 无进行中赛季或本赛季已结束（seasonEndAt 为空或 ≤ now）返回 null（拒绝使用，不消耗）；
 * 已过期（或没有）视为 count = 0；额外连接数达到上限（10 − base）返回 null（拒绝使用，不消耗）；
 * 否则 count = min(curCount + 1, 10 − base)，until 固定对齐到 seasonEndAt。
 */
export function advisorOrderNext(
  count: number,
  until: Date | null,
  now: Date,
  base: number,
  seasonEndAt: Date | null,
): { count: number; until: Date } | null {
  if (!seasonEndAt || seasonEndAt.getTime() <= now.getTime()) {
    return null;
  }
  const active = until !== null && until.getTime() > now.getTime();
  const curCount = active ? Math.max(0, Math.floor(count)) : 0;
  const maxExtra = advisorExtraMax(base);
  if (curCount >= maxExtra) {
    return null;
  }
  return { count: Math.min(curCount + 1, maxExtra), until: new Date(seasonEndAt.getTime()) };
}

/** 通商令是否生效中（AISLG-349，v168）：到期时刻晚于 now 才算 */
export function isTradePermitActive(until: Date | null, now: Date): boolean {
  return until !== null && until.getTime() > now.getTime();
}

/**
 * 使用一张通商令后的判定（AISLG-349，v168）：本赛季有效、不可叠加、新赛季清空。
 * - 若已在生效中（until > now），拒绝（reason: 'already_active'）；
 * - 若无进行中赛季或本赛季已结束（seasonEndAt 为空或 ≤ now），拒绝（reason: 'season_ended'）；
 * - 否则生效至 seasonEndAt。
 */
export function tradePermitNext(
  until: Date | null,
  now: Date,
  seasonEndAt: Date | null,
): { ok: true; until: Date } | { ok: false; reason: 'already_active' | 'season_ended' } {
  if (isTradePermitActive(until, now)) {
    return { ok: false, reason: 'already_active' };
  }
  if (!seasonEndAt || seasonEndAt.getTime() <= now.getTime()) {
    return { ok: false, reason: 'season_ended' };
  }
  return { ok: true, until: new Date(seasonEndAt.getTime()) };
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
