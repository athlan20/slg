// 道具协议的类型（AISLG-222，v90；v108 AISLG-251 加元宝价与换季保留数）：GET_ITEMS（op 148）与
// BUY_ITEM（op 149），推送复用 PUSH_ACCOUNT_STATE（op 2020，reason = items_changed）。
// 规则与配置见 common/src/items.ts，存取见 items-db.ts，购买事务见 api/src/handlers-items.ts。

import type { ItemCurrency, ItemId, ItemKind } from './items';
import type { ArtisanOrderDailyView } from './artisan-order';
export type { ArtisanOrderDailyView } from './artisan-order';

/** 丰收令生效对象（AISLG-364）：单城或单块野地 */
export interface HarvestOrderActiveView {
  targetType: 'city' | 'tile';
  cityId: string;
  cityName: string;
  x?: number;
  y?: number;
  until: string;
}

/** 丰收令可选城池目标 */
export interface HarvestOrderCityTargetView {
  cityId: string;
  cityName: string;
  isMain: boolean;
  until: string | null;
}

/** 丰收令可选野地目标 */
export interface HarvestOrderTileTargetView {
  x: number;
  y: number;
  terrain: string;
  level: number;
  cityId: string;
  cityName: string;
  until: string | null;
}

/** 丰收令账号级状态：每日额度 + 生效对象 + 可选目标（GET_ITEMS / GET_STATE / 推送共用） */
export interface HarvestOrderStateView {
  dailyUsed: number;
  dailyLimit: number;
  dailyRemaining: number;
  /** 下次每日额度重置时刻（ISO 8601，按游戏日） */
  resetAt: string;
  active: HarvestOrderActiveView[];
  targets: {
    cities: HarvestOrderCityTargetView[];
    tiles: HarvestOrderTileTargetView[];
  };
}

/** 道具定义（GET_ITEMS 的 catalog 项；shopPrice 为 null 表示不卖） */
export interface ItemDefView {
  id: ItemId;
  name: string;
  nameEn: string;
  desc: string;
  descEn: string;
  kind: ItemKind;
  /** 礼金单价（null = 礼金不卖） */
  shopPrice: number | null;
  /** 元宝单价（v108，AISLG-251；null = 元宝不卖） */
  ingotPrice: number | null;
  stackMax: number;
}

/** GET_ITEMS（op 148）响应：背包 + 道具目录 + 礼金余额 */
export interface GetItemsResponseData {
  itemTruceCityId?: string | null;
  itemTruceUntil?: string | null;
  itemTruceNextAt?: string | null;
  /** 每种道具的数量（每种都有键，缺省 0；**总数**，与换季保留数无关） */
  items: Record<ItemId, number>;
  /** 每种道具里有多少张是元宝买的（换季保留这么多；v108，AISLG-251） */
  paidCounts: Record<ItemId, number>;
  /** 全部道具定义；商店出售的是 shopPrice 或 ingotPrice 非 null 的项 */
  catalog: ItemDefView[];
  /** 礼金余额 */
  gift: number;
  /** 元宝余额（v108，AISLG-251；永久保留、换季不清零） */
  ingot: number;
  /** 幕僚令生效到的时刻（ISO；v126 AISLG-291；v163 AISLG-344 对齐本赛季结束时间）；null = 未生效或已过期 */
  agentSlotUntil: string | null;
  /** 幕僚令生效中的额外 Agent 连接条数（v127，AISLG-292；未生效为 0） */
  agentSlotCount: number;
  /** 账号当前的 Agent 连接上限（基础上限 + 额外条数；v127） */
  agentConnLimit: number;
  /** 通商令生效截止时刻（ISO；v168 AISLG-349，对齐本赛季结束时间）；null = 未生效或已过期 */
  tradePermitUntil: string | null;
  /** 能工巧匠令每日使用额度（AISLG-363：每账号每游戏日最多 10 张，与其它道具独立） */
  artisanOrderDaily: ArtisanOrderDailyView;
  /** 丰收令状态（v171，AISLG-364）：每日额度、生效对象与可选目标 */
  harvestOrder: HarvestOrderStateView;
}

/** BUY_ITEM（op 149）请求 */
export interface BuyItemRequestData {
  itemId: ItemId;
  /** 1..99 的整数 */
  count: number;
  /** 玩家看到的单价：必须等于所选货币的当前单价，否则 ITEM_PRICE_CHANGED */
  expectedPrice: number;
  /** 用哪种货币付（v108，AISLG-251）：'gift'（缺省，旧客户端行为不变）或 'ingot'；不自动混用 */
  currency?: ItemCurrency;
}

/** BUY_ITEM（op 149）响应 */
export interface BuyItemResponseData {
  itemId: ItemId;
  /** 本次买入数量 */
  bought: number;
  /** 购买后该道具的总数量 */
  count: number;
  /** 购买后其中元宝买的张数（换季保留；用礼金买时不变） */
  paidCount: number;
  /** 本次实际使用的货币 */
  currency: ItemCurrency;
  /** 本次单价（所选货币） */
  price: number;
  /** 本次花费（price × bought，所选货币） */
  cost: number;
  /** 购买后的礼金余额 */
  gift: number;
  /** 购买后的元宝余额（v108，AISLG-251） */
  ingot: number;
}

/** PUSH_ACCOUNT_STATE（op 2020）的道具推送载荷（reason = items_changed，发给该账号其他在线连接） */
export interface ItemsStatePushData {
  itemTruceCityId?: string | null;
  itemTruceUntil?: string | null;
  itemTruceNextAt?: string | null;
  reason: 'items_changed';
  items: Record<ItemId, number>;
  /** 每种道具里元宝买的张数（v108，AISLG-251） */
  paidCounts: Record<ItemId, number>;
  gift: number;
  /** 元宝余额（v108，AISLG-251） */
  ingot: number;
  /** 幕僚令生效到的时刻（v126 AISLG-291；v163 AISLG-344 对齐本赛季结束时间）；null = 未生效或已过期 */
  agentSlotUntil: string | null;
  /** 幕僚令生效中的额外 Agent 连接条数（v127，AISLG-292；未生效为 0） */
  agentSlotCount: number;
  /** 账号当前的 Agent 连接上限（v127） */
  agentConnLimit: number;
  /** 通商令生效截止时刻（ISO；v168 AISLG-349，对齐本赛季结束时间）；null = 未生效或已过期 */
  tradePermitUntil: string | null;
  /** 能工巧匠令每日使用额度（AISLG-363） */
  artisanOrderDaily: ArtisanOrderDailyView;
  /** 丰收令状态（v171，AISLG-364） */
  harvestOrder: HarvestOrderStateView;
}

/** USE_ITEM（op 159，v126 AISLG-291；v158 AISLG-342 支持 truce_card；v168 AISLG-349 支持 trade_permit；v170 AISLG-363 支持 artisan_order）请求 */
export interface UseItemRequestData {
  /** 使用 truce_card 或单城 harvest_order 时必填：要保护的本账号城池 UUID；artisan_order 时可选校验须等于 buildId 所属城池 */
  cityId?: string;
  /** 使用 artisan_order 时必填：要加速的在建条目 UUID（来自 GET_STATE / GET_CITIES_STATE 的 city.queue） */
  buildId?: string;
  /** 使用 harvest_order（野地模式）时必填：本账号已占领野地的坐标 */
  x?: number;
  y?: number;
  /** 支持 advisor_order / truce_card / trade_permit / artisan_order / harvest_order */
  itemId: ItemId;
}

/** USE_ITEM（op 159）响应 */
export interface UseItemResponseData {
  itemId: ItemId;
  /** 使用后该道具的总数量 */
  count: number;
  /** 使用后其中元宝买的张数 */
  paidCount: number;
  /** 幕僚令的到期时刻（ISO；v163 起固定对齐本赛季结束时间，所有额外连接共用；仅 advisor_order） */
  agentSlotUntil?: string;
  /** 使用后的额外 Agent 连接条数（v127，AISLG-292；仅 advisor_order） */
  agentSlotCount?: number;
  /** 使用前是否已在生效中（true = 在当前生效期内叠加；仅 advisor_order） */
  extended?: boolean;
  /** 使用后的 Agent 连接上限（基础上限 + agentSlotCount；仅 advisor_order） */
  agentConnLimit?: number;
  /** 通商令的到期时刻（ISO；v168 AISLG-349，对齐本赛季结束时间；仅 trade_permit） */
  tradePermitUntil?: string;
  /** 道具免战生效的城池 UUID（v158，AISLG-342；仅 truce_card） */
  cityId?: string;
  /** 道具免战截止时刻（ISO；仅 truce_card） */
  itemTruceUntil?: string | null;
  /** 下次可使用免战牌的时刻（ISO；账号共享冷却；仅 truce_card） */
  itemTruceNextAt?: string | null;
  /** 本次加速的建造条目 UUID（仅 artisan_order） */
  buildId?: string;
  /** 加速后的建造视图（仅 artisan_order；立即完成时 status=completed，连升顺延时为下一级 building） */
  build?: import('./protocol-city').BuildView;
  /** 本次加速立即完成的等级列表（仅 artisan_order；未立即完成为空数组） */
  completedLevels?: number[];
  /** 加速立即完成让出在建位后，本城排队被激活的建造列表（仅 artisan_order） */
  activatedBuilds?: import('./protocol-city').BuildView[];
  /** 使用后的能工巧匠令每日额度（仅 artisan_order） */
  artisanOrderDaily?: ArtisanOrderDailyView;
  /** 丰收令目标类型（v171，AISLG-364；仅 harvest_order） */
  targetType?: 'city' | 'tile';
  /** 丰收令野地模式的目标坐标（仅 harvest_order 且 targetType=tile） */
  x?: number;
  y?: number;
  /** 丰收令本次生效的截止时刻（ISO；同目标已有生效时在原截止上 +12 小时） */
  harvestOrderUntil?: string;
  /** 本次是否在原生效期上延长（true = 同目标叠加） */
  harvestOrderExtended?: boolean;
  /** 使用后的丰收令账号状态 */
  harvestOrder?: HarvestOrderStateView;
}
