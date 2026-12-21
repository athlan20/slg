// 道具文案（AISLG-222，v90；v108 AISLG-251 加元宝与换季保留）：账号菜单「背包 / 商店」弹窗、道具事件流文字、道具错误提示。
// 英文孪生见 copy-items-en.ts。道具可用礼金或元宝买（不自动混用），价格与堆叠上限以服务端 GET_ITEMS 为准，这里不写死数值。

export const ITEM_COPY = {
  menu: '背包 / 商店',
  title: '背包与商店',
  tabBag: '背包',
  tabShop: '商店',
  /** 余额条：礼金（换季清零） */
  balanceGift: (balance: number) => `礼金 ${balance}（换季清零）`,
  names: {
    city_order: '迁城令',
    city_order_adv: '高级迁城令',
    advisor_order: '幕僚令',
    truce_card: '免战牌',
  },
  descs: {
    city_order: '消耗 1 张，随机迁城一次。',
    city_order_adv: '消耗 1 张，指定坐标迁城一次。',
    advisor_order: '使用后 Agent 连接上限 +1，Agent 请求额度提升一档（最多计 3 张），并把所有额外连接延期 7 天；Agent 连接总数最多 10 条，到期时间最长为 28 天后。',
    truce_card: '指定自己一座城免受玩家攻击 6 小时，账号共享冷却 24 小时（NPC 与势力不受限）。',
  },
  owned: (count: number) => `拥有 ${count}`,
  /** 道具数量旁：其中元宝买的张数（换季保留） */
  paidKept: (count: number) => `其中 ${count} 张换季保留`,
  price: (price: number) => `${price} 礼金`,
  priceIngot: (price: number) => `${price} 元宝`,
  /** 付款方式（选货币的控件） */
  currencyChoice: '付款方式',
  currencyGift: '礼金',
  currencyIngot: '元宝',
  currencyNotSold: '不收此货币',
  stackMax: (max: number) => `堆叠上限 ${max}`,
  qty: '数量',
  qtyDown: '减少数量',
  qtyUp: '增加数量',
  buy: '购买',
  reasonFull: '已达堆叠上限',
  reasonGift: '礼金不足',
  reasonIngot: '元宝不足，可先充值',
  /** 背包「使用」按钮与幕僚令状态（v126，AISLG-291） */
  use: '使用',
  advisorActive: (count: number, limit: number | null, until: string) =>
    `幕僚令生效：额外 ${count} 条${limit === null ? '' : `（Agent 上限 ${limit} 条）`}，至 ${until}`,
  advisorUsed: (until: string, count: number, limit: number, extended: boolean) =>
    `${extended ? '已延期' : '已生效'}：幕僚令额外 ${count} 条（Agent 上限 ${limit} 条），至 ${until}`,
  truceCityLabel: '选择要挂牌的城池',
  truceActive: (cityName: string, until: string) => `${cityName} 免战牌生效至 ${until}`,
  truceCooldown: (until: string) => `冷却至 ${until}`,
  truceCancel: '解除',
  truceUsed: (cityName: string, until: string) => `已为「${cityName}」挂上免战牌，保护至 ${until}（不防 NPC 与势力）`,
  truceCancelled: '已提前解除免战牌（道具与冷却均不返还）',
  seasonNote: '礼金买的道具随换季清空；元宝买的道具换季保留',
  priceChanged: (price: number, currency: 'gift' | 'ingot') =>
    `价格已变为 ${price} ${currency === 'ingot' ? '元宝' : '礼金'}，请重新确认`,
  bought: (name: string, count: number, gift: number) => `已购买 ${name} × ${count}，剩余礼金 ${gift}`,
  boughtIngot: (name: string, count: number, ingot: number) => `已用元宝购买 ${name} × ${count}，剩余元宝 ${ingot}`,
  shopEmpty: '暂无可购买的道具',
  loading: '加载中…',
  errors: {
    INVALID_PARAMS: '参数不正确，请刷新后再试',
    INSUFFICIENT_GIFT: '礼金不足（每个赛季发 1000，换季清零）',
    INSUFFICIENT_INGOT: '元宝不足，可以先充值再买',
    INSUFFICIENT_ITEM: '道具数量不足',
    ITEM_STACK_FULL: '该道具已达堆叠上限，请减少数量',
    ITEM_PRICE_CHANGED: '道具单价已变化，请刷新后重新确认',
    ITEM_NOT_USABLE: '这个道具不能直接使用',
    ADVISOR_ORDER_MAX_DURATION: '幕僚令已达上限：额外连接已满、到期时间也已到 28 天，现在再用不会有变化',
    ITEM_TRUCE_ACTIVE: '当前已有生效中的免战（被动、免费主动或道具免战），无法开启免战牌',
    ITEM_TRUCE_COOLDOWN: '免战牌仍在账号共享冷却中（24 小时基准随缩放）',
    ITEM_TRUCE_INCOMING: '该城正有其他玩家的进攻或侦察部队在途，暂时不能使用免战牌',
    ITEM_TRUCE_DURABILITY: '分城城防值未满 100，暂时不能使用免战牌',
    ITEM_TRUCE_NOT_ACTIVE: '该城池没有生效中的道具免战可解除',
    fallback: '操作失败，请稍后再试',
  },
  event: {
    granted: (name: string, granted: number, requested: number) =>
      granted < requested ? `获得道具 ${name} × ${granted}（超出堆叠上限作废 ${requested - granted}）` : `获得道具 ${name} × ${granted}`,
    used: (name: string, amount: number, left: number) => `消耗道具 ${name} × ${amount}，余 ${left}`,
    bought: (name: string, count: number, cost: number) => `礼金购买 ${name} × ${count}，花费 ${cost} 礼金`,
  },
};
