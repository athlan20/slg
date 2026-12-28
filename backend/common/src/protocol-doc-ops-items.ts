// 道具协议的对外文档（GET_ITEMS op 148 / BUY_ITEM op 149，v90，AISLG-222；v108 AISLG-251 加元宝支付；USE_ITEM op 159，v126，AISLG-291）。
// 数值与道具定义引用 common/src/items.ts 的真实常量，不在这里手抄。

import { Op } from './protocol';
import type { FieldDoc, RequestOpDoc } from './protocol-doc';
import { BUILD_VIEW } from './protocol-doc-shared';
import { ITEM_DEFS, BUY_COUNT_MAX, AGENT_CONN_TOTAL_MAX, ADVISOR_QUOTA_MAX } from './items';
import { ARTISAN_ORDER_DAILY_LIMIT, ARTISAN_ORDER_REDUCE_MS } from './artisan-order';
import { HARVEST_ORDER_DAILY_LIMIT, HARVEST_ORDER_DURATION_MS } from './harvest-order';
import { AGENT_QUOTA_PER_ORDER, RATE_LIMIT_QUOTAS } from './rate-limit-config';

const SHOP_LINES = ITEM_DEFS.filter((def) => def.shopPrice !== null)
  .map(
    (def) =>
      `${def.name}（${def.id}，礼金 ${def.shopPrice} / 元宝 ${def.ingotPrice ?? '不卖'}，堆叠上限 ${def.stackMax}）`,
  )
  .join('；');

/** GET_ITEMS 示例的 catalog：直接取 ITEM_DEFS，改道具数值 / 文案时文档不会漂 */
const CATALOG_EXAMPLE = ITEM_DEFS.map((def) => ({
  id: def.id,
  name: def.name,
  nameEn: def.nameEn,
  desc: def.desc,
  descEn: def.descEn,
  kind: def.kind,
  shopPrice: def.shopPrice,
  ingotPrice: def.ingotPrice,
  stackMax: def.stackMax,
}));

/** GET_STATE 的道具字段（接入 protocol-doc-ops.ts 的 REQUEST_GET_STATE.dataFields） */
export const ITEMS_STATE_FIELDS: FieldDoc[] = [
  {
    name: 'items',
    type: 'object',
    desc: '（v90，AISLG-222）账号道具背包：{ [itemId]: count }，每种已定义道具都有键（缺省 0）。与 GET_ITEMS 的 items 同口径，count 是**总数**。v108（AISLG-251）：元宝买的道具换季保留，保留多少见 paidCounts（每种道具里元宝买的张数）。',
  },
  {
    name: 'agentSlotUntil',
    type: 'string | null',
    desc: '（v126 AISLG-291；v163 AISLG-344）幕僚令生效到的时刻（ISO 时间，固定对齐本赛季结束时间，新赛季清空）：此前账号的额外 Agent 连接名额有效，所有额外连接共用这个到期时刻；null = 未生效或已过期。与 GET_ITEMS 的 agentSlotUntil 同口径。',
  },
  { name: 'agentSlotCount', type: 'number', desc: '（v127，AISLG-292；v144）幕僚令生效中的额外 Agent 连接条数（未生效为 0）。其中前 3 张同时提升 Agent 请求额度（见「按账号限速」）。与 GET_ITEMS 的 agentSlotCount 同口径。' },
  { name: 'agentConnLimit', type: 'number', desc: '（v127）账号当前的 Agent 连接上限 = 基础上限（默认 3）+ agentSlotCount。' },
  { name: 'tradePermitUntil', type: 'string | null', desc: '（v168，AISLG-349）通商令生效截止时刻（ISO 时间，固定对齐本赛季结束时间，新赛季清空）；null = 未生效或已过期。与 GET_ITEMS / GET_MARKET limits 的 tradePermitUntil 同口径。' },
  { name: 'artisanOrderDaily', type: 'object', desc: `（v170，AISLG-363）能工巧匠令今日使用额度：{ used 今日已成功使用张数, limit 每日上限 ${ARTISAN_ORDER_DAILY_LIMIT}, remaining 剩余可用张数, resetAt 下一个游戏日额度重置时刻（ISO 8601，东八区自然日 / 随全局时间缩放） }。每账号每游戏日最多成功使用 ${ARTISAN_ORDER_DAILY_LIMIT} 张，与其它道具独立计数。与 GET_ITEMS / GET_DAILY 的 artisanOrderDaily 同口径。` },
  { name: 'harvestOrder', type: 'object', desc: '（v171，AISLG-364）丰收令账号级状态：{ dailyUsed 今日已成功使用张数, dailyLimit 每游戏日上限（10）, dailyRemaining 今日剩余可用张数, resetAt 每日额度重置时刻（ISO 8601，按游戏日）, active[] 生效中的目标（{ targetType: city|tile, cityId, cityName, x?, y?, until ISO }）, targets: { cities[]（{ cityId, cityName, isMain, until }）, tiles[]（{ x, y, terrain, level, cityId, cityName, until }） } }。与 GET_ITEMS 的 harvestOrder 同口径；cityOnly 模式不下发。' },
];

export const REQUEST_GET_ITEMS: RequestOpDoc = {
  kind: 'request',
  name: 'GET_ITEMS',
  title: '查询道具背包、道具目录与礼金余额（v90，AISLG-222）',
  preAuth: false,
  summary: `返回账号的道具背包 items（每种道具的总数）、每种道具里元宝买的张数 paidCounts（= 换季后保留的数量）、全部道具定义 catalog（名称、说明、礼金单价 shopPrice、元宝单价 ingotPrice，null 表示该货币不卖，堆叠上限 stackMax）、礼金余额 gift、元宝余额 ingot 与能工巧匠令今日额度 artisanOrderDaily。商店出售的是 shopPrice 或 ingotPrice 非 null 的道具：${SHOP_LINES}。礼金是每季免费发的，换季清零、礼金买的道具也换季作废；元宝是付费货币，永久保留、元宝买的道具换季保留（paidCounts）。能工巧匠令（v170，AISLG-363）礼金 / 元宝单价均为 10、堆叠上限 99；每日任务「每日登录」免费发 1 张；每账号每游戏日最多成功使用 ${ARTISAN_ORDER_DAILY_LIMIT} 张，与其它道具独立计数。v171 新增可购买 / 可使用的丰收令（harvest_order，50 礼金 / 50 元宝）：规则、每日剩余次数、生效对象与可选目标见 harvestOrder。`,
  requestFields: [],
  dataFields: [
    { name: 'items', type: 'object', desc: '背包：{ [itemId]: count }，每种已定义道具都有键（缺省 0）。count 是**总数**（免费 + 元宝买的）。' },
    { name: 'paidCounts', type: 'object', desc: '（v108）{ [itemId]: paidCount }：每种道具里元宝买的张数，换季后只剩这么多（免费的那部分换季作废）。' },
    { name: 'catalog', type: 'object[]', desc: '道具定义：id、name、nameEn、desc、descEn、kind（目前只有 order）、shopPrice（礼金单价，null = 礼金不卖）、ingotPrice（元宝单价，null = 元宝不卖；目前与礼金价 1:1）、stackMax（堆叠上限，按 count 总数算）。' },
    { name: 'gift', type: 'number', desc: '礼金余额（见 GET_STATE 的 gift）。' },
    { name: 'ingot', type: 'number', desc: '元宝余额（v108；见 GET_STATE 的 ingot，永久保留、换季不清零）。' },
    { name: 'agentSlotUntil', type: 'string | null', desc: '（v126；v163）幕僚令生效到的时刻（ISO 时间，固定对齐本赛季结束时间，所有额外连接共用）；null = 未生效或已过期。' },
    { name: 'agentSlotCount', type: 'number', desc: '（v127，AISLG-292；v144）幕僚令生效中的额外 Agent 连接条数；未生效为 0。前 3 张同时提升 Agent 请求额度。' },
    { name: 'agentConnLimit', type: 'number', desc: '（v127）账号当前的 Agent 连接上限 = 基础上限（默认 3）+ agentSlotCount。' },
    { name: 'tradePermitUntil', type: 'string | null', desc: '（v168，AISLG-349）通商令生效截止时刻（ISO 时间，固定对齐本赛季结束时间，新赛季清空）；null = 未生效或已过期。' },
    { name: 'artisanOrderDaily', type: 'object', desc: `（v170，AISLG-363）能工巧匠令今日使用额度：{ used, limit（${ARTISAN_ORDER_DAILY_LIMIT}）, remaining, resetAt（ISO 8601） }。与 GET_STATE / GET_DAILY 的 artisanOrderDaily 同口径。` },
    { name: 'itemTruceCityId', type: 'string | null', desc: '（v158，AISLG-342）当前免战牌保护的本账号城池 UUID；未生效或城池已失守为 null。' },
    { name: 'itemTruceUntil', type: 'string | null', desc: '（v158，AISLG-342）当前免战牌到期时刻（ISO 8601）；未生效或城池已失守为 null。' },
    { name: 'itemTruceNextAt', type: 'string | null', desc: '（v158，AISLG-342）下次可使用免战牌的时刻（ISO 8601，账号共享 24 小时冷却基准随缩放）；可用时为 null。' },
    { name: 'harvestOrder', type: 'object', desc: '（v171，AISLG-364）丰收令账号级状态：{ dailyUsed, dailyLimit（10）, dailyRemaining, resetAt, active[]（{ targetType: city|tile, cityId, cityName, x?, y?, until }）, targets: { cities[]（{ cityId, cityName, isMain, until }）, tiles[]（{ x, y, terrain, level, cityId, cityName, until }） } }。展示规则、剩余次数与可选目标用。' },
  ],
  errors: [],
  examples: [
    {
      caption: '查询背包与商店目录',
      request: { op: Op.GET_ITEMS, seq: 61, data: {} },
      responses: [
        {
          op: Op.GET_ITEMS,
          seq: 61,
          ok: true,
          data: {
            items: { city_order: 2, city_order_adv: 0, advisor_order: 1, truce_card: 1, trade_permit: 0, artisan_order: 2, harvest_order: 2 },
            paidCounts: { city_order: 1, city_order_adv: 0, advisor_order: 0, truce_card: 0, trade_permit: 0, artisan_order: 1, harvest_order: 1 },
            catalog: [
              ...CATALOG_EXAMPLE,
            ],
            gift: 600,
            ingot: 1000,
            agentSlotUntil: null,
            agentSlotCount: 0,
            agentConnLimit: 3,
            tradePermitUntil: null,
            itemTruceCityId: null,
            itemTruceUntil: null,
            itemTruceNextAt: null,
            artisanOrderDaily: { used: 0, limit: 10, remaining: 10, resetAt: '2026-10-04T16:00:00.000Z' },
            harvestOrder: {
              dailyUsed: 1,
              dailyLimit: 10,
              dailyRemaining: 9,
              resetAt: '2026-10-08T16:00:00.000Z',
              active: [{ targetType: 'city', cityId: '1a2b3c4d-0000-4000-8000-000000000001', cityName: '主城', until: '2026-10-07T22:00:00.000Z' }],
              targets: {
                cities: [{ cityId: '1a2b3c4d-0000-4000-8000-000000000001', cityName: '主城', isMain: true, until: '2026-10-07T22:00:00.000Z' }],
                tiles: [],
              },
            },
          },
        },
      ],
    },
  ],
  agentNote: '买道具前先用本协议看 shopPrice 与 gift，BUY_ITEM 必须带上你看到的单价（expectedPrice）。',
};

export const REQUEST_BUY_ITEM: RequestOpDoc = {
  kind: 'request',
  name: 'BUY_ITEM',
  title: '购买道具（礼金或元宝；v90，AISLG-222；v108 加元宝）',
  preAuth: false,
  summary: `用礼金或元宝购买道具（currency 选一种，**不自动混用**）：所选货币按 单价 × 数量 扣除，道具数量按数量增加，写事件 item_bought。校验顺序：currency 只能是 gift / ingot（缺省 gift，旧客户端行为不变；非法值 → INVALID_PARAMS）→ itemId 必须在目录里且所选货币可卖（未知或该货币单价为 null → INVALID_PARAMS）→ count 为 1..${BUY_COUNT_MAX} 的整数 → expectedPrice 必填（缺失或非整数 → INVALID_PARAMS）→ expectedPrice 必须等于所选货币的当前单价（不等 → ITEM_PRICE_CHANGED，附当前 price 与 currency，不扣不改，客户端刷新目录后让玩家重新确认，不自动重试）→ 购买后不超过 stackMax（按 count 总数算，超出 → ITEM_STACK_FULL，附 stackMax / have / canBuy）→ 余额不足（礼金 → INSUFFICIENT_GIFT；元宝 → INSUFFICIENT_INGOT，均附 balance / cost）。全部在一个事务里，任何一步失败都不扣货币、不加道具。用元宝买时该道具的 paidCount 同步增加（换季保留这些张），用礼金买只增加 count（换季作废）。成功后向该账号其他在线连接推送 PUSH_ACCOUNT_STATE（reason = items_changed）。已买到的道具不因调价而补差价或退款。`,
  requestFields: [
    { name: 'itemId', type: 'string', desc: '必填。道具 id（见 GET_ITEMS 的 catalog）。' },
    { name: 'count', type: 'number', desc: `必填。购买数量，1..${BUY_COUNT_MAX} 的整数。购买后不能超过该道具的堆叠上限（按总数）。` },
    { name: 'expectedPrice', type: 'number', desc: '必填。你看到的单价（**所选货币**的单价），必须等于当前 shopPrice / ingotPrice；不一致返回 ITEM_PRICE_CHANGED。' },
    { name: 'currency', type: 'string', desc: "（v108）可选。付款货币：'gift'（礼金，缺省）或 'ingot'（元宝）。只扣所选的那种，另一种不够不影响。" },
  ],
  dataFields: [
    { name: 'itemId', type: 'string', desc: '购买的道具 id。' },
    { name: 'bought', type: 'number', desc: '本次买入数量。' },
    { name: 'count', type: 'number', desc: '购买后该道具的总数量。' },
    { name: 'paidCount', type: 'number', desc: '（v108）购买后该道具里元宝买的张数（换季保留）。' },
    { name: 'currency', type: 'string', desc: '本次实际使用的货币（gift / ingot）。' },
    { name: 'price', type: 'number', desc: '本次单价（所选货币）。' },
    { name: 'cost', type: 'number', desc: '本次花费（price × bought，所选货币）。' },
    { name: 'gift', type: 'number', desc: '购买后的礼金余额。' },
    { name: 'ingot', type: 'number', desc: '购买后的元宝余额（v108）。' },
  ],
  errors: ['INVALID_PARAMS', 'ITEM_PRICE_CHANGED', 'ITEM_STACK_FULL', 'INSUFFICIENT_GIFT', 'INSUFFICIENT_INGOT'],
  examples: [
    {
      caption: '买 2 张迁城令（单价 30）',
      request: { op: Op.BUY_ITEM, seq: 62, data: { itemId: 'city_order', count: 2, expectedPrice: 30 } },
      responses: [
        {
          op: Op.BUY_ITEM,
          seq: 62,
          ok: true,
          data: { itemId: 'city_order', bought: 2, count: 4, paidCount: 0, currency: 'gift', price: 30, cost: 60, gift: 940, ingot: 1000 },
        },
      ],
    },
    {
      caption: '用元宝买 1 张高级迁城令（1000 → 950）',
      request: { op: Op.BUY_ITEM, seq: 64, data: { itemId: 'city_order_adv', count: 1, expectedPrice: 50, currency: 'ingot' } },
      responses: [
        {
          op: Op.BUY_ITEM,
          seq: 64,
          ok: true,
          data: { itemId: 'city_order_adv', bought: 1, count: 1, paidCount: 1, currency: 'ingot', price: 50, cost: 50, gift: 900, ingot: 950 },
        },
      ],
    },
    {
      caption: '元宝不够：INSUFFICIENT_INGOT（余额与背包都不变）',
      request: { op: Op.BUY_ITEM, seq: 65, data: { itemId: 'city_order_adv', count: 1, expectedPrice: 50, currency: 'ingot' } },
      responses: [
        {
          op: Op.BUY_ITEM,
          seq: 65,
          ok: false,
          error: { code: 'INSUFFICIENT_INGOT', message: '元宝不足以支付这次购买' },
          data: { balance: 0, cost: 50, currency: 'ingot' },
        },
      ],
    },
    {
      caption: '单价已变（客户端还拿着调价前的旧价 50）：返回当前单价，不扣不改',
      request: { op: Op.BUY_ITEM, seq: 63, data: { itemId: 'city_order', count: 1, expectedPrice: 50 } },
      responses: [
        {
          op: Op.BUY_ITEM,
          seq: 63,
          ok: false,
          error: { code: 'ITEM_PRICE_CHANGED', message: '道具单价已变化，请刷新后重新确认' },
          data: { price: 30 },
        },
      ],
    },
  ],
  agentNote:
    '只在玩家明确要买时调用。收到 ITEM_PRICE_CHANGED 时先 GET_ITEMS 刷新目录，把新单价告诉玩家，等他确认后再带新单价重发，不要用旧价自动重试。玩家没说用哪种货币时按礼金（不带 currency）；元宝是玩家真金白银充的，不要擅自用元宝付款——要问过玩家。元宝不够时提示玩家自己在道具商店页点「充值」（Agent 无权发起充值）。',
};

export const REQUEST_USE_ITEM: RequestOpDoc = {
  kind: 'request',
  name: 'USE_ITEM',
  title: '使用道具（幕僚令 / 免战牌 / 通商令 / 能工巧匠令 / 丰收令；v126 AISLG-291；v158 AISLG-342；v163 AISLG-344；v168 AISLG-349；v170 AISLG-363；v171 AISLG-364）',
  preAuth: false,
  summary: `使用 1 张背包里的道具。目前支持 advisor_order（幕僚令）、truce_card（免战牌）、trade_permit（通商令）、artisan_order（能工巧匠令）与 harvest_order（丰收令）：\n\n1) **advisor_order（幕僚令）**：账号的额外 Agent 连接名额 +1（见 LOGIN 的 Agent 连接上限说明），有效期**固定对齐当前活跃赛季的结束时间（end_at），新赛季换季清空**（v163，AISLG-344；不再按每张延期 7 天，也不再设 28 天上限）。所有额外连接共用同一个到期时刻；已过期（或没有）时先视为额外 0 条；之后额外条数 = min(原条数 + 1, ${AGENT_CONN_TOTAL_MAX} − 基础上限)，Agent 连接总数最多 ${AGENT_CONN_TOTAL_MAX} 条。若额外条数已满（总数达 ${AGENT_CONN_TOTAL_MAX} 条）或当前无进行中赛季 / 本赛季已结束，则拒绝（ADVISOR_ORDER_MAX_DURATION，不消耗，data.reason 为 slot_full 或 season_ended）。换季时清空所有账号已生效的幕僚令（agent_slot_count = 0、agent_slot_until = NULL，API 请求额度缓存同步失效）；若在线 Agent 数超过上限，服务端在 1 分钟内关掉登录最早的那条（close code 4004，同 v124，不要自动重连）。背包里未使用的幕僚令仍沿用元宝购买保留、礼金购买清空的规则。成功后向该账号其他在线连接推送 PUSH_ACCOUNT_STATE（reason = items_changed，带 agentSlotUntil / agentSlotCount / agentConnLimit）。v144（AISLG-318）：生效中的幕僚令还提升 Agent 的每分钟请求额度——第 1～3 张每张加 GET_STATE ${AGENT_QUOTA_PER_ORDER.perOp[10]} / GET_WORLD_MAP ${AGENT_QUOTA_PER_ORDER.perOp[30]} / GET_TILE ${AGENT_QUOTA_PER_ORDER.perOp[31]}、合计 +${AGENT_QUOTA_PER_ORDER.total}（基础 ${RATE_LIMIT_QUOTAS.agent.total} → ${RATE_LIMIT_QUOTAS.agent.total + AGENT_QUOTA_PER_ORDER.total} / ${RATE_LIMIT_QUOTAS.agent.total + 2 * AGENT_QUOTA_PER_ORDER.total} / ${RATE_LIMIT_QUOTAS.agent.total + 3 * AGENT_QUOTA_PER_ORDER.total}），第 ${ADVISOR_QUOTA_MAX + 1} 张起只加连接名额；最多计 ${ADVISOR_QUOTA_MAX} 张，与在线 Agent 连接数无关。\n\n2) **truce_card（免战牌，v158 AISLG-342）**：必填 data.cityId（本账号城池 UUID）。消耗 1 张，令该城进入单城道具免战 6 小时（基准，随 timeScale 缩放），并触发账号共享 24 小时冷却（基准，随缩放）。保护期内其他玩家不能掠夺 / 占领 / 侦察该城，也不能对该城施进攻类计谋（Worker 到达时亦会复核并返程）；**NPC 袭击与五方势力不受道具免战限制**。受保护城池不能发起针对其他玩家的进攻 / 侦察 / 调兵 / 运输 / 协防（打无主野地 / NPC 不受限；同账号其他城池不受限）。使用前校验：目标城已有被动/免费/道具免战 → ITEM_TRUCE_ACTIVE；账号共享冷却中 → ITEM_TRUCE_COOLDOWN；目标城有在途玩家进攻/侦察 → ITEM_TRUCE_INCOMING；分城城防未满 100 → ITEM_TRUCE_DURABILITY；库存不足 → INSUFFICIENT_ITEM。可用 CANCEL_CITY_TRUCE（op 162）提前解除（道具与冷却均不返还）。\n\n3) **trade_permit（通商令，v168 AISLG-349）**：本赛季有效、**不可叠加**、新赛季清空。消耗 1 张（优先扣礼金购买的免费部分），将 tradePermitUntil 设为当前活跃赛季的 end_at；生效期间交易所每日成交上限额外 +500,000 × 全局时间缩放、同时挂单上限 +5（5 → 10 张）。若本赛季已生效则拒绝（TRADE_PERMIT_ACTIVE，不消耗）；若无进行中赛季或本赛季已结束则拒绝（TRADE_PERMIT_NO_SEASON，不消耗）。换季重置清空所有账号的 trade_permit_until = NULL（背包未用道具仍按元宝保留、礼金清空处理）。成功后推送 PUSH_ACCOUNT_STATE（reason = items_changed，带 tradePermitUntil）。\n\n4) **artisan_order（能工巧匠令，v170 AISLG-363）**：必填 data.buildId（自己主城 / 分城在建建造条目的 UUID；可选 data.cityId 校验归属）。消耗 1 张，令该条目缩短 ${Math.round(ARTISAN_ORDER_REDUCE_MS / 60000)} 分钟**实际剩余施工时间**：仅支持自己的农田、伐木场、采石场、铁矿与官府；新建与升级均可用（无等级门槛），保留原有资源成本与升级条件；仅对 status=building 且 dueAt 未到的在建任务生效（城墙等其它建筑返回 ARTISAN_ORDER_TARGET_INVALID；仅排队 / 已完成 / 已取消 / 已到期返回 ARTISAN_ORDER_TARGET_NOT_ACTIVE，均不扣道具不占次数）。剩余超过 30 分钟时 dueAt 直接前移 30 分钟；剩余不足 30 分钟时当前级立即完成（立即结算产量、写入建筑等级、触发完成事件并按现有规则激活该城排队下一条），剩余加速时间顺延到同一建筑的后续连续升级、逐级结算，不传给其它建筑。每账号每游戏日最多成功使用 ${ARTISAN_ORDER_DAILY_LIMIT} 张（按游戏日重置，所有城池 / 目标 / 获取来源 / 玩家与 Agent 共用），第 ${ARTISAN_ORDER_DAILY_LIMIT + 1} 张返回 ARTISAN_ORDER_DAILY_LIMIT（不扣道具）；库存不足返回 INSUFFICIENT_ITEM。优先消耗任务奖励 / 礼金购买的库存，换季时这两类清空、元宝购买的库存跨季保留。成功后响应附 build（加速后的建造视图）、completedLevels、activatedBuilds 与 artisanOrderDaily，并向同账号其他连接推送 PUSH_ACCOUNT_STATE（reason = items_changed，带 artisanOrderDaily）与对应 PUSH_BUILD_STATE。\n\n5) **harvest_order（丰收令，v171 AISLG-364）**：无等级门槛。目标二选一：传 data.cityId（自己的主城或分城）或同时传 data.x 与 data.y（自己已占领的一块野地，含金矿）；两者都给或都不给返回 INVALID_PARAMS，不是自己的 / 未占领返回 HARVEST_ORDER_TARGET_INVALID（均不消耗）。每张基准持续 ${HARVEST_ORDER_DURATION_MS / 3_600_000} 小时（随全局时间缩放）；同一目标已有生效时再用延长 ${HARVEST_ORDER_DURATION_MS / 3_600_000} 小时、倍率维持 2 倍，不同目标可同时生效（入口按城池 / 野地分开）。单城模式只翻倍该城农田 / 伐木场 / 采石场 / 铁矿 / 官府的**建筑产量**（含金币），城池基础产量（四资源 100/h）、所属野地产出与人口增长不翻倍；野地模式只翻倍该块野地的占领收益与驻军实际采集收益，连片加成正常计算、不扩散到相邻野地，储量上限 / 扣减 / 恢复速度不变，采空后只对实际可采到部分加倍。既有科技 / 城守 / 名城 / 扩张折扣照常叠加，军队耗粮正常扣除，储存上限不变；掠夺 / 任务奖励等不受影响。每账号每游戏日最多成功使用 ${HARVEST_ORDER_DAILY_LIMIT} 张（所有目标、来源与玩家 / Agent 共用额度，按游戏日重置，与其它道具独立计数）；超出返回 HARVEST_ORDER_DAILY_LIMIT（不消耗）。失去目标（城池易主 / 放弃 / 删除，野地被抢 / 放弃 / 收回）效果立即终止，新占领者不继承。结算按生效区间分段：跨日、离线、升级、驻军变化、采空、满仓、到期、易主均不追溯历史或过期多发。消耗优先扣免费（任务 / 礼金）库存，元宝购买的库存换季保留。成功后返回 harvestOrderUntil / harvestOrderExtended / targetType 与最新 harvestOrder 状态，并推送 PUSH_ACCOUNT_STATE（reason=items_changed）与 PUSH_CITY_STATE（reason=harvest_changed）。\n\n玩家与 Agent 都可以使用。`,
  requestFields: [
    { name: 'itemId', type: 'string', desc: '必填。支持 advisor_order、truce_card、trade_permit、artisan_order 或 harvest_order。' },
    { name: 'cityId', type: 'string', desc: '（v158，truce_card 必填；v170 artisan_order 可选；v171 harvest_order 单城模式必填）要挂免战牌或使用丰收令的本账号城池 UUID；artisan_order 时可选定目标所属城池（给了就必须与 buildId 所属城一致，否则 ARTISAN_ORDER_TARGET_INVALID）。' },
    { name: 'buildId', type: 'string', desc: '（v170，artisan_order 必填）要加速的在建建造条目 UUID（来自 GET_STATE / GET_CITIES_STATE 的 city.queue 中 status=building 的条目）。缺失或非 UUID 返回 INVALID_PARAMS。' },
    { name: 'x', type: 'number', desc: '（v171，harvest_order 野地模式必填，需与 y 同时提供）本账号已占领野地的坐标 x。' },
    { name: 'y', type: 'number', desc: '（v171，harvest_order 野地模式必填，需与 x 同时提供）本账号已占领野地的坐标 y。' },
  ],
  dataFields: [
    { name: 'itemId', type: 'string', desc: '使用的道具 id。' },
    { name: 'count', type: 'number', desc: '使用后该道具的总数量。' },
    { name: 'paidCount', type: 'number', desc: '使用后其中元宝买的张数（换季保留；消耗时优先用免费的那部分）。' },
    { name: 'agentSlotUntil', type: 'string', desc: '（仅 advisor_order；v163）幕僚令的到期时刻（ISO 时间，固定对齐本赛季结束时间，所有额外连接共用）。' },
    { name: 'agentSlotCount', type: 'number', desc: '（v127，仅 advisor_order）使用后的额外 Agent 连接条数。' },
    { name: 'extended', type: 'boolean', desc: '（仅 advisor_order）使用前是否已在生效中（true = 在当前生效期内叠加）。' },
    { name: 'agentConnLimit', type: 'number', desc: '（仅 advisor_order）使用后账号的 Agent 连接上限（基础上限 + agentSlotCount）。' },
    { name: 'tradePermitUntil', type: 'string', desc: '（v168，仅 trade_permit）通商令的到期时刻（ISO 时间，固定对齐本赛季结束时间）。' },
    { name: 'cityId', type: 'string', desc: '（v158，仅 truce_card）免战牌生效的城池 UUID。' },
    { name: 'itemTruceUntil', type: 'string | null', desc: '（v158，仅 truce_card）该城道具免战截止时刻（ISO 8601）。' },
    { name: 'itemTruceNextAt', type: 'string | null', desc: '（v158，仅 truce_card）下次可使用免战牌的时刻（ISO 8601，账号共享冷却）。' },
    { name: 'buildId', type: 'string', desc: '（v170，仅 artisan_order）本次加速的建造条目 UUID。' },
    { name: 'build', type: 'object', desc: '（v170，仅 artisan_order）加速后的建造视图（结构同 BUILD 响应的 build）；立即完成时 status=completed，连续升级顺延且未完成时为下一级 building。' },
    { name: 'completedLevels', type: 'array', desc: '（v170，仅 artisan_order）本次加速立即完成的等级列表（如 [5,6]）；未立即完成为空数组。' },
    { name: 'activatedBuilds', type: 'array', desc: '（v170，仅 artisan_order）立即完成让出在建位后，本城排队被激活的建造视图列表。' },
    { name: 'artisanOrderDaily', type: 'object', desc: '（v170，仅 artisan_order）使用后的能工巧匠令每日额度 { used, limit, remaining, resetAt }。' },
    { name: 'targetType', type: 'string', desc: '（v171，仅 harvest_order）本次目标类型：city 或 tile。' },
    { name: 'x', type: 'number', desc: '（v171，仅 harvest_order 且 targetType=tile）目标野地坐标 x。' },
    { name: 'y', type: 'number', desc: '（v171，仅 harvest_order 且 targetType=tile）目标野地坐标 y。' },
    { name: 'harvestOrderUntil', type: 'string', desc: '（v171，仅 harvest_order）本次使用后的生效截止时刻（ISO 8601；同目标已有生效时为原截止 + 12 小时）。' },
    { name: 'harvestOrderExtended', type: 'boolean', desc: '（v171，仅 harvest_order）是否在原生效期上延长（true = 同目标叠加，false = 新开启）。' },
    { name: 'harvestOrder', type: 'object', desc: '（v171，仅 harvest_order）使用后的丰收令账号状态（结构同 GET_ITEMS 的 harvestOrder）。' },
  ],
  errors: [
    'INVALID_PARAMS',
    'ITEM_NOT_USABLE',
    'INSUFFICIENT_ITEM',
    'ADVISOR_ORDER_MAX_DURATION',
    'TRADE_PERMIT_ACTIVE',
    'TRADE_PERMIT_NO_SEASON',
    'ITEM_TRUCE_ACTIVE',
    'ITEM_TRUCE_COOLDOWN',
    'ITEM_TRUCE_INCOMING',
    'ITEM_TRUCE_DURABILITY',
    'ARTISAN_ORDER_TARGET_INVALID',
    'ARTISAN_ORDER_TARGET_NOT_ACTIVE',
    'ARTISAN_ORDER_DAILY_LIMIT',
    'HARVEST_ORDER_DAILY_LIMIT',
    'HARVEST_ORDER_TARGET_INVALID',
  ],
  examples: [
    {
      caption: '使用 1 张幕僚令（此前未生效，到期对齐本赛季结束时间）',
      request: { op: Op.USE_ITEM, seq: 66, data: { itemId: 'advisor_order' } },
      responses: [
        {
          op: Op.USE_ITEM,
          seq: 66,
          ok: true,
          data: { itemId: 'advisor_order', count: 2, paidCount: 0, agentSlotUntil: '2027-01-17T04:01:30.671Z', agentSlotCount: 1, extended: false, agentConnLimit: 4 },
        },
      ],
    },
    {
      caption: '使用 1 张免战牌保护指定城池',
      request: { op: Op.USE_ITEM, seq: 68, data: { itemId: 'truce_card', cityId: '1a2b3c4d-0000-4000-8000-000000000001' } },
      responses: [
        {
          op: Op.USE_ITEM,
          seq: 68,
          ok: true,
          data: {
            itemId: 'truce_card',
            cityId: '1a2b3c4d-0000-4000-8000-000000000001',
            count: 0,
            paidCount: 0,
            itemTruceUntil: '2026-10-03T18:00:00.000Z',
            itemTruceNextAt: '2026-10-04T12:00:00.000Z',
          },
        },
      ],
    },
    {
      caption: '使用 1 张通商令（本赛季有效、不可叠加，到期对齐本赛季结束时间）',
      request: { op: Op.USE_ITEM, seq: 69, data: { itemId: 'trade_permit' } },
      responses: [
        {
          op: Op.USE_ITEM,
          seq: 69,
          ok: true,
          data: { itemId: 'trade_permit', count: 0, paidCount: 0, tradePermitUntil: '2027-01-17T04:01:30.671Z' },
        },
      ],
    },
    {
      caption: '使用 1 张丰收令：单城模式（主城建筑产量翻倍 12 小时）',
      request: { op: Op.USE_ITEM, seq: 70, data: { itemId: 'harvest_order', cityId: '1a2b3c4d-0000-4000-8000-000000000001' } },
      responses: [
        {
          op: Op.USE_ITEM,
          seq: 70,
          ok: true,
          data: {
            itemId: 'harvest_order',
            cityId: '1a2b3c4d-0000-4000-8000-000000000001',
            count: 1,
            paidCount: 1,
            targetType: 'city',
            harvestOrderUntil: '2026-10-08T00:00:00.000Z',
            harvestOrderExtended: false,
            harvestOrder: {
              dailyUsed: 1,
              dailyLimit: 10,
              dailyRemaining: 9,
              resetAt: '2026-10-08T16:00:00.000Z',
              active: [{ targetType: 'city', cityId: '1a2b3c4d-0000-4000-8000-000000000001', cityName: '主城', until: '2026-10-08T00:00:00.000Z' }],
              targets: {
                cities: [{ cityId: '1a2b3c4d-0000-4000-8000-000000000001', cityName: '主城', isMain: true, until: '2026-10-08T00:00:00.000Z' }],
                tiles: [],
              },
            },
          },
        },
      ],
    },
    {
      caption: '使用 1 张丰收令：野地模式（已占领野地产出翻倍 12 小时）',
      request: { op: Op.USE_ITEM, seq: 71, data: { itemId: 'harvest_order', x: 12, y: 34 } },
      responses: [
        {
          op: Op.USE_ITEM,
          seq: 71,
          ok: true,
          data: {
            itemId: 'harvest_order',
            cityId: '1a2b3c4d-0000-4000-8000-000000000001',
            x: 12,
            y: 34,
            count: 0,
            paidCount: 0,
            targetType: 'tile',
            harvestOrderUntil: '2026-10-08T00:00:00.000Z',
            harvestOrderExtended: false,
          },
        },
      ],
    },
    {
      caption: '每日已用满 10 张：HARVEST_ORDER_DAILY_LIMIT（不消耗道具）',
      request: { op: Op.USE_ITEM, seq: 72, data: { itemId: 'harvest_order', cityId: '1a2b3c4d-0000-4000-8000-000000000001' } },
      responses: [
        {
          op: Op.USE_ITEM,
          seq: 72,
          ok: false,
          error: { code: 'HARVEST_ORDER_DAILY_LIMIT', message: '今日丰收令使用次数已达上限（每账号每日 10 张）' },
          data: { limit: 10, used: 10, remaining: 0, resetAt: '2026-10-08T16:00:00.000Z' },
        },
      ],
    },
    {
      caption: '额外条数已满（总数达 10 条）：被拒，不消耗',
      request: { op: Op.USE_ITEM, seq: 67, data: { itemId: 'advisor_order' } },
      responses: [
        {
          op: Op.USE_ITEM,
          seq: 67,
          ok: false,
          error: { code: 'ADVISOR_ORDER_MAX_DURATION', message: '幕僚令已达上限（Agent 连接总数最多 10 条）或当前不在可生效的赛季内，无法使用（不消耗道具）' },
          data: { reason: 'slot_full', seasonEndsAt: '2027-01-17T04:01:30.671Z', remainSeconds: 2073600, agentSlotUntil: '2027-01-17T04:01:30.671Z', agentSlotCount: 7, agentConnLimit: 10 },
        },
      ],
    },
    {
      caption: '使用 1 张能工巧匠令加速在建农田（剩余 50 分钟 → 20 分钟）',
      request: { op: Op.USE_ITEM, seq: 70, data: { itemId: 'artisan_order', buildId: 'b1c2d3e4-0000-4000-8000-000000000010' } },
      responses: [
        {
          op: Op.USE_ITEM,
          seq: 70,
          ok: true,
          data: {
            itemId: 'artisan_order',
            count: 1,
            paidCount: 0,
            buildId: 'b1c2d3e4-0000-4000-8000-000000000010',
            cityId: '1a2b3c4d-0000-4000-8000-000000000001',
            build: { ...BUILD_VIEW, id: 'b1c2d3e4-0000-4000-8000-000000000010', kind: 'farm', level: 1, dueAt: '2026-10-03T12:20:00.000Z' },
            completedLevels: [],
            activatedBuilds: [],
            artisanOrderDaily: { used: 1, limit: 10, remaining: 9, resetAt: '2026-10-04T16:00:00.000Z' },
          },
        },
      ],
    },
  ],
  agentNote:
    '只在玩家明确要用时调用。幕僚令每张多挂 1 个 Agent 连接（前 3 张兼提升请求额度），仅在本赛季有效、新赛季清空，调用前请确认本赛季剩余时间。免战牌仅保护指定单城免受玩家攻击 / 侦察 / 进攻计谋（不防 NPC 与势力），触发全账号 24 小时冷却；使用前请确认 cityId 无来袭玩家部队、分城城防已满 100。能工巧匠令只对四种资源建筑与官府的在建任务生效（无等级门槛，新建 / 升级均可），每张缩短 30 分钟实际剩余施工时间、连续升级顺延，每账号每游戏日最多成功 10 张（先看 artisanOrderDaily.remaining）；排队中 / 已完成 / 城墙等目标不要调用。丰收令每日最多 10 张（与其它道具独立），先用 GET_ITEMS 的 harvestOrder 看剩余次数、生效对象与可选目标；单城用 cityId、野地用 x+y（二选一），目标失去后效果立即终止。',
};
