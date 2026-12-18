// 道具协议的对外文档（GET_ITEMS op 148 / BUY_ITEM op 149，v90，AISLG-222；v108 AISLG-251 加元宝支付；USE_ITEM op 159，v126，AISLG-291）。
// 数值与道具定义引用 common/src/items.ts 的真实常量，不在这里手抄。

import { Op } from './protocol';
import type { FieldDoc, RequestOpDoc } from './protocol-doc';
import { ITEM_DEFS, BUY_COUNT_MAX, ADVISOR_ORDER_DURATION_MS, ADVISOR_ORDER_MAX_REMAIN_MS, AGENT_CONN_TOTAL_MAX, ADVISOR_QUOTA_MAX } from './items';
import { AGENT_QUOTA_PER_ORDER, RATE_LIMIT_QUOTAS } from './rate-limit-config';

const ADVISOR_DAYS = ADVISOR_ORDER_DURATION_MS / 86_400_000;
const ADVISOR_MAX_DAYS = ADVISOR_ORDER_MAX_REMAIN_MS / 86_400_000;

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
  { name: 'governanceUntil', type: 'string[]', desc: '执政令生效列表，按到期时间升序排列（ISO），长度即层数，每张恢复20%的扩张损失。' },
  {
    name: 'items',
    type: 'object',
    desc: '（v90，AISLG-222）账号道具背包：{ [itemId]: count }，每种已定义道具都有键（缺省 0）。与 GET_ITEMS 的 items 同口径，count 是**总数**。v108（AISLG-251）：元宝买的道具换季保留，保留多少见 paidCounts（每种道具里元宝买的张数）。',
  },
  {
    name: 'agentSlotUntil',
    type: 'string | null',
    desc: `（v126，AISLG-291）幕僚令生效到的时刻（ISO 时间）：此前账号的额外 Agent 连接名额有效，所有额外连接共用这个到期时刻；null = 未生效或已过期。与 GET_ITEMS 的 agentSlotUntil 同口径。`,
  },
  { name: 'agentSlotCount', type: 'number', desc: '（v127，AISLG-292；v144）幕僚令生效中的额外 Agent 连接条数（未生效为 0）。其中前 3 张同时提升 Agent 请求额度（见「按账号限速」）。与 GET_ITEMS 的 agentSlotCount 同口径。' },
  { name: 'agentConnLimit', type: 'number', desc: '（v127）账号当前的 Agent 连接上限 = 基础上限（默认 3）+ agentSlotCount。' },
];

export const REQUEST_GET_ITEMS: RequestOpDoc = {
  kind: 'request',
  name: 'GET_ITEMS',
  title: '查询道具背包、道具目录与礼金余额（v90，AISLG-222）',
  preAuth: false,
  summary: `返回账号的道具背包 items（每种道具的总数）、每种道具里元宝买的张数 paidCounts（= 换季后保留的数量）、全部道具定义 catalog（名称、说明、礼金单价 shopPrice、元宝单价 ingotPrice，null 表示该货币不卖，堆叠上限 stackMax）、礼金余额 gift 与元宝余额 ingot。商店出售的是 shopPrice 或 ingotPrice 非 null 的道具：${SHOP_LINES}。礼金是每季免费发的，换季清零、礼金买的道具也换季作废；元宝是付费货币，永久保留、元宝买的道具换季保留（paidCounts）。`,
  requestFields: [],
  dataFields: [
    { name: 'items', type: 'object', desc: '背包：{ [itemId]: count }，每种已定义道具都有键（缺省 0）。count 是**总数**（免费 + 元宝买的）。' },
    { name: 'paidCounts', type: 'object', desc: '（v108）{ [itemId]: paidCount }：每种道具里元宝买的张数，换季后只剩这么多（免费的那部分换季作废）。' },
    { name: 'catalog', type: 'object[]', desc: '道具定义：id、name、nameEn、desc、descEn、kind（目前只有 order）、shopPrice（礼金单价，null = 礼金不卖）、ingotPrice（元宝单价，null = 元宝不卖；目前与礼金价 1:1）、stackMax（堆叠上限，按 count 总数算）。' },
    { name: 'gift', type: 'number', desc: '礼金余额（见 GET_STATE 的 gift）。' },
    { name: 'ingot', type: 'number', desc: '元宝余额（v108；见 GET_STATE 的 ingot，永久保留、换季不清零）。' },
    { name: 'governanceUntil', type: 'string[]', desc: '执政令生效列表，按到期时间升序排列（ISO），长度即层数，每张恢复20%的扩张损失。' },
    { name: 'agentSlotUntil', type: 'string | null', desc: '（v126）幕僚令生效到的时刻（ISO 时间，所有额外连接共用）；null = 未生效或已过期。' },
    { name: 'agentSlotCount', type: 'number', desc: '（v127，AISLG-292；v144）幕僚令生效中的额外 Agent 连接条数；未生效为 0。前 3 张同时提升 Agent 请求额度。' },
    { name: 'agentConnLimit', type: 'number', desc: '（v127）账号当前的 Agent 连接上限 = 基础上限（默认 3）+ agentSlotCount。' },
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
            items: { city_order: 2, city_order_adv: 0, advisor_order: 1, governance_order: 0 },
            paidCounts: { city_order: 1, city_order_adv: 0, advisor_order: 0, governance_order: 0 },
            catalog: [
              ...CATALOG_EXAMPLE,
            ],
            gift: 600,
            ingot: 1000,
            governanceUntil: [],
            agentSlotUntil: null,
            agentSlotCount: 0,
            agentConnLimit: 3,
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
  title: '使用道具（幕僚令 / 执政令）',
  preAuth: false,
  summary: `使用 1 张背包里的道具。governance_order（执政令）从使用起独立生效 7 个实际日，最多 3 张，已生效的令跨季按原到期时间结束，每张恢复 20% 的账号扩张损失。适用于固定分城非粮产出、人口增长和野地 / NPC 城掠夺，保留单城档位折扣与每日递减。没有扩张损失时无额外收益。使用执政令只返回 itemId、count、paidCount、governanceUntil。advisor_order（幕僚令）：账号的额外 Agent 连接名额 +1（见 LOGIN 的 Agent 连接上限说明），同时把**所有**额外连接的到期时刻延后 ${ADVISOR_DAYS} 天（真实时间，不随游戏时间缩放）。规则（v127，AISLG-292）：所有额外连接共用一个到期时刻，到期一起失效；已过期（或没有）时先视为额外 0 条、到期时刻 = 现在；之后额外条数 = min(原条数 + 1, ${AGENT_CONN_TOTAL_MAX} − 基础上限)，到期时刻 = min(原到期时刻 + ${ADVISOR_DAYS} 天, 现在 + ${ADVISOR_MAX_DAYS} 天)——Agent 连接总数最多 ${AGENT_CONN_TOTAL_MAX} 条，到期时间最长为使用时刻起 ${ADVISOR_MAX_DAYS} 天。若额外条数已满且到期时刻已到上限（条数不变、到期时刻延长不足 1 分钟）则拒绝（ADVISOR_ORDER_MAX_DURATION，不消耗）；只有到期时刻或只有条数变化时照常使用。校验顺序：itemId 缺失或不是字符串 → INVALID_PARAMS → itemId 不是 advisor_order 或 governance_order（含未知 id）→ ITEM_NOT_USABLE → 背包里没有 → INSUFFICIENT_ITEM → 执政令满层 → GOVERNANCE_ORDER_LIMIT 或幕僚令无变化 → ADVISOR_ORDER_MAX_DURATION。全部在一个事务里，失败都不消耗。到期后若在线 Agent 数超过上限，服务端在 1 分钟内关掉登录最早的那条（close code 4004，同 v124，不要自动重连）。成功后向该账号其他在线连接推送 PUSH_ACCOUNT_STATE（reason = items_changed，带 agentSlotUntil / agentSlotCount / agentConnLimit）。玩家与 Agent 都可以使用。v144（AISLG-318）：生效中的幕僚令还提升 Agent 的每分钟请求额度——第 1～3 张每张加 GET_STATE ${AGENT_QUOTA_PER_ORDER.perOp[10]} / GET_WORLD_MAP ${AGENT_QUOTA_PER_ORDER.perOp[30]} / GET_TILE ${AGENT_QUOTA_PER_ORDER.perOp[31]}、合计 +${AGENT_QUOTA_PER_ORDER.total}（基础 ${RATE_LIMIT_QUOTAS.agent.total} → ${RATE_LIMIT_QUOTAS.agent.total + AGENT_QUOTA_PER_ORDER.total} / ${RATE_LIMIT_QUOTAS.agent.total + 2 * AGENT_QUOTA_PER_ORDER.total} / ${RATE_LIMIT_QUOTAS.agent.total + 3 * AGENT_QUOTA_PER_ORDER.total}），第 ${ADVISOR_QUOTA_MAX + 1} 张起只加连接名额；最多计 ${ADVISOR_QUOTA_MAX} 张，与在线 Agent 连接数无关。使用成功后在线 Agent 的下一次请求就按新额度判定，到期当刻回到基础值，额度变化不清空滑动窗口。`,
  requestFields: [{ name: 'itemId', type: 'string', desc: '必填。可传 governance_order 或 advisor_order。' }],
  dataFields: [
    { name: 'itemId', type: 'string', desc: '使用的道具 id。' },
    { name: 'count', type: 'number', desc: '使用后该道具的总数量。' },
    { name: 'paidCount', type: 'number', desc: '使用后其中元宝买的张数（换季保留；消耗时优先用免费的那部分）。' },
    { name: 'governanceUntil', type: 'string[]', desc: '仅使用执政令时返回的生效列表，按到期时间升序排列（ISO），长度即层数，每张恢复20%的扩张损失。' },
    { name: 'agentSlotUntil', type: 'string', desc: '幕僚令的新到期时刻（ISO 时间，所有额外连接共用）。' },
    { name: 'agentSlotCount', type: 'number', desc: '（v127）使用后的额外 Agent 连接条数。' },
    { name: 'extended', type: 'boolean', desc: '使用前是否已在生效中（true = 本次是顺延）。' },
    { name: 'agentConnLimit', type: 'number', desc: '使用后账号的 Agent 连接上限（基础上限 + agentSlotCount）。' },
  ],
  errors: ['INVALID_PARAMS', 'ITEM_NOT_USABLE', 'INSUFFICIENT_ITEM', 'GOVERNANCE_ORDER_LIMIT', 'ADVISOR_ORDER_MAX_DURATION'],
  examples: [
    {
      caption: '使用 1 张幕僚令（此前未生效）',
      request: { op: Op.USE_ITEM, seq: 66, data: { itemId: 'advisor_order' } },
      responses: [
        {
          op: Op.USE_ITEM,
          seq: 66,
          ok: true,
          data: { itemId: 'advisor_order', count: 2, paidCount: 0, agentSlotUntil: '2026-12-11T08:00:00.000Z', agentSlotCount: 1, extended: false, agentConnLimit: 4 },
        },
      ],
    },
    {
      caption: '额外条数已满且到期时刻已到 28 天上限：被拒，不消耗',
      request: { op: Op.USE_ITEM, seq: 67, data: { itemId: 'advisor_order' } },
      responses: [
        {
          op: Op.USE_ITEM,
          seq: 67,
          ok: false,
          error: { code: 'ADVISOR_ORDER_MAX_DURATION', message: '幕僚令已达上限：额外连接已满、到期时间也已到 28 天，现在再用不会有变化' },
          data: { maxDays: 28, remainSeconds: 2419000, agentSlotUntil: '2027-01-01T08:00:00.000Z', agentSlotCount: 7 },
        },
      ],
    },
  ],
  agentNote:
    '只在玩家明确要用时调用。执政令请先查 governanceUntil 和扩张损失。幕僚令每用一张多挂 1 个 Agent 连接（基础 3 条，总数最多 10 条），并把所有额外连接延期 7 天；到期后超出上限的最早连接会被关掉（4004），到期前用 GET_ITEMS / GET_STATE 的 agentSlotUntil 提醒玩家续用。前 3 张同时提高 Agent 的每分钟请求额度（第 4 张起只加连接名额），用完额度时以 RATE_LIMITED 的 data.retryAfterMs 为准等待。',
};
