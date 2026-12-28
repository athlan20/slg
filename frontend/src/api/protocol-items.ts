// 道具协议的类型（v90，AISLG-222；v108 AISLG-251 加元宝价与换季保留数）：GET_ITEMS（op 148）/ BUY_ITEM（op 149）；
// 推送复用 PUSH_ACCOUNT_STATE（reason = items_changed）。与后端 backend/common/src/protocol-items.ts 同构；
// 道具文案取 copy-items.ts，这里只放数据形状。

export type ItemId = 'city_order' | 'city_order_adv' | 'advisor_order' | 'truce_card' | 'trade_permit' | 'artisan_order' | 'harvest_order';

/** 丰收令生效对象（v171，AISLG-364） */
export interface HarvestOrderActiveView {
  targetType: 'city' | 'tile';
  cityId: string;
  cityName: string;
  x?: number;
  y?: number;
  until: string;
}

export interface HarvestOrderCityTargetView {
  cityId: string;
  cityName: string;
  isMain: boolean;
  until: string | null;
}

export interface HarvestOrderTileTargetView {
  x: number;
  y: number;
  terrain: string;
  level: number;
  cityId: string;
  cityName: string;
  until: string | null;
}

export interface HarvestOrderStateView {
  dailyUsed: number;
  dailyLimit: number;
  dailyRemaining: number;
  resetAt: string;
  active: HarvestOrderActiveView[];
  targets: {
    cities: HarvestOrderCityTargetView[];
    tiles: HarvestOrderTileTargetView[];
  };
}

/** 付款货币（v108，AISLG-251）：礼金（缺省，换季清零）或元宝（永久，买的道具换季保留） */
export type ItemCurrency = 'gift' | 'ingot';

export interface ItemDefView {
  id: ItemId;
  name: string;
  nameEn: string;
  desc: string;
  descEn: string;
  kind: 'order';
  /** 礼金单价；null = 礼金不卖 */
  shopPrice: number | null;
  /** 元宝单价（v108）；null = 元宝不卖 */
  ingotPrice: number | null;
  stackMax: number;
}

export type ItemCounts = Record<ItemId, number>;

/** 能工巧匠令每日使用额度（AISLG-363）：每账号每游戏日最多 10 张，与其它道具独立 */
export interface ArtisanOrderDailyView {
  used: number;
  limit: number;
  remaining: number;
  resetAt: string;
}

export interface GetItemsResponseData {
  itemTruceCityId?: string | null;
  itemTruceUntil?: string | null;
  itemTruceNextAt?: string | null;
  items: ItemCounts;
  /** 每种道具里元宝买的张数（v108；换季保留这么多） */
  paidCounts: ItemCounts;
  catalog: ItemDefView[];
  gift: number;
  /** 元宝余额（v108） */
  ingot: number;
  /** 幕僚令生效到的时刻（ISO，v126 AISLG-291；v163 AISLG-344 对齐本赛季结束时间）；null = 未生效 */
  agentSlotUntil: string | null;
  /** 幕僚令生效中的额外 Agent 连接条数（v127 AISLG-292；未生效 0） */
  agentSlotCount: number;
  /** 账号当前的 Agent 连接上限（v127） */
  agentConnLimit: number;
  /** 通商令生效截止时刻（ISO，v168 AISLG-349）；null = 未生效 */
  tradePermitUntil: string | null;
  /** 能工巧匠令每日使用额度（AISLG-363） */
  artisanOrderDaily: ArtisanOrderDailyView;
  /** 丰收令状态（v171，AISLG-364） */
  harvestOrder: HarvestOrderStateView;
}

export interface BuyItemRequestData {
  itemId: ItemId;
  count: number;
  expectedPrice: number;
  /** 缺省 gift；选元宝时显式传 'ingot'（v108） */
  currency?: ItemCurrency;
}

export interface BuyItemResponseData {
  itemId: ItemId;
  bought: number;
  count: number;
  /** 购买后其中元宝买的张数（v108） */
  paidCount: number;
  /** 本次实际使用的货币（v108） */
  currency: ItemCurrency;
  price: number;
  cost: number;
  gift: number;
  /** 购买后的元宝余额（v108） */
  ingot: number;
}

/** PUSH_ACCOUNT_STATE（reason = items_changed）载荷 */
export interface ItemsStatePushData {
  itemTruceCityId?: string | null;
  itemTruceUntil?: string | null;
  itemTruceNextAt?: string | null;
  reason: 'items_changed';
  items: ItemCounts;
  paidCounts: ItemCounts;
  gift: number;
  ingot: number;
  /** 幕僚令生效到的时刻（v126，AISLG-291）；null = 未生效 */
  agentSlotUntil: string | null;
  /** 幕僚令生效中的额外 Agent 连接条数（v127） */
  agentSlotCount: number;
  /** 账号当前的 Agent 连接上限（v127） */
  agentConnLimit: number;
  /** 通商令生效截止时刻（ISO，v168 AISLG-349）；null = 未生效 */
  tradePermitUntil: string | null;
  /** 能工巧匠令每日使用额度（AISLG-363） */
  artisanOrderDaily: ArtisanOrderDailyView;
  /** 丰收令状态（v171，AISLG-364） */
  harvestOrder: HarvestOrderStateView;
}

/** USE_ITEM（op 159，v126 AISLG-291；v158 AISLG-342；v168 AISLG-349；v170 AISLG-363 支持 artisan_order）请求 */
export interface UseItemRequestData {
  itemId: ItemId;
  cityId?: string;
  /** artisan_order 必填：在建建造条目 UUID */
  buildId?: string;
  /** 丰收令野地模式（v171） */
  x?: number;
  y?: number;
}

/** USE_ITEM（op 159，v126 AISLG-291；v158 AISLG-342；v168 AISLG-349）响应 */
export interface UseItemResponseData {
  itemId: ItemId;
  count: number;
  paidCount: number;
  agentSlotUntil?: string;
  /** 使用后的额外 Agent 连接条数（v127） */
  agentSlotCount?: number;
  /** 使用前已在生效中（true = 在当前生效期内叠加） */
  extended?: boolean;
  /** 使用后的 Agent 连接上限 */
  agentConnLimit?: number;
  /** 通商令生效截止时刻（ISO，v168 AISLG-349） */
  tradePermitUntil?: string;
  /** 道具免战生效的城池 UUID（v158，AISLG-342） */
  cityId?: string;
  /** 道具免战截止时刻（ISO） */
  itemTruceUntil?: string | null;
  /** 账号共享冷却截止时刻（ISO） */
  itemTruceNextAt?: string | null;
  /** 能工巧匠令：加速后的建造条目 UUID 与建造视图（AISLG-363） */
  buildId?: string;
  build?: import('./protocol').BuildView;
  /** 能工巧匠令：本次立即完成的等级列表与激活的排队条目 */
  completedLevels?: number[];
  activatedBuilds?: import('./protocol').BuildView[];
  /** 能工巧匠令：使用后的每日额度 */
  artisanOrderDaily?: ArtisanOrderDailyView;
  /** 丰收令目标类型与坐标（v171） */
  targetType?: 'city' | 'tile';
  x?: number;
  y?: number;
  harvestOrderUntil?: string;
  harvestOrderExtended?: boolean;
  harvestOrder?: HarvestOrderStateView;
}
