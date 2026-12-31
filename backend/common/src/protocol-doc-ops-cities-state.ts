// GET_CITIES_STATE（op 161，v149，AISLG-328）的对外文档：多城经营状态批量查询。
// 字段口径与 GET_STATE 的 city 一致（同名同义），但账号公共信息只在 account 下发一次；
// 响应大小通过紧凑经营视图 + 指定城最多 100 个控制；限流与 GET_STATE 共用 op 10 额度。

import { MAX_CITIES_STATE_IDS } from './batch-cities';
import { Op } from './protocol';
import type { RequestOpDoc } from './protocol-doc';
import { CITY_ID, exampleCity } from './protocol-doc-shared';

const EXAMPLE_CITY = exampleCity();
const EXAMPLE_BRANCH_ID = 'f1b0c0de-0000-4000-8000-000000000002';
const EXAMPLE_OPERATING_CITY = {
  id: EXAMPLE_CITY.id,
  name: EXAMPLE_CITY.name,
  isMain: true,
  level: EXAMPLE_CITY.level,
  title: EXAMPLE_CITY.title,
  x: 20,
  y: 20,
  famousName: null,
  famousExpiresAt: null,
  productionBonusPercent: 0,
  famousEffect: null,
  resources: EXAMPLE_CITY.resources,
  buildings: EXAMPLE_CITY.buildings,
  levels: EXAMPLE_CITY.levels,
  production: EXAMPLE_CITY.production,
  population: EXAMPLE_CITY.population,
  storage: EXAMPLE_CITY.storage,
  army: EXAMPLE_CITY.army,
  armyFoodUsePerHour: EXAMPLE_CITY.armyFoodUsePerHour,
  inBattle: false,
  deploy: EXAMPLE_CITY.deploy,
  truceUntil: null,
  durability: null,
  starveAt: null,
  mutinyNextAt: null,
  queue: [],
  building: null,
  recruitQueue: [],
  marches: [],
  guard: null,
};

export const REQUEST_GET_CITIES_STATE: RequestOpDoc = {
  kind: 'request',
  name: 'GET_CITIES_STATE',
  title: '批量查询账号内多城经营状态',
  preAuth: false,
  summary: `一次查询账号内多座城的经营状态（v149，AISLG-328）：data.cityIds 省略或 null 查账号全部城（主城在前、其余按创建时间）；显式传 cityIds 时查指定城（原始长度 1..${MAX_CITIES_STATE_IDS}，按首次出现顺序去重、返回顺序与请求一致）。数组为空、超上限、非 UUID、含非本账号或不存在的城都整批返回 INVALID_PARAMS，不返回任何城池数据（防止越权与信息泄露）。\n\n响应 data = { account, cities }。account 为账号公共信息（爵位、科技、全局时间缩放、洛阳加成、新手保护 / 主动免战），整批只下发一次，不逐城重复；cities[] 每项只含经营所需字段：资源、建筑、产量、人口、仓储、驻军与耗粮、建造队列、征兵队列、出征队列、在外部队 / 上限、断粮预警（starveAt / mutinyNextAt）、敌情、城守、耐久等，字段名与语义均与 GET_STATE 的 city 同口径。不返回 territory / costs / levelMax / defenses / assistIn / assistOut / stratagems / 伤兵营三池，需要这些明细时按 cityId 调 GET_STATE 或 GET_TROOP_POOLS。\n\n读取与 GET_STATE 一样会先把离线累积的产量与人口结算进权威状态；服务端用集合查询并在一个事务内按确定性顺序锁定所选城池行，不逐城开事务。\n\n**限流扣费（v178，AISLG-401，严格 1:1）**：与 GET_STATE（op 10）共用 rateLimit.op，玩家与 Agent 口径一致。显式传入 cityIds 时按去重后的城池数 1:1 同时扣减 GET_STATE 与账号 total 总额度；省略 / null 查全城时按账号当前实际城数（至少 1，服务端带 2s 短缓存）1:1 同时扣减 GET_STATE 与 total；非法参数各扣 1 份。**防死锁兜底**：查全城且账号城数超过当前窗口 GET_STATE 或 total 上限时，不会返回死循环的 RATE_LIMITED，而是扣 1 份后直接返回 INVALID_PARAMS（data 附 { cityCount, limit }）并提示分批传入 cityIds 查询。余额不足触发 RATE_LIMITED 时零扣费，data.retryAfterMs 按缺少的最后一份精确计算（单项与总量同时触限时取较长值）。`,
  requestFields: [
    {
      name: 'cityIds',
      type: 'string[]',
      desc: `可选。要查询的城池 UUID 数组（GET_STATE 的 cities[].id），原始长度 1..${MAX_CITIES_STATE_IDS}；按首次出现顺序去重，返回顺序与去重后的请求顺序一致。省略或 null 表示查询账号全部城（不受 ${MAX_CITIES_STATE_IDS} 限制，主城在前、其余按创建时间）；空数组、超长、非字符串 / 非 UUID、含非本账号或不存在的城整批返回 INVALID_PARAMS。`,
    },
  ],
  dataFields: [
    { name: 'account', type: 'object', desc: '账号级公共信息，整批只下发一次（不再逐城重复）。' },
    { name: 'account.nobility', type: 'object', desc: '账号爵位 { index, name }，与 GET_STATE 的 city.nobility 同口径。' },
    { name: 'account.techs', type: 'object', desc: '账号科技等级（全账号共享，已计入各城 production / storage），与 GET_STATE 的 city.techs 同口径。' },
    { name: 'account.timeScale', type: 'number', desc: '全局时间缩放，与 GET_STATE 的 city.timeScale 同口径；客户端本地折算时长用本值。' },
    { name: 'account.luoyangBonusPercent', type: 'number', desc: '洛阳之主联盟的全员产量加成（0 或 5），已计入各城 production，与 GET_STATE 的 city.luoyangBonusPercent 同口径。' },
    { name: 'account.newbieUntil', type: 'string | null', desc: '新手保护截止（ISO 8601；已出保为 null），与 GET_STATE 的 city.newbieUntil 同口径。' },
    { name: 'account.shieldUntil', type: 'string | null', desc: '主动免战截止（ISO 8601；未开启为 null），与 GET_STATE 的 city.shieldUntil 同口径。' },
    { name: 'account.shieldNextAt', type: 'string | null', desc: '下一次可开启主动免战的时刻（ISO 8601；当前可开启为 null），与 GET_STATE 的 city.shieldNextAt 同口径。' },
    { name: 'account.itemTruceNextAt / harvestOrderUntil（v171 丰收令单城到期时刻，null = 未生效）', type: 'string | null', desc: '免战牌账号共享冷却截止（v158，AISLG-342；ISO 8601；当前可用为 null），与 GET_STATE 的 city.itemTruceNextAt 同口径。' },
    { name: 'cities', type: 'array', desc: '所选城池的经营状态。每项字段与 GET_STATE 的 city 同名同口径；省略的字段见 summary。' },
    { name: 'cities[].id / cities[].name / cities[].isMain / cities[].level / cities[].title / cities[].x / cities[].y', type: 'string / number / boolean', desc: '城池标识、名称、是否主城（创建最早的城）、等级（= 官府等级）、称号与坐标，口径同 GET_STATE 的 cities[] / city。' },
    { name: 'cities[].famousName / cities[].famousExpiresAt / cities[].productionBonusPercent / cities[].famousEffect', type: 'string | null / number / object | null', desc: '名城标记、任期到期时刻、独占产量加成百分数与名城独有效果，口径同 GET_STATE 的 city 同名字段。' },
    { name: 'cities[].resources / cities[].production / cities[].storage / cities[].population', type: 'object', desc: '结算后的资源、当前小时产量、仓储上限与人口现状，口径同 GET_STATE 的 city 同名字段。' },
    { name: 'cities[].buildings / cities[].levels', type: 'object', desc: '已建数量与各建筑等级（分城不含 tavern / academy），口径同 GET_STATE 的 city 同名字段。' },
    { name: 'cities[].army / cities[].armyFoodUsePerHour', type: 'object / number', desc: '城内驻军按兵种统计与全军小时耗粮，口径同 GET_STATE 的 city 同名字段。' },
    { name: 'cities[].inBattle / cities[].deploy / cities[].truceUntil / cities[].itemTruceUntil / cities[].durability / cities[].guard', type: 'boolean / object / string | null / string | null / number | null / object | null', desc: '敌情、在外部队数与上限、被动免战截止、道具免战截止（v158）、分城城防值与城守，口径同 GET_STATE 的 city 同名字段。' },
    { name: 'cities[].starveAt / cities[].mutinyNextAt', type: 'string | null', desc: '断粮预警：预计断粮时间（已断粮 = 当前时刻；不会断粮为 null）与下一次哗变时刻（已断粮时有值），口径同 GET_STATE 的 city 同名字段。' },
    { name: 'cities[].queue / cities[].building / cities[].recruitQueue', type: 'array / object | null / array', desc: '建造队列、当前在建（兼容字段）与征兵队列（在造 / 征募中在前，其余排队），口径同 GET_STATE 的 city 同名字段。' },
    { name: 'cities[].marches', type: 'array', desc: '本城进行中的出征 / 返程 / 运输等行军（status=marching），口径同 GET_STATE 的 city.marches。' },
  ],
  errors: ['INVALID_PARAMS', 'RATE_LIMITED'],
  examples: [
    {
      caption: '查询全部城：account 只下发一次，cities 含每座城的经营字段',
      request: { op: Op.GET_CITIES_STATE, seq: 5, data: {} },
      responses: [
        {
          op: Op.GET_CITIES_STATE,
          seq: 5,
          ok: true,
          data: {
            account: {
              nobility: EXAMPLE_CITY.nobility,
              techs: EXAMPLE_CITY.techs,
              timeScale: EXAMPLE_CITY.timeScale,
              luoyangBonusPercent: 0,
              newbieUntil: null,
              shieldUntil: null,
              shieldNextAt: null,
            },
            cities: [EXAMPLE_OPERATING_CITY],
          },
        },
      ],
    },
    {
      caption: '指定城池查询：按请求顺序返回所选城',
      request: { op: Op.GET_CITIES_STATE, seq: 6, data: { cityIds: [EXAMPLE_BRANCH_ID, CITY_ID] } },
      responses: [
        {
          op: Op.GET_CITIES_STATE,
          seq: 6,
          ok: true,
          data: {
            account: {
              nobility: EXAMPLE_CITY.nobility,
              techs: EXAMPLE_CITY.techs,
              timeScale: EXAMPLE_CITY.timeScale,
              luoyangBonusPercent: 0,
              newbieUntil: null,
              shieldUntil: null,
              shieldNextAt: null,
            },
            cities: [
              { ...EXAMPLE_OPERATING_CITY, id: EXAMPLE_BRANCH_ID, name: '分城甲', isMain: false, title: '城池', x: 21, y: 20 },
              EXAMPLE_OPERATING_CITY,
            ],
          },
        },
      ],
    },
    {
      caption: '非法参数（空数组 / 超长 / 非本账号城池）整批拒绝',
      request: { op: Op.GET_CITIES_STATE, seq: 7, data: { cityIds: [] } },
      responses: [
        {
          op: Op.GET_CITIES_STATE,
          seq: 7,
          ok: false,
          error: { code: 'INVALID_PARAMS', message: '请求参数缺失或格式不正确' },
        },
      ],
    },
  ],
  agentNote: `多城经营优先看这一条以减少往返与重复锁开销，不要对每座城轮询 GET_STATE。优先处理顺序建议：先找 starveAt 最早（已断粮为当前时刻，其次越早越紧急）或 mutinyNextAt 非空的城补粮 / 调兵；再看建造队列 queue 与征兵队列 recruitQueue 是否为空的闲置城安排建造 / 征兵（building / recruitQueue[0] 给出当前任务与 dueAt）。deploy.count 接近 limit 时注意在外部队上限，inBattle 为 true 时避免此时遣散 / 放弃。资金 / 道具 / 固定城归属 / 迁城 / 伤兵营等账号级数据不在这里，分别用 GET_STATE / GET_ITEMS / GET_TROOP_POOLS。v178 起按实际城数 / 去重后 cityIds 数量严格 1:1 同时扣减 GET_STATE 与 total 额度，一次最多指定 ${MAX_CITIES_STATE_IDS} 座城；若全城数超过单分钟上限会直接返回 INVALID_PARAMS，请分批传 cityIds；额度不足按 data.retryAfterMs 等待。`,
};
