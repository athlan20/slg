// 世界类协议的对外文档（GET_WORLD_MAP / GET_TILE / MARCH / RECALL_GARRISON /
// PUSH_MARCH_STATE / PUSH_TILE_STATE，v12 起、v13 更新）。
// 账号与查询类见 protocol-doc-ops.ts；建造类见 protocol-doc-ops-build.ts；
// 征兵类见 protocol-doc-ops-army.ts；战斗 / 侦察 / 战报类见 protocol-doc-ops-battle.ts；
// 共用示例常量见 protocol-doc-shared.ts。
// 数值引用 common/src/world.ts 与 battle.ts 的真实常量，保证文档与服务端一致。

import { MOVE_CITY_PVE_RULE } from './protocol-doc-ops-move-city';
import { MARCH_HERO_FIELD_DESC } from './protocol-doc-ops-hero';
import { atBaseTimeScale } from './time-scale';
import { Op } from './protocol';
import type { PushOpDoc, RequestOpDoc } from './protocol-doc';
import { ACCOUNT_ID, CITY_ID, STARTED_AT } from './protocol-doc-shared';
import {
  DEFAULT_MARCH_SECONDS_PER_TILE,
  WILDERNESS_LEVEL_MAX,
  WORLD_SIZE,
  DEFAULT_MAP_WINDOW,
  MAX_MAP_WINDOW,
  PLUNDER_POOL_GOLD_PER_LEVEL,
  PLUNDER_POOL_RESOURCE_PER_LEVEL,
  marchTravelSeconds,
  wildernessBonusRate,
  wildernessGatherRate,
} from './world';
import { TROOP_POWER, armyPower, nativeGarrison, npcRaidArmy } from './battle';
import { WILDERNESS_PLUNDER_COOLDOWN_HOURS, NPC_CITY_PLUNDER_COOLDOWN_HOURS } from './plunder';
import { TROOP_INFO } from './troops';
import { TROOP_KINDS } from './protocol';

/** 单兵负重（文档示例引用；数值来源 troops.ts 的 TROOP_INFO.carry） */
const TROOP_CARRY: Record<string, number> = Object.fromEntries(
  TROOP_KINDS.map((kind) => [kind, TROOP_INFO[kind].carry]),
);

const MARCH_ID = 'e5f2cc35-f086-47a1-9b3c-2d4e5f6a7b8c';
/** 示例：主城 (16,20) → 野地 (12,17)，Chebyshev 距离 4 */
const MARCH_TRAVEL_SECONDS = atBaseTimeScale(() => marchTravelSeconds(16, 20, 12, 17));
const MARRIVE_AT = new Date(Date.parse(STARTED_AT) + MARCH_TRAVEL_SECONDS * 1000).toISOString();

const EMPTY_ARMY = Object.fromEntries(TROOP_KINDS.map((kind) => [kind, 0]));

const MARCH_VIEW = {
  id: MARCH_ID,
  fromCityId: CITY_ID,
  x: 12,
  y: 17,
  troops: { ...EMPTY_ARMY, militia: 20, archer: 4 },
  purpose: 'plunder',
  status: 'marching',
  initiator: 'player',
  startedAt: STARTED_AT,
  arriveAt: MARRIVE_AT,
  resolvedAt: null,
  targetId: null,
  cargo: null,
  ambushAt: null,
  heroId: null,
} as const;

const TILE_WILDERNESS = {
  x: 12,
  y: 17,
  terrain: 'forest',
  kind: 'wilderness',
  level: 3,
  owner: null,
  garrison: 0,
  plunderedAt: null,
} as const;

const TILE_OWNED = {
  x: 12,
  y: 17,
  terrain: 'forest',
  kind: 'wilderness',
  level: 3,
  owner: {
    accountId: ACCOUNT_ID,
    username: 'example-player',
    cityId: CITY_ID,
    cityName: '主城',
    ally: false,
    displayTitle: '第 1 赛季·力量榜冠军',
    champion: true,
    mainCity: true,
  },
  garrison: 9,
} as const;

const TILE_NPC_CITY = {
  x: 30,
  y: 6,
  terrain: 'plain',
  kind: 'npc_city',
  level: 2,
  owner: null,
  // v17 起 NPC 城驻军总数需侦察：未侦察为 0（示例账号未侦察该城）
  garrison: 0,
  plunderedAt: null,
} as const;

export const REQUEST_GET_WORLD_MAP: RequestOpDoc = {
  kind: 'request',
  name: 'GET_WORLD_MAP',
  title: '查询世界地图窗口（v12）',
  preAuth: false,
  summary: `以窗口方式查询世界地图（世界为 ${WORLD_SIZE}×${WORLD_SIZE} 的方格，服务端启动时一次性生成）。请求给窗口左上角 (x, y) 与宽高 (w, h)；缺省以账号主城为中心取 ${DEFAULT_MAP_WINDOW}×${DEFAULT_MAP_WINDOW}。窗口起点 (x, y) 按世界边界钳制；w/h 须为 1..${MAX_MAP_WINDOW} 的整数，非法或越界（0、负数、超过上限、非整数）视为未提供、取缺省 ${DEFAULT_MAP_WINDOW}，不做钳制放大（v17 明确）。每个地块返回地形（plain 平原 / grass 草原 / forest 森林 / hill 丘陵 / desert 荒漠 / marsh 沼泽 / lake 湖泊 / gold_mine 金矿——v19 新增，占领产金、不可掠夺）、类别（wilderness 野地 / npc_city NPC 城池 / city 玩家城池）、野地或 NPC 城池等级、占领者（玩家名与城池）与驻军总数。大地图用多次窗口拼接；服务端不推送整图变化，地块级变化走 PUSH_TILE_STATE（漏推由按需重查覆盖）。 迷雾（v92，AISLG-224）：开关 fog_enabled 开启时，本协议只返回实时视野与已探索区块内的地块；未探索的格不出现在 tiles[] 里（前端按缺失格画黑雾），唯一例外是黄巾营地所在的格：未探索也返回最小视图（坐标、地形、camp，fog = explored，seenAt = null，其余字段为空）。已探索的格 fog = explored，只给地形、等级与上次看到的占领者（seenAt 为看到的时间），驻军、库存 / 储量档位、保护、城防、协防、掠夺冷却等动态字段为 null 或 0；实时视野格 fog = visible，与开启前完全一致。关闭时所有格 fog = visible。`,
  requestFields: [
    { name: 'x', type: 'number', desc: `可选。窗口左上角 x，0..${WORLD_SIZE - 1}；缺省按主城居中折算，超出部分按边界钳制。` },
    { name: 'y', type: 'number', desc: `可选。窗口左上角 y，0..${WORLD_SIZE - 1}；缺省按主城居中折算，超出部分按边界钳制。` },
    { name: 'w', type: 'number', desc: `可选。窗口宽度，1..${MAX_MAP_WINDOW} 的整数；缺省、非法或越界取 ${DEFAULT_MAP_WINDOW}（v17：不做钳制放大）。` },
    { name: 'h', type: 'number', desc: `可选。窗口高度，1..${MAX_MAP_WINDOW} 的整数；缺省、非法或越界取 ${DEFAULT_MAP_WINDOW}（v17：不做钳制放大）。` },
  ],
  dataFields: [
    { name: 'size', type: 'number', desc: '世界边长（世界为 size×size 方格）。' },
    { name: 'x / y / w / h', type: 'number', desc: '本次窗口的左上角与宽高（已按世界边界钳制后的实际值）。' },
    { name: 'fogEnabled', type: 'boolean', desc: '战争迷雾开关 fog_enabled 的当前值（v97，AISLG-232）。关闭时望楼照建但不产生视野效果，客户端据此注明「迷雾未开启」。' },
    { name: 'tiles', type: 'array', desc: '窗口内地块，按 y 行 x 列排序。' },
    { name: 'tiles[].x / tiles[].y', type: 'number', desc: '地块坐标。' },
    { name: 'tiles[].terrain', type: "'plain' | 'grass' | 'forest' | 'hill' | 'desert' | 'marsh' | 'lake' | 'gold_mine'", desc: '地形（v19 新增 gold_mine 金矿：占领产金、掠夺为空池；加成映射见 GET_TILE 的字段说明）。' },
    { name: 'tiles[].kind', type: "'wilderness' | 'npc_city' | 'city'", desc: '地块类别：野地 / NPC 城池 / 玩家城池（主城与分城）。' },
    { name: 'tiles[].faction', type: '{ key, name, nameEn, isLair } | null', desc: '势力归属（v99，AISLG-239）：被某方势力吞并的 NPC 城给 { key, name, nameEn, isLair: false }（守军与可掠夺库存是同等级普通 NPC 城的 1.5 倍，见 GET_FACTIONS；玩家占下后地块转城池、归属消失）；老巢地块给 isLair: true（老巢坐标对全服公开、不受迷雾影响；v101 起本季未灭亡的老巢可以出征 / 侦察，见 FACTION_LAIR_TARGET），这家本季已被攻破时另带 destroyed: true（老巢废墟，本季不能再出征 / 侦察 / 占领）。其余地块、开关 faction_enabled 关闭、以及已探索但不在实时视野内的格（动态信息）为 null。' },
    { name: 'tiles[].fog', type: "'explored' | 'visible'", desc: '战争迷雾（v92，AISLG-224）：visible = 实时视野（与未开迷雾一致）；explored = 已探索但不在视野内（动态字段清空，见 summary）。未探索的格不返回。' },
    { name: 'tiles[].seenAt', type: 'string | null', desc: '已探索的格为上次看到的时间（ISO）；实时视野为 null。' },
    { name: 'tiles[].plunderedAt', type: 'string | null', desc: `最近一次成功掠夺（攻方胜利）的时间（v175，AISLG-392；ISO 8601，与 GET_TILE 同名同口径）：野地距其 ${WILDERNESS_PLUNDER_COOLDOWN_HOURS} 小时、NPC 城距其 ${NPC_CITY_PLUNDER_COOLDOWN_HOURS} 小时内处于全服共享掠夺冷却（基准值，实际受全局时间缩放等比缩短）。仅迷雾关闭或实时视野（visible）格返回真实值（未掠夺为 null）；迷雾开启下的已探索快照（explored）与未探索黄巾营地严格返回 null，不泄露迷雾外实时掠夺动态。` },
    { name: 'tiles[].relic', type: '{ tier, kind } | null', desc: '遗迹（v93，AISLG-227）：实时视野或已探索且未领取的遗迹格才有；tier = common / rare / legendary，kind = granary / lumberyard / quarry / ironworks / caravan / battlefield / treasury / mausoleum。领取后所有人的地图上立刻消失。迷雾关闭时恒为 null。' },
    { name: 'tiles[].facility', type: '{ kind, level } | null', desc: '野地上的设施（v97，AISLG-232）：目前只有望楼 kind = watchtower，level 为已建成等级（1..3）。只要能看到这块地（实时视野或已探索）就能看到有望楼与它的等级——别人想「断你的眼」得先知道眼在哪；**不含建造进度**（进度只有主人能看到，见 GET_STATE 的 city.territory[].facility）。没盖望楼、或还在建第一级时为 null。' },
    { name: 'tiles[].heroSite', type: '{ name, hero, claimed } | null', desc: '名将处所（v93，AISLG-227）：8 位一线在野名将的隐居地，实时视野或已探索才有；name 为处所名（如「茅庐」），hero 为名将名，claimed = true 表示名将已被招揽（已出山，图标变灰）。迷雾关闭时恒为 null。' },
    { name: 'tiles[].famous.firstExplorer', type: 'string | null', desc: '名城首探者用户名（v93，AISLG-227）：尚无人首探为 null；迷雾关闭时该字段缺省。' },
    { name: 'tiles[].level', type: 'number', desc: `野地等级（1..${WILDERNESS_LEVEL_MAX}）或 NPC 城池等级（1..3）；玩家城池为 0。` },
    { name: 'tiles[].owner', type: 'object | null', desc: '占领者（占领野地或城池地块归属的城池）：{ accountId, username, cityId, cityName, nobility, nobilityName, displayTitle, champion, mainCity, ally, relation, canAssist }；v119（AISLG-271）新增 displayTitle（该账号自动挑选的 1 个称号原文，没有称号为 null；已探索但不在实时视野内的格恒为 null）、champion（有任意一个冠军称号，亚军 / 季军不算）与 mainCity（这座城是该账号的主城：主城 = 最早创建的城）；relation（v77）= self / ally / friendly / hostile / neutral；无主为 null。canAssist（v95，AISLG-226）= 你现在能否向该占领者协防：同联盟或友盟为 true；自己、解除友好后 24 小时冷却期（relation 仍为 friendly，只为不能互打）、中立、敌对均为 false，与 MARCH task=assist 的校验一致。ally（v67，AISLG-182）= 占领者与你同属一个联盟（盟友，自己的地块为 false）：盟友的城池 / 野地不能掠夺、抢占、占领，也不能侦察（返回 ALLY_NOT_ATTACKABLE）。' },
    { name: 'tiles[].garrison', type: 'number', desc: '地块驻军总数；未占领野地为 0（原住守军不计入驻军总数；其编成见 GET_TILE 的 nativePower 与侦察）；NPC 城池需侦察（v17）：未侦察为 0，已侦察为最近一次侦察快照的总数。' },
    { name: 'tiles[].npcStockTier', type: "'rich' | 'normal' | 'low' | 'empty' | null", desc: "NPC 城池库存档位（v23 新增，AISLG-55）：相对该城初始库存——rich 丰厚（>60%）/ normal 一般（20%–60%）/ low 见底（<20%）/ empty 已空；只给档位不给精确数值（精确库存仍要走 SCOUT 侦察）；非 NPC 城为 null。掠夺后档位随库存变化，全服看到的档位一致。" },
    { name: 'tiles[].camp', type: 'object | null', desc: '黄巾营地 / 张角老巢（v29，AISLG-76）：地块上有进行中的营地时给出 { tier: small|medium|large|boss, label, level 守军强度对应的野地等级口径, garrisonTotal { min, max } 守军总兵力大概范围（当前存量 ±20%）, nextGrowAt 下次升档时刻（大营 / 老巢为 null）, boss? { stage: outer|keeper, recoversAt } }；其余为 null。营地格不显示野地原住守军，出征用 MARCH 掠夺任务（占领被拒）。详见 GET_YELLOW_TURBAN。' },
    { name: 'tiles[].wildFamous', type: 'boolean', desc: '在野名将标记（v54，AISLG-144）：该野地落有**本账号还没拥有**的在野名将（公开，名字与属性需侦察）。v104（AISLG-245）起按账号判：本账号已拥有该名将后标记撤下，别的账号看到的不受影响；名将归属见 GET_HEROES 的 famousClaims。这类野地不能被占领（task=occupy 返回 WILD_HERO_UNOCCUPIABLE）。' },
    { name: 'tiles[].reserve', type: 'object | null', desc: '野地储量（v61，AISLG-165）：{ tier 档位 ample 充足 >60% / normal 一般 20%–60% / depleted 枯竭 <20%（所有人可见）, current 当前储量, cap 上限, eta { kind empty 预计采空 / full 预计回满, at } }；current / cap / eta 仅归属方与侦察过该地块的账号可见，其余为 null。储量与上限为基准单位（bonusRate、gatherRate 同口径）；采集与恢复速率随 time_scale 放大，eta 为真实时刻（采空 / 回满随之缩短）。非野地为 null。' },
    { name: 'tiles[].famous', type: 'object | null', desc: '名城信息（v24 新增，AISLG-56）：{ name 名城名, stage 当前阶段（outer 外围阶段须先清外围 / keeper 外围已清、可攻城守并占领）, bonusPercent 占领后的独占加成（该城产量 +N%）, recoversAt 城守阶段外围恢复满编的时刻（超时无人攻下城守则恢复；外围阶段为 null）, effect 占领后的名城独有效果 { kind wall / tower / territory / march / warehouse, percent, resources 仅 territory 有：野地产出的资源列表，其余为 null }（v62，AISLG-166） }；全图 8 座名城，对全服可见；非名城为 null。' },
  ],
  errors: [],
  examples: [
    {
      caption: '查询主城周边窗口',
      request: { op: Op.GET_WORLD_MAP, seq: 5 },
      responses: [
        {
          op: Op.GET_WORLD_MAP,
          seq: 5,
          ok: true,
          data: {
            size: WORLD_SIZE,
            x: 10,
            y: 14,
            w: DEFAULT_MAP_WINDOW,
            h: DEFAULT_MAP_WINDOW,
            tiles: [TILE_WILDERNESS, TILE_NPC_CITY],
          },
        },
      ],
    },
    {
      caption: 'w/h 非法（0 视为未提供、取缺省；起点越界按边界钳制——不返回错误，v17）',
      request: { op: Op.GET_WORLD_MAP, seq: 16, data: { x: 500, y: 500, w: 0 } },
      responses: [
        {
          op: Op.GET_WORLD_MAP,
          seq: 16,
          ok: true,
          data: {
            size: WORLD_SIZE,
            x: 0,
            y: 0,
            w: DEFAULT_MAP_WINDOW,
            h: DEFAULT_MAP_WINDOW,
            tiles: [],
          },
        },
      ],
    },
  ],
  agentNote: '探索与选目标的基础：先用它看周边野地等级、NPC 城池位置与实时视野内的掠夺冷却（v175 tiles[].plunderedAt，可避免逐格 GET_TILE 撞限流），需要驻军明细或收益预览再 GET_TILE，最后 MARCH 出征。窗口参数非法时按缺省处理，不会报错。',
};

export const REQUEST_GET_MAP_OVERVIEW: RequestOpDoc = {
  kind: 'request',
  name: 'GET_MAP_OVERVIEW',
  title: '查询世界小地图总览（v58；v174 新增可选 includeNpc）',
  preAuth: false,
  summary: `返回全图的城池点位，供小地图一次看全局（AISLG-160）。可选请求参数 includeNpc（v174，AISLG-384）。只含城池（不含野地、黄巾营地与行军）：本方主城 / 分城（side=own）、同联盟盟友的城池（ally，v67 AISLG-182）、他方非盟友的玩家城池（enemy）、NPC 城池（npc）、未被占领的名城（famous，名城被占领后按玩家城池口径归属）。点位为 [x, y, side] 的紧凑元组，按 y 行 x 列排序；城池约万级，整包较大，客户端宜按需拉取（如小地图展开时）并保持低频刷新（几十秒一次）。归属按请求账号区分本方 / 他方，地图数据全服公开，不做侦察门控。 迷雾开启时（v92）：实时视野内的城与战力榜前 20 名的主城始终显示；已探索的城按上次看到的归属显示；未探索的城不显示，8 座名城未探索时在锚点显示 side = famous_rumor（大致方位，不是真实坐标）。响应多出 exploredChunks（10,000 位 base64，1250 字节，区块下标 floor(y/10)*100+floor(x/10)，第 i 位在字节 i>>3、掩码 1<<(i&7)）与 exploredPercent（探索进度 %）。关闭时响应与之前完全一致（无这两个字段，全图城池）。v174（AISLG-384）：可选 includeNpc（缺省 / true 兼容旧客户端与 Agent；false 仅省略最终归属 side=npc 的普通 NPC 城点位，名城 / 玩家城 / 友盟 / 遗迹 / 名将处所 / 迷雾历史快照与探索位图 / 进度均保留），网页小地图显式传 false；非布尔值返回 INVALID_PARAMS。`,
  requestFields: [
    { name: 'includeNpc', type: 'boolean', desc: '可选（v174，AISLG-384）。是否返回普通 NPC 城点位（side=npc）：缺省 / true 返回全部结果，false 仅在最终输出时省略普通 NPC 城（不改变名城、玩家城、遗迹 / 名将处所、迷雾快照与探索位图 / 进度）；非布尔值返回 INVALID_PARAMS。' },
  ],
  dataFields: [
    { name: 'size', type: 'number', desc: `世界边长（世界为 size×size 方格，当前 ${WORLD_SIZE}）。` },
    { name: 'at', type: 'string', desc: '统计时刻（ISO 8601）。' },
    { name: 'exploredChunks', type: 'string', desc: '迷雾开启时才有（v92）：已探索区块位图，base64（1250 字节）。' },
    { name: 'exploredPercent', type: 'number', desc: '迷雾开启时才有（v92）：已探索区块占全图的百分比，保留 1 位小数。' },
    { name: 'cities', type: 'array', desc: "城池点位 [x, y, side] 数组；side 取 'own' | 'ally' | 'friendly' | 'hostile' | 'enemy' | 'npc' | 'famous'（ally 为 v67 同联盟盟友；friendly / hostile 为 v77 友盟 / 敌对联盟成员）。" },
  ],
  errors: ['INVALID_PARAMS'],
  examples: [
    {
      caption: '全图城池点位（旧客户端 / 缺省 includeNpc：本方主城、一座他方城池、一座 NPC 城池、一座未被占领的名城）',
      request: { op: Op.GET_MAP_OVERVIEW, seq: 40 },
      responses: [
        {
          op: Op.GET_MAP_OVERVIEW,
          seq: 40,
          ok: true,
          data: {
            size: WORLD_SIZE,
            at: STARTED_AT,
            cities: [
              [10, 14, 'own'],
              [120, 88, 'enemy'],
              [300, 45, 'npc'],
              [512, 640, 'famous'],
            ],
          },
        },
      ],
    },
    {
      caption: 'includeNpc=false（网页小地图）：仅省略 side=npc 的普通 NPC 城，名城与他方城保留',
      request: { op: Op.GET_MAP_OVERVIEW, seq: 41, data: { includeNpc: false } },
      responses: [
        {
          op: Op.GET_MAP_OVERVIEW,
          seq: 41,
          ok: true,
          data: {
            size: WORLD_SIZE,
            at: STARTED_AT,
            cities: [
              [10, 14, 'own'],
              [120, 88, 'enemy'],
              [512, 640, 'famous'],
            ],
          },
        },
      ],
    },
    {
      caption: 'includeNpc 非布尔值（失败响应无 data）',
      request: { op: Op.GET_MAP_OVERVIEW, seq: 42, data: { includeNpc: 'no' } },
      responses: [
        {
          op: Op.GET_MAP_OVERVIEW,
          seq: 42,
          ok: false,
          error: { code: 'INVALID_PARAMS', message: '请求参数缺失或格式不正确' },
        },
      ],
    },
  ],
  agentNote: '想找城（名城、NPC 城、他人城池）时先用它看全局方位，再用 GET_WORLD_MAP 按窗口取地块详情、GET_TILE 看驻军。它不返回野地，找野地仍用 GET_WORLD_MAP。',
};

export const REQUEST_GET_TILE: RequestOpDoc = {
  kind: 'request',
  name: 'GET_TILE',
  title: '查询地块详情（v12 起；v13 起 NPC 城池详情需侦察）',
  preAuth: false,
  summary: `查询单个地块的作战与收益情报：野地收益预览（占领加成 + 驻军采集的小时速率）、未占领野地的原住守军参考战力（按等级推导的编成，见术语表「原住守军」）、驻军按兵种展开与掠夺冷却时间（v16 plunderedAt）。NPC 城池的驻防构成、可掠夺库存与驻军总数自 v13 起需要侦察：未对该地块发起过 SCOUT 时 tile.npc 为 null、garrison 为 0（v17 起，此前会返回真实总数）、garrisonDetail 全 0；已侦察返回**最近一次侦察的快照**（scoutedAt 为快照时间，不保证实时——重新侦察可刷新）。v23 起野地 / 玩家城池侦察过同样返回 scoutedAt（完整情报快照在 march_completed 事件的 detail.intel，AISLG-62）。`,
  requestFields: [
    { name: 'x', type: 'number', desc: `必填。地块 x，0..${WORLD_SIZE - 1}；越界或缺失返回 INVALID_PARAMS。` },
    { name: 'y', type: 'number', desc: `必填。地块 y，0..${WORLD_SIZE - 1}。` },
  ],
  dataFields: [
    { name: 'tile', type: 'object', desc: '地块详情；字段同 GET_WORLD_MAP 的 tiles[] ，另含以下字段。' },
    { name: 'tile.cityOccupy', type: 'object | null', desc: '实时可见城池（NPC 城或玩家城）的占领资格预览（v158，AISLG-341；v173 AISLG-370 更新为 60 共用分城上限与 500 合计上限）：{ kind（ordinary / fixed / legacy / special / main）, targetGovernment（目标真实官府等级或 NPC 城等级）, denial（账号与目标城维度的拒绝 ErrorCode 或 null；含 BRANCH_LIMIT / TERRITORY_TOTAL_LIMIT；无主 NPC 城保留主城官府与目标等级门槛，AISLG-369 起玩家分城不比较官府等级；出发城等级、保护与外交仍以 MARCH 复核为准） }。野地或迷雾历史快照为 null。' },
    { name: 'tile.garrisonDetail', type: 'object', desc: '地块驻军按兵种展开：未占领野地返回**空对象 {}**（无驻军）；已占领野地按实际驻军展开（仅含有的兵种）；NPC 城池为侦察快照的驻防（未侦察为全 0）；玩家城池为空对象。' },
    { name: 'tile.nativePower', type: 'number', desc: '未占领野地的原住守军规模参考（v24：含该地块固定浮动与战后恢复进度的当前存量；v18 起定位为粗估，不构成胜负预测——它抹平了射程与速度克制；已占领野地、NPC 城池与玩家城池为 0）。' },
    { name: 'tile.wilderness', type: 'object | null', desc: '野地收益预览：{ resource 加成资源, bonusRate 占领加成/小时（= 基线 + 等级 × 每级增量，v21 加成保底：森林/草原/金矿 30+70×等级、平原/丘陵/荒漠 25+55×等级、沼泽 20+40×等级、湖泊 40+80×等级）, gatherRate 当前驻军采集/小时（v61 起受储量约束：储量空时只按恢复速度采集）, reserve 野地储量（v61，同 tiles[].reserve）}；非野地为 null。' },
    { name: 'tile.npc', type: 'object | null', desc: 'NPC 城池情报（v13 需侦察）：{ garrison 驻防按兵种（快照）, stock 可掠夺库存（快照）, scoutDetail / garrisonTotal（v27）}；未侦察或非 NPC 城为 null。**v27 起驻防精度随侦察科技**：scoutDetail=rough（侦察科技 Lv0–2）时 garrison 全 0，只有 garrisonTotal { min, max } 给总兵力约数（真实 ±20%）；kinds（Lv3–5）给兵种明细、各兵种数量为近似值（真实 ±20%，同一地块固定不变）；exact（Lv6+）精确。历史情报无 scoutDetail 字段，视为 exact。' },
    { name: 'tile.facilityBuilding', type: '{ toLevel, finishAt } | null', desc: '望楼的建造 / 升级进度（v97，AISLG-232）：**只有占着这块地的城的主人能看到**（toLevel 为目标等级、finishAt 为完成时刻 ISO 8601），其余账号为 null；没有进行中的工程也为 null。' },
    { name: 'tile.scoutedAt', type: 'string | null', desc: '最近一次侦察该地块的时间（ISO 8601，任意地块类型；v23 起非 NPC 城也返回）；从未侦察为 null。' },
    { name: 'tile.assists', type: 'array | null', desc: '（v74，AISLG-194）城池的协防部队：{ id, accountId, username, fromCityId, fromCityName, troops（全兵种计数）, arrivedAt, initiator }。自己的城与盟友的城可见；其他人的城为 null（外人侦察只能看到计入守军总数的兵力）。' },
    { name: 'tile.durability', type: 'number | null', desc: '他人分城的当前城防值（v40 AISLG-124；v165 AISLG-346 调整）：0..100，按「免战截止前不回涨、之后每小时 +5」惰性结算展示；非 null 即可被 task=occupy 攻打的分城，归零一击换主。主城 / 野地 / NPC 城 / 自己的城为 null。' },
    { name: 'tile.protection', type: 'object | null', desc: '玩家城与他人占领野地的保护状态（v38 / v39 / v158）：{ newbieUntil 新手保护截止（含其野地）, truceUntil 被动免战截止（仅城池；野地恒 null——城级免战不保护野地）, shieldUntil 主动免战截止（含其野地）, itemTruceUntil（v158，可选，仅城池：免战牌生效截止，不防 NPC 与势力）, ownerChangedUntil 换主保护截止（仅野地：刚被抢占后 1 小时基准随缩放，期间玩家与 NPC 都不能再抢） }，任一截止时刻未到即受保护（MARCH 被拒，错误码与时限见 MARCH）；非玩家目标为 null，自己的城池仅在 itemTruceUntil 生效时返回含该字段的对象。到期自动失效，无事件。' },
    { name: 'tile.famousExpiresAt', type: 'string | null', desc: '名城任期到期时刻（v111，AISLG-259；ISO 8601）：被玩家占领的名城格才有值，到期该城重归无主（变成无主 NPC 名城）；其余地块为 null。' },
    { name: 'tile.bannedUntil', type: 'string | null', desc: '本账号在这座名城上的到期封禁截止（v111，AISLG-259；ISO 8601）：因任期届满失去这座城的原主人 48 小时内不能再占回它（期间 MARCH task=occupy 返回 FAMOUS_BANNED，掠夺与打外围不受限）；没封禁 / 与本次请求账号无关为 null。' },
    { name: 'tile.reserve', type: 'object | null', desc: '野地储量（v61，AISLG-165）：{ tier 档位 ample 充足 >60% / normal 一般 20%–60% / depleted 枯竭 <20%（所有人可见）, current 当前储量, cap 上限, eta { kind empty 预计采空 / full 预计回满, at } }；current / cap / eta 仅归属方与侦察过该地块的账号可见，其余为 null。储量与上限为基准单位（bonusRate、gatherRate 同口径）；采集与恢复速率随 time_scale 放大，eta 为真实时刻（采空 / 回满随之缩短）。非野地为 null。' },
    { name: 'tile.wildFamousIntel', type: 'object | null', desc: '在野名将情报（v54，AISLG-144）：本账号还没拥有的在野名将所在野地才有 { scouted, name, attrs { lead, force, wit } }（v104 起按账号判）；未侦察过时 scouted=false、name / attrs 为 null，侦察后（SCOUT 完成）给出名字与三项属性。其余为 null。' },
    { name: 'tile.plunderedAt', type: 'string | null', desc: `最近一次成功掠夺（攻方胜利）的时间（v16；v175 起实时视野地图摘要同步透出同名同口径字段，ISO 8601）：野地距其 ${WILDERNESS_PLUNDER_COOLDOWN_HOURS} 小时、NPC 城距其 ${NPC_CITY_PLUNDER_COOLDOWN_HOURS} 小时内处于全服共享掠夺冷却（基准值，实际受全局时间缩放等比缩短；MARCH task='plunder' 被拒，PLUNDER_COOLDOWN）；从未被掠、以及迷雾开启下仅已探索（explored）或未探索黄巾营地恒为 null。` },
  ],
  errors: ['INVALID_PARAMS', 'TILE_UNEXPLORED'],
  examples: [
    {
      caption: '查看一块 3 级森林野地（未占领）',
      request: { op: Op.GET_TILE, seq: 6, data: { x: 12, y: 17 } },
      responses: [
        {
          op: Op.GET_TILE,
          seq: 6,
          ok: true,
          data: {
            tile: {
              ...TILE_WILDERNESS,
              garrisonDetail: {},
              nativePower: armyPower(nativeGarrison(3)),
              wilderness: {
                resource: 'wood',
                bonusRate: wildernessBonusRate('forest', 3),
                gatherRate: 0,
              },
              npc: null,
              scoutedAt: null,
              plunderedAt: null,
              wildFamousIntel: null,
            },
          },
        },
      ],
    },
    {
      caption: '坐标缺失（失败响应无 data）',
      request: { op: Op.GET_TILE, seq: 17, data: { x: 60 } },
      responses: [
        {
          op: Op.GET_TILE,
          seq: 17,
          ok: false,
          error: { code: 'INVALID_PARAMS', message: '请求参数缺失或格式不正确' },
        },
      ],
    },
  ],
  agentNote: `出征评估（v18 起改道）：参考战力只作规模粗估，不能用来预测胜负——它完全抹平了射程与速度克制（纯近战打守城远程可能全场 0 输出）。正确路径：① 对照「兵种与战斗属性」评估编队结构（前排承伤 + 远程输出 + 高速反远程，射程与速度见属性表）；② 野地守军编成按等级推导（见术语表「野地」），NPC 城池先 SCOUT 拿驻防快照（含 wallDefensePercent）；③ 战后用战报（GET_BATTLE_REPORTS）的逐回合统计复盘。参考战力数值（TROOP_POWER，含二期与 v64 名城专属兵）：${TROOP_KINDS.map((kind) => `${TROOP_INFO[kind].label} ${TROOP_POWER[kind]}`).join(' / ')}。`,
};

export const REQUEST_MARCH: RequestOpDoc = {
  kind: 'request',
  name: 'MARCH',
  title: '出征 / 调兵 / 运输（从主城派兵，v12 起；v16 新增掠夺 / 占领任务；v26 新增运输任务）',
  preAuth: false,
  summary: `从账号主城派出部队前往目标地块，到达后由服务端自动结算。编队 troops 按兵种给出数量（至少一种 > 0），发起时立即从城内驻军扣减；行军时长 = Chebyshev 距离 × 每格秒数（基准 ${DEFAULT_MARCH_SECONDS_PER_TILE} 秒/格，占位）÷ **编队最慢兵种的行军速度系数**（斥候 ×2、轻骑兵 ×1.5、铁骑兵 ×1.2、辎重车与步兵等 ×1.0、床弩/冲车 ×0.6）÷（1 + 行军科技加成，v27 每级 +5%；v30 AISLG-83：自己城池之间的调兵 / 运输再加出发城**驿站**加成，每级 +10%、10 级翻倍，出征野地 / NPC 城等其他目标不受影响，运输往返与失效返程同吃出发城驿站），**总时长**再 ÷ 全局时间缩放、向上取整、最少 1 秒（见文档头部；不是先把每格缩放取整再乘格数）。以响应里的 arriveAt 为准。v16 新增可选 **task**：\`plunder\`（掠夺，**缺省值**）或 \`occupy\`（占领）——只作用于野地与 NPC 城目标，侦察 / 调兵 / 增援忽略 task。目标与结算：**无主野地**按 task 掠夺或占领（战斗 vs 原住守军）；**本账号占领的野地** = 增援驻军（不战斗）；**未被占领的 NPC 城池**可掠夺；v173（AISLG-370）起普通随机 NPC 城与固定城共用 60 座分城上限（取消普通分城 5 座限制；不含主城与存量旧名城），除主城外的城池加全部城所属野地合计最多 500（TERRITORY_TOTAL_LIMIT），特殊 NPC 城（势力城）与旧名城仍不可占领（task=occupy 返回 NPC_CITY_NOT_OCCUPIABLE）；**本账号分城** = 调兵（不战斗，到达并入该城驻军）；**发起前校验校场（v30，AISLG-80；v117 AISLG-269 改取较小值；v130 AISLG-297 扩大 5 倍）**：本城同时在外的部队数（行军中含返程 + 驻守野地，不计城内驻军）已达上限（上限 = max(1, min(校场等级, 本城官府等级)) × 5，未建校场 / 未建官府按保底 5 支，每级 +5 支，满级 20 为 100 支）时返回 DEPLOY_LIMIT，SCOUT 同；玩家城池（他人的）、他人占领地块与出发主城本身不可作为目标（玩家对抗随后续阶段开放）。**v38（AISLG-122，玩家对抗一）开放掠夺他人城池**：主城与分城都能打、不用宣战，战斗与 NPC 打主城同口径的守城战（城墙、城防科技、箭塔、守方城守全部生效），发起即给守方推送来袭预警（PUSH_ATTACK_WARNING，预警窗口 = 行军时长，敌情按守方烽火台分档）；守方处于新手保护返回 NEWBIE_PROTECTED、免战中返回 TARGET_IN_TRUCE（均附 until / retryAfterSeconds），攻方自己的主动免战生效中返回 SELF_TRUCE_ACTIVE（打野地 / NPC 不受限）；**task=occupy 对他人分城开放（v40，AISLG-124，玩家对抗三）**：主城仍返回 TASK_INVALID_FOR_TARGET（永不可占领，只能被掠夺）。分城占领资格（AISLG-369 起不比较出发城与目标城官府等级，也不要求主城官府 ≥ 3；含普通分城、固定城与玩家持有的旧名城）：只保留 60 座分城共用名额 BRANCH_LIMIT、500 合计上限 TERRITORY_TOTAL_LIMIT 与旧名城资格（FAMOUS_LIMIT / FAMOUS_BANNED）；v173（AISLG-370）起普通分城与固定城共用上限 60（不含主城 / 旧名城，取消普通分城 5 座限制），发起时初核、到达时在账号顾问锁内复核，不满足则只降城防值不换主（事件 battle_won 记 occupied=false 与 denial）。固定城真实官府等级（含邺城 25 级）与产出不变。守城战打赢一次（守军全灭）城防值 −40，攻方幸存冲车占比每 1% 再 +1.5（最多 +15，满额 55）；**未换主时（城防 > 0 或名额不足）按普通 PvP 掠夺口径带走 50% 资源（向下取整，仍受仓库保护、等级差衰减与幸存部队负重约束，随残部返程入账出发城，战报 pvp_conquest 与事件记 loot），掠夺打赢不降城防**；城防降到 0 且仍满足其他攻城条件时当场换主（整城剩余资源归新主，不重复掠夺；详见「玩家对抗与城防值」一节与 GET_TILE 的 tile.durability）；v158（AISLG-340）起、v165（AISLG-346）减半，打赢且未易主时，仅该城按结算时已建成的官府等级产生被动免战：1～3 级 15 分钟、4～6 级 30 分钟、7～9 级 60 分钟、10～12 级 90 分钟、13 级及以上 120 分钟（正常倍速基准，随 timeScale 缩放一次）。在建官府升级不计入等级，之后官府升级不改变已写入的截止，下次攻破时重新按新等级计算；已有保护仍按原截止。免战内城防不回涨、结束后每满一小时回涨 5 至满（受维修科技加成，10 级 7.5 点/小时）。在途到达时守方进入保护 / 免战则扑空返程（事件 outcome=aborted 附 cause）。**v39（AISLG-123，玩家对抗二）开放抢占他人占领的野地**：task='occupy'（缺省 plunder 返回 TASK_INVALID_FOR_TARGET——地里没有存货可抢）；野地战无城墙 / 箭塔 / 城守，守方 = 地块驻军，守方没留驻军不打、直接拿下（无战报）；发起即给守方推 PUSH_ATTACK_WARNING（target='wilderness'，敌情按其所属城烽火台分档），预警期间可向该地块增援（MARCH 打自己的地块 = 增援）；守方处于新手保护（NEWBIE_PROTECTED）或主动免战（TARGET_IN_TRUCE）时其全部野地不可被抢，但守方某座城的被动免战只保护城本身、不保护野地；地块处于换主保护期（被抢占后 1 小时基准随缩放）返回 TILE_PROTECTED；攻方自己的主动免战生效中同样不能抢（SELF_TRUCE_ACTIVE）。**抢占结算**：打赢且出发城占领名额（官府等级）有空 → 地块易主、幸存部队驻守并获得加成、地块进入换主保护（1 小时基准随缩放，玩家与 NPC 都不能再抢）；名额已满 → 守方照样失地（wilderness_lost cause=conquest）、地块变无主（不设保护）、攻方幸存返程（事件 battle_won 记 occupied=false / denial=TERRITORY_LIMIT）；打输 → 守方继续占领，攻方残部返程；战报 kind='pvp_wilderness' 攻守双方各一份。**到达复核口径（v39）**：到达时地块已无主（对方召回等）→ 扑空返程（aborted，cause=target_gone）；已易主第三人 → 扑空返程（aborted，cause=owner_changed）；已归本账号 → 转增援并入驻军。战斗为多回合推进结构（速度与射程影响接敌、城墙为守方提供受击减免；具体算法不对外公开，机制概览见术语表「战斗」、兵种数值见「兵种与战斗属性」）；攻方歼灭守方获胜、胜方幸存 ≥ 1，攻方战败（全灭或回合耗尽）时幸存部队撤回出发城。**兵力占比对称折算战损（v103 起，AISLG-244；v105 扩到所有战斗、攻守对称，AISLG-246）**：所有用战斗引擎结算的战斗都按同一条规则折算战损，攻守双方各算各的——对每一方，r = 本方参考战力 ÷ 对方参考战力，r ≤ 3 时不变，r > 3 时本方各兵种损失按 round(原损失 × 3 / r)（四舍五入、不多于原值），带越多兵战损越低（此前堆过 2 倍后战损几乎不再下降）；对方参考战力为 0（空守军）不折算。胜负 / 回合数 / 逐回合战报 / 战利品 / 掠夺与占领结算都不变，被碾压的一方 r < 1/3 战损不变，所以只会减少强者一方的损失。**掠夺结算（task=plunder）**：野地奖励池 = 地形对应资源 × ${PLUNDER_POOL_RESOURCE_PER_LEVEL} × 等级 + 金币 × ${PLUNDER_POOL_GOLD_PER_LEVEL} × 等级（v21 掠夺含金，AISLG-31；金矿 gold_mine 保持空池——金矿定位占领生息）；NPC 城 = 持久化库存（v21 起含金币；库存不再生、掠空后无收益）。实际带走量按**幸存部队负重**装填（Σ 数量 × 单兵 carry，v27 起再 × 负重科技加成（每级 +5%，向下取整）；运输任务的负重上限同口径：辎重车 ${TROOP_CARRY.supply_wagon}（民夫 10 倍）、民夫 ${TROOP_CARRY.porter}、斥候/刀盾兵 ${TROOP_CARRY.scout}、轻骑兵 ${TROOP_CARRY.cavalry}，其余 ${TROOP_CARRY.militia}（床弩/冲车 0），占位），按**金→粮→木→石→铁**顺序装满即止，立即入账出发城（不钳储量上限）；不改归属、幸存部队返程；成功掠夺的地块进入全服共享冷却（v151，AISLG-332：野地 ${WILDERNESS_PLUNDER_COOLDOWN_HOURS} 小时，NPC 城 ${NPC_CITY_PLUNDER_COOLDOWN_HOURS} 小时；沿用已有 plunderedAt 计算，野地储量继续按原速率恢复）（基准，受全局时间缩放；发起时校验 PLUNDER_COOLDOWN——v22 起该失败附 retryAfterSeconds（冷却截止 − 当前时刻，等满后重发必然受理；在途到达仍战斗但资源为零）。**掠夺玩家城（v38，AISLG-122）**：可抢池 = 城内资源先扣仓库保护（粮/木/石/铁 各保护 1000×仓库等级，金币不受保护），再乘单次比例上限（四资源 45%、金币 15%，v42 AISLG-126 校准拍板）与等级差衰减（出发城官府比目标城官府高 5 级起每多 1 级收益 −15%、最低 25%——大号打小号不禁止但收益递减），最后仍按幸存部队负重装填；攻破（守军全灭）后该城进入 4 小时（基准，随缩放）被动免战，玩家与 NPC 都不能再打它（GET_TILE 的 tile.protection 可查）；战报 kind='pvp_raid'，攻守双方各得一份；玩家城不受地块掠夺冷却限制（免战即冷却）。**名城（v24，AISLG-56，GET_TILE / 地图的 famous 字段标识，全图 8 座）分两阶段**：外围阶段对其出征（掠夺 / 占领都一样）打的是外围驻军（野战无城墙），打赢 = 外围清空、名城进入城守阶段（事件 battle_won 含 stage='outer'、outerCleared=true、recoversAt），无战利品；城守阶段（限时，超时外围恢复满编）再出征攻城守——task=plunder 掠夺其库存，task=occupy 占领并变分城（以名城命名、产量 +20%；v143 起计入当前持有数但不再受分城数量上限）；外围未清时对其 task=occupy 返回 OUTER_NOT_CLEARED。名城守军 = 同等级普通 NPC 城 × 3（外围与城守各一半）。**名城任期轮换（v111，AISLG-259）**：每账号同一时间最多占 1 座名城（已有时 task=occupy 返回 FAMOUS_LIMIT），任期 7 天（按全局时间缩放；GET_STATE 的 city.famousExpiresAt 与地图 / GET_TILE 的 tile.famousExpiresAt 给出到期时刻）。任期届满该城重归无主 NPC 名城（外围满编 + 城守守军），城里驻军、该城名下野地驻军与在外部队回原主人主城，建筑、库存与建造 / 征兵 / 研究队列随城作废不退（与主动放弃分城一致）；到期前 24 小时 / 1 小时各推一次提醒（事件 famous_expiring，stage 1 / 2），到期写事件 famous_expired 与全服播报 famous_expired。到期失去这座城的原主人 48 小时内不能再占回它（新错误码 FAMOUS_BANNED，附 bannedUntil 与 retryAfterSeconds；tile.bannedUntil 可预查），但可以占其他名城，也可以打这座城的外围 / 掠夺。被玩家打下来不算到期：新主人任期重新从 7 天算，原主人不受封禁限制。**占领 NPC 城（task=occupy，v24；v173 AISLG-370 调整上限）**：普通随机 NPC 城与本季固定城（GET_STATE 的 fixedCities）共用 60 座分城上限（取消普通分城 5 座限制；超限返回 BRANCH_LIMIT；主城与旧名城不计入）；除主城外的城池加全部城所属野地合计最多 500（超限返回 TERRITORY_TOTAL_LIMIT）；特殊 NPC 城（势力城）与旧名城不可新增占领（返回 NPC_CITY_NOT_OCCUPIABLE）。可占领目标需同时满足——主城官府 ≥ 3 级（GOVERNMENT_TOO_LOW，仅无主 NPC 城；玩家分城不适用）；普通与固定分城合计 < 60（BRANCH_LIMIT）；非主城 + 全部所属野地合计 < 500（TERRITORY_TOTAL_LIMIT）；目标 NPC 城等级 ≤ 出发城的官府等级（TARGET_LEVEL_TOO_HIGH，仅无主 NPC 城；玩家分城不比较等级）；本账号不在该城的放弃冷却内（DISCARD_COOLDOWN，仅无主 NPC 城）。固定城不走旧名城限制：不校验每账号 1 座名城、任期封禁与爵位门槛；旧名城的两阶段、每账号 1 座、到期封禁与爵位规则保持不变。发起时初核，Worker 到达时在锁内复核（不满足则胜利后不建分城、幸存部队返程，事件 battle_won 记录 occupied=false 与 denial）。打赢后该城成为分城：接收 NPC 城的建筑与**剩余库存**，幸存部队进城驻守，分城可独立建造 / 征兵 / 出征（城池类协议带 cityId）；固定城以配置里的历史城名建城，编号 / 名字 / 坐标不变；占领不受掠夺冷却限制，不另行掠夺（库存随城移交）。**占领野地结算（task=occupy 目标为野地）**：无一次性战利品；须同时满足全账号分城 + 全部所属野地合计 < 500（TERRITORY_TOTAL_LIMIT）且该城占领野地数低于单城官府等级（TERRITORY_LIMIT，上限 = 官府等级）时改归属、幸存部队驻守并获得持续加成；发起时初核（含他人野地），Worker 到达在账号顾问锁内复核（超限则胜利后不改归属、幸存部队返程，事件记录 occupied=false 与 denial）。**盟友不可攻击（v67，AISLG-182）**：目标城池 / 野地的主人与你同属一个联盟时，掠夺、抢占野地、占领分城一律返回 ALLY_NOT_ATTACKABLE（运输、增援、调兵不受影响）；出发后目标才成为盟友的，部队到达时不开战、原路返回（事件 outcome=aborted，cause=ALLY_NOT_ATTACKABLE）。**协防（v74，AISLG-194）**：task=assist 把部队派进盟友的主城 / 分城驻扎——行军时长与普通行军相同（驿站不加速）；每座城最多接收 5 支、同一账号对同一座城最多 1 支（在途也算，超限 ASSIST_LIMIT），任务占派出城校场名额、耗粮按野外口径（1 倍，城内的 2 倍；v180 AISLG-412）由出发城承担；守城战里与城主驻军合并成守方参战（各方科技只作用于各自部队，城守武将只加成城主部队），战后同一兵种伤亡按开战数量比例分摊（取整余数归城主），派出方会收到一份带 assistLosses 的战报；派出方随时可召回、城主可遣返（DISMISS_ASSIST），退盟 / 被踢 / 解散与分城易主时自动遣返。出发后才退盟的，到达按 ASSIST_NOT_ALLY 原路返回。每场战斗生成一份战报（GET_BATTLE_REPORTS 可查、PUSH_BATTLE_REPORT 推送）。 迷雾（v92，AISLG-224）：目标未探索且不在视野内时（只限 task = plunder / occupy），目标相关的校验（保护、免战、占领资格等）被拒绝也不报错：照常建立行军，响应结构与校验通过时完全一致，且不会向守方发来袭预警、不破除新手保护；到达后由服务端复核——守方仍受保护或目标已不是可打的对象时原路返回（aborted），否则按现有规则结算。兵力不足、出征上限等与目标无关的校验照旧报错。\n\n**指定坐标迁城后的 PvE（v142，AISLG-315）**：${MOVE_CITY_PVE_RULE}`,
  requestFields: [
    { name: 'x', type: 'number', desc: `必填。目标地块 x，0..${WORLD_SIZE - 1}。` },
    { name: 'y', type: 'number', desc: `必填。目标地块 y，0..${WORLD_SIZE - 1}。` },
    { name: 'troops', type: 'object', desc: '必填。按兵种的派出数量（未知兵种、负数、非整数或全 0 返回 INVALID_PARAMS）；超过城内驻军返回 INSUFFICIENT_TROOPS。' },
    { name: 'task', type: "'plunder' | 'occupy' | 'transport' | 'assist'", desc: '可选（v16）。出征任务：plunder=掠夺（缺省）、occupy=占领（野地占领驻守；NPC 城占领变分城，v24）、transport=运输（v26，AISLG-79，目标只能是本账号的另一座城，须同时带 cargo）、assist=协防（v74，AISLG-194，目标只能是盟友的主城 / 分城；到达后驻扎在对方城里，守城时与城主驻军合并参战，随时可召回）。plunder / occupy 仅野地与 NPC 城目标接受，assist 仅盟友城接受（非盟友返回 ASSIST_NOT_ALLY，名额满 / 同账号重复返回 ASSIST_LIMIT），非法值返回 INVALID_PARAMS。缺省 plunder 对 v15 及以前不带 task 的客户端是破坏性语义变更（旧式请求从「战斗并占领」变为「掠夺」）。' },
    { name: 'targetId', type: 'string', desc: '可选（v28，AISLG-78）。截击移动目标：NPC 运粮商队或流寇 id（GET_MOVING_TARGETS，玩家交易商队不可截击）；此时 (x, y) 须是该目标路线上正在或将要经过的格（已过去的格 / 不在路线上返回 INVALID_PARAMS；目标不存在 / 尚未出发 / 已消失返回 MOVING_TARGET_GONE），task 被忽略、带 cargo 返回 INVALID_PARAMS。v35（AISLG-112）「到了先埋伏」：目标路线与时刻表固定，发起时即把 arriveAt 定为预计接战时刻 = max(部队到达时刻, 目标进入该格相邻范围（Chebyshev ≤ 1）的时刻)——提前到达的部队原地埋伏等目标经过，无需掐点；到达时目标已走出范围（太晚）仍按到达时刻结算、扑空返程。格式非 UUID 返回 INVALID_PARAMS。' },
    { name: 'heroId', type: 'string', desc: MARCH_HERO_FIELD_DESC },
    { name: 'cargo', type: 'object', desc: `task=transport 时必填（v26）：运送的资源 { gold, wood, food, stone, iron }，各项缺省 0、须为非负整数，总量 ≥ 1（缺失 / 全 0 / 未知键 / 非法值返回 INVALID_PARAMS）；其余任务带 cargo 同样返回 INVALID_PARAMS。总量不得超过所派编队的负重（Σ 数量 × 单兵 carry，辎重车 ${TROOP_CARRY.supply_wagon}、民夫 ${TROOP_CARRY.porter}、斥候/刀盾兵 ${TROOP_CARRY.scout}、轻骑兵 ${TROOP_CARRY.cavalry}，其余 ${TROOP_CARRY.militia}（床弩/冲车 0），与掠夺共用同一张表），超出返回 CARGO_OVER_CAPACITY；出发城现有资源不够返回 INSUFFICIENT_RESOURCES。大兵团跨城补粮优先使用辎重车（supply_wagon，负重 5000 = 民夫 10 倍，行军速度 1.0 与民夫持平，运输到达即时入账且不钳仓库上限）。` },
  ],
  dataFields: [
    { name: 'march.id', type: 'string', desc: '行军 UUID。' },
    { name: 'march.fromCityId', type: 'string', desc: '出发城池（当前恒为主城）。' },
    { name: 'march.x / march.y', type: 'number', desc: '涉及地块坐标：plunder / occupy / scout / transfer / attack = 目标地块；return = 折返涉及的地块。' },
    { name: 'march.troops', type: 'object', desc: '编队（按兵种补全为完整计数）。' },
    { name: 'march.purpose', type: "'plunder' | 'occupy' | 'reinforce' | 'scout' | 'transfer' | 'transport' | 'intercept' | 'return' | 'attack'", desc: '掠夺出征 / 占领出征 / 增援自有野地 / 侦察 / 调兵 / 运输（v26）/ 截击移动目标（v28）/ 返程；attack 仅升级前已发出的在途行军（legacy 结算：金币战利品与 NPC 占领）。' },
    { name: 'march.status', type: "'marching' | 'arrived' | 'returned'", desc: 'marching=行军中；arrived=到达并结算；returned=返程回城。' },
    { name: 'march.initiator', type: "'player' | 'agent'", desc: '发起连接声明的登录类型。' },
    { name: 'march.startedAt / march.arriveAt', type: 'string', desc: '出发与预计到达 / 接战时间（ISO 8601）。截击埋伏中（march.ambushAt 非 null）的 arriveAt 为预计接战时刻。' },
    { name: 'march.ambushAt', type: 'string | null', desc: '截击埋伏开始时刻（v35，AISLG-112）：部队提前到达选定格、原地埋伏等目标经过的时刻；到达即接战 / 太晚扑空与其他行军为 null。' },
    { name: 'march.heroId', type: 'string | null', desc: '随队武将 id（v36，AISLG-114）：带 heroId 出征的行军及其返程行军有值（武将随残部回家），其余为 null。武将占用与状态见 GET_HEROES。' },
    { name: 'march.resolvedAt', type: 'string | null', desc: '实际结算时间；行军中为 null。' },
    { name: 'march.targetId', type: 'string | null', desc: '截击的移动目标 id（v28，AISLG-78）：purpose=intercept 及其撤回后的返程行军有值，其余为 null。' },
    { name: 'march.cargo', type: 'object | null', desc: '随行运送的资源（v26，Resources 形）：运输行军及其被撤回 / 目标失效后的返程行军携带，其余为 null。' },
  ],
  errors: ['INVALID_PARAMS', 'MOVE_CITY_ATTACK_LOCK', 'INSUFFICIENT_RESOURCES', 'CARGO_OVER_CAPACITY', 'DEPLOY_LIMIT', 'MOVING_TARGET_GONE', 'TARGET_NOT_ATTACKABLE', 'INSUFFICIENT_TROOPS', 'PLUNDER_COOLDOWN', 'TASK_INVALID_FOR_TARGET', 'TERRITORY_LIMIT', 'TERRITORY_TOTAL_LIMIT', 'GOVERNMENT_TOO_LOW', 'BRANCH_LIMIT', 'NPC_CITY_NOT_OCCUPIABLE', 'DISCARD_COOLDOWN', 'TARGET_LEVEL_TOO_HIGH', 'OUTER_NOT_CLEARED', 'NEWBIE_PROTECTED', 'TARGET_IN_TRUCE', 'SELF_TRUCE_ACTIVE', 'TILE_PROTECTED', 'ALLY_NOT_ATTACKABLE', 'WILD_HERO_UNOCCUPIABLE', 'FACTION_LAIR_TARGET'],
  examples: [
    {
      caption: `掠夺出征 3 级森林野地（20 义兵 + 4 弓箭兵，约 ${MARCH_TRAVEL_SECONDS}s 后到达）`,
      request: { op: Op.MARCH, seq: 7, data: { x: 12, y: 17, troops: { militia: 20, archer: 4 }, task: 'plunder' } },
      responses: [{ op: Op.MARCH, seq: 7, ok: true, data: { march: MARCH_VIEW } }],
    },
    {
      caption: '占领出征（缺省即掠夺；task=occupy 需显式携带）',
      request: { op: Op.MARCH, seq: 8, data: { x: 13, y: 18, troops: { militia: 20 }, task: 'occupy' } },
      responses: [{ op: Op.MARCH, seq: 8, ok: true, data: { march: { ...MARCH_VIEW, x: 13, y: 18, troops: { ...EMPTY_ARMY, militia: 20 }, purpose: 'occupy' } } }],
    },
    {
      caption: '截击运粮商队：目标 id 来自 GET_MOVING_TARGETS，(x, y) 取其路线上的某一格',
      request: { op: Op.MARCH, seq: 17, data: { x: 21, y: 32, troops: { militia: 30 }, targetId: '9b2f7a10-3c4d-4e5f-8a6b-7c8d9e0f1a2b' } },
      responses: [{ op: Op.MARCH, seq: 17, ok: true, data: { march: { ...MARCH_VIEW, x: 21, y: 32, troops: { ...EMPTY_ARMY, militia: 30 }, purpose: 'intercept', targetId: '9b2f7a10-3c4d-4e5f-8a6b-7c8d9e0f1a2b' } } }],
    },
    {
      caption: '运输：从主城向分城 (13,18) 运 800 粮 + 300 木（5 个民夫负重 2500）',
      request: { op: Op.MARCH, seq: 11, data: { x: 13, y: 18, troops: { porter: 5 }, task: 'transport', cargo: { food: 800, wood: 300 } } },
      responses: [{ op: Op.MARCH, seq: 11, ok: true, data: { march: { ...MARCH_VIEW, x: 13, y: 18, troops: { ...EMPTY_ARMY, porter: 5 }, purpose: 'transport', cargo: { gold: 0, wood: 300, food: 800, stone: 0, iron: 0 } } } }],
    },
    {
      caption: '他人占领的地块被拒（附当前城池状态）',
      request: { op: Op.MARCH, seq: 9, data: { x: 5, y: 5, troops: { militia: 10 } } },
      responses: [
        {
          op: Op.MARCH,
          seq: 9,
          ok: false,
          error: { code: 'TARGET_NOT_ATTACKABLE', message: '该目标当前不可出征（地图外、自己的出发城或他人占领的地块等）' },
          data: { city: { id: CITY_ID, army: EMPTY_ARMY, marches: [], territory: [] } },
        },
      ],
    },
    {
      caption: '掠夺冷却中的地块被拒（PLUNDER_COOLDOWN）',
      request: { op: Op.MARCH, seq: 10, data: { x: 12, y: 17, troops: { militia: 10 }, task: 'plunder' } },
      responses: [
        {
          op: Op.MARCH,
          seq: 10,
          ok: false,
          error: { code: 'PLUNDER_COOLDOWN', message: '该地块处于掠夺冷却中（已被成功掠夺，冷却未结束，无法再次发起掠夺）' },
        },
      ],
    },
  ],
  agentNote: `到达结算产生 march_completed 事件（purpose=plunder 时 outcome=plunder_won：含 loot 战利品、carry 负重、returning 返程行军 id；purpose=occupy 时 outcome=battle_won：含 occupied（false 时附 denial：野地为 TERRITORY_TOTAL_LIMIT / TERRITORY_LIMIT 或 WILD_HERO_UNOCCUPIABLE（在野名将所在野地不可占领，v104），NPC 城为 NPC_CITY_NOT_OCCUPIABLE（特殊 NPC 城或旧名城不可占）/ GOVERNMENT_TOO_LOW / BRANCH_LIMIT（普通与固定分城已满 60 座，v173）/ TERRITORY_TOTAL_LIMIT（分城与野地合计已满 500，v173）/ TARGET_LEVEL_TOO_HIGH / DISCARD_COOLDOWN（旧名城另有 FAMOUS_LIMIT 已占名城 / FAMOUS_BANNED 到期封禁中，v111；固定城不走旧名城限制但计入 60 与 500）；NPC 城占领成功另含 cityId）），战斗另生成战报。掠夺量由幸存部队的负重封顶——想多带资源就多派民夫（单兵 carry ${TROOP_CARRY.porter}，其余兵种 ${TROOP_CARRY.archer}–${TROOP_CARRY.cavalry}）；**攻占他人分城（task=occupy）建议编入冲车（siege_ram）**：不带冲车单波只扣 40 城防（满城防 100 需 3 波、跨 2 个被动免战周期，易被守方开免战化解），幸存冲车数占总幸存单位 ≥ 7% 即可每波扣 ≥ 50 城防（≥ 10% 拿满 55）实现 **2 波破城**，同时战斗中削弱城墙减伤最高 80%。同一野地 ${WILDERNESS_PLUNDER_COOLDOWN_HOURS} 小时、同一 NPC 城 ${NPC_CITY_PLUNDER_COOLDOWN_HOURS} 小时（基准）只能获得一次掠夺收益（GET_TILE 的 plunderedAt 可判冷却截止），占领不受冷却限制；无主 NPC 城仍受主城官府 ≥ 3 与出发城官府 ≥ 目标城等级限制，玩家分城不受官府等级限制（AISLG-369）。**黄巾营地 / 老巢（v29，AISLG-76）**：目标格有进行中的营地（TileView.camp 非 null）时，MARCH 的掠夺任务即清剿营地——野战（无城墙）打营地当前守军（战后存量每小时恢复 25%），歼灭的黄巾单位数累计为贡献（输赢都算）；普通营地打赢消失并按幸存部队负重（含负重科技）装填掉落池（金 + 四资源）即时入账，清剿数 +1，达到 80% 出现老巢；老巢外围阶段打赢 = 外围清空（无战利品，限时内进入城守阶段），城守阶段打赢 = 老巢被击破（掉落 + 首杀播报 + 事件收场）；输方幸存部队撤回。task=occupy 返回 TASK_INVALID_FOR_TARGET，不受掠夺冷却限制。战报 kind='yellow_turban'，事件 march_completed 的 outcome=camp_won / camp_lost / boss_outer_cleared / boss_won（含 killed 歼敌数、campTier、stage）。**截击移动目标（带 targetId，v28，AISLG-78；v35 AISLG-112 改为「到了先埋伏」）**：目标路线与时刻表固定，发起时就把 arriveAt 定为预计接战时刻 = max(部队到达时刻, 目标进入选定格相邻范围（Chebyshev 距离 ≤ 1）的时刻)——部队提前到达则原地埋伏（MarchView.ambushAt 为埋伏开始时刻）等目标经过再开打，不必掐点；到达时目标已走出范围（太晚）→ 按到达时刻结算、「扑空」返程。接战为野战（无城墙，守军即目标守军，打赢目标消失，按幸存部队负重（含负重科技）装填其携带的资源即时入账，不钳储量上限；打输幸存部队撤回、目标原样留存）；目标已被他人击败或过时 → 「目标消失」，不接战、部队返程。埋伏期间部队照常占校场名额、按在外口径耗粮，可 RECALL_MARCH 撤回。三种结果都有战报（kind='intercept'，扑空 / 消失时 contact='missed' / 'gone'、endReason='no_contact'、rounds=0）与 march_completed 事件（outcome=intercepted / intercept_lost / intercept_missed / intercept_gone）。**运输（task=transport，v26，AISLG-79；v145 加强运粮引导）**：目标必须是本账号的另一座城（出发城自身 / 野地 / NPC 城 / 他人城池返回 TASK_INVALID_FOR_TARGET）。发起即从出发城扣除 cargo 与派出部队；到达后货物**即时入账**目标城（与掠夺所得同规则：不钳储量上限），部队自动返程回出发城；大兵团跨城集结补粮优先使用辎重车（supply_wagon，负重 ${TROOP_CARRY.supply_wagon} = 民夫 10 倍，行军速度 1.0 与民夫持平），配合出发城驿站加成可快速把大批粮食直运前线城池且不被仓库上限截断；运输队不会被 NPC 拦截（与「NPC 不攻击行军中的部队」同口径）；途中 RECALL_MARCH 撤回时货物随部队回到出发城，到达目标前目标城失效（如账号重置）同理带回。到达产生两条 march_completed 事件：出发城一条 outcome='transported'（含 cargo / cityId / cityName / returning），目标城一条 outcome='transport_received'（cityId 指向目标城，含 cargo / fromCityName）。同账号在线连接还会收到 PUSH_MARCH_STATE / PUSH_TILE_STATE / PUSH_BATTLE_REPORT。离线期间服务端照常结算，上线后用 GET_EVENTS（sinceId）补读。行军途中可 RECALL_MARCH 折返；城内驻军在 city.army，出征中的部队不在其中。`,
};

export const REQUEST_RECALL_GARRISON: RequestOpDoc = {
  kind: 'request',
  name: 'RECALL_GARRISON',
  title: '召回野地驻军（全部撤回放弃占领 v12；按兵种部分撤回 v83）',
  preAuth: false,
  summary: `撤回本账号占领野地上的驻军，有两种用法：①**不带 troops = 全部撤回（v12 行为不变）**：撤回全部驻军，召回发起即放弃占领（地块回到无主野地、原住守军重新满编），部队作为返程行军（purpose=return）回到占领它的城池，到达后才并入城内驻军；②**带 troops = 部分撤回（v83，AISLG-207）**：只撤指定兵种与数量，**保留占领**（地块仍归本账号，占领加成与连片加成不变），被撤的兵作为返程行军回到占领城，剩余驻军继续守地。返程时长按撤回编队的最慢兵种折算，与出征同公式。野地占领以驻军存在为前提：驻军被 NPC 袭击全灭时占领同样失效（见 NPC 袭击说明）。`,
  requestFields: [
    { name: 'x', type: 'number', desc: '必填。地块 x（须为本账号占领的野地，见 GET_STATE 的 city.territory）。' },
    { name: 'y', type: 'number', desc: '必填。地块 y。' },
    { name: 'troops', type: 'object', desc: '可选（v83，AISLG-207）。缺省（不带或 null）= 全部撤回并放弃占领。带上 = 部分撤回：键为兵种 id（如 porter、cavalry、iron_cavalry，与 GET_TILE 的 tile.garrisonDetail 键名一致），值为正整数撤回数量，只撤指定数量、保留占领。空对象、未知兵种、非正整数返回 INVALID_PARAMS；某兵种撤回数量超过该地块驻军返回 INSUFFICIENT_GARRISON；撤回总数等于或超过地块驻军总数（会撤空）返回 GARRISON_WOULD_EMPTY——部分撤回至少留 1 兵，想撤空请不带 troops。出错时不改任何数据。' },
  ],
  dataFields: [
    { name: 'march', type: 'object | null', desc: '返程行军视图（结构与 MARCH 响应相同，purpose=return）。全部撤回时地块无驻军则为 null（占领同时清除）；部分撤回恒非 null，其 troops 即本次撤回的兵力。' },
  ],
  errors: ['INVALID_PARAMS', 'TILE_NOT_OCCUPIED', 'INSUFFICIENT_GARRISON', 'GARRISON_WOULD_EMPTY'],
  examples: [
    {
      caption: '全部撤回 (12,17) 的驻军（放弃占领）',
      request: { op: Op.RECALL_GARRISON, seq: 9, data: { x: 12, y: 17 } },
      responses: [
        {
          op: Op.RECALL_GARRISON,
          seq: 9,
          ok: true,
          data: {
            march: {
              ...MARCH_VIEW,
              purpose: 'return',
              troops: { ...EMPTY_ARMY, militia: 9 },
            },
          },
        },
      ],
    },
    {
      caption: '部分撤回 (12,17) 的 4 名义兵（保留占领，返程只带撤回的兵）',
      request: { op: Op.RECALL_GARRISON, seq: 11, data: { x: 12, y: 17, troops: { militia: 4 } } },
      responses: [
        {
          op: Op.RECALL_GARRISON,
          seq: 11,
          ok: true,
          data: {
            march: {
              ...MARCH_VIEW,
              purpose: 'return',
              troops: { ...EMPTY_ARMY, militia: 4 },
            },
          },
        },
      ],
    },
    {
      caption: '部分撤回会撤空地块（失败响应无 data，不改任何数据）',
      request: { op: Op.RECALL_GARRISON, seq: 12, data: { x: 12, y: 17, troops: { militia: 9 } } },
      responses: [
        {
          op: Op.RECALL_GARRISON,
          seq: 12,
          ok: false,
          error: { code: 'GARRISON_WOULD_EMPTY', message: '部分撤回不能撤空地块驻军，地块至少要留 1 个兵（想全部撤回请不带 troops，会放弃占领）' },
        },
      ],
    },
    {
      caption: '目标不是本账号占领的野地（失败响应无 data）',
      request: { op: Op.RECALL_GARRISON, seq: 18, data: { x: 60, y: 581 } },
      responses: [
        {
          op: Op.RECALL_GARRISON,
          seq: 18,
          ok: false,
          error: { code: 'TILE_NOT_OCCUPIED', message: '该地块未被本账号占领，无法召回驻军' },
        },
      ],
    },
  ],
  agentNote: '两种用法按意图选：只想抽走一部分兵（守城吃紧、去打仗）就带 troops，地块与占领加成保留，但地块至少留 1 兵；想彻底放弃这块地就不带 troops。全部撤回时占领加成与采集立即停止（产量在归属翻转前先结算到当前时刻），地块可被他人或 NPC 夺取。部分撤回后驻军变少，采集与守备随之减弱。返程部队到达前不在城内驻军里，无法再次派出。',
};

export const PUSH_MARCH_STATE: PushOpDoc = {
  kind: 'push',
  name: 'PUSH_MARCH_STATE',
  title: '推送：行军状态变化（v12）',
  summary: `行军状态变化时推送给该账号所有在线连接（发起连接除外）：march_started=出征或召回发起、march_arrived=出征到达并结算（战斗 / 掠夺 / 占领结果见 march_completed 事件）、march_returned=返程部队回城并入驻军。purpose 取值与 MARCH 响应相同（v16 新增 plunder / occupy / reinforce；attack 仅存量在途行军）。`,
  dataFields: [
    { name: 'reason', type: "'march_started' | 'march_arrived' | 'march_returned' | 'march_time_changed'", desc: '触发本次推送的状态变化。' },
    { name: 'march', type: 'object', desc: '行军视图，字段与 MARCH 响应相同；arrived/returned 时 resolvedAt 非空。' },
    { name: 'intel', type: 'object', desc: '可选（v146，AISLG-321）：仅侦察行军到达（reason=march_arrived 且 march.purpose=scout）时直接附带完整侦察快照，形态与 march_completed（outcome=scouted）事件的 detail.intel 一致。' },
  ],
  examples: [
    { op: Op.PUSH_MARCH_STATE, push: true, data: { reason: 'march_started', march: MARCH_VIEW } },
    {
      op: Op.PUSH_MARCH_STATE,
      push: true, data: { reason: 'march_arrived', march: { ...MARCH_VIEW, status: 'arrived', resolvedAt: MARRIVE_AT } },
    },
  ],
  agentNote: '收到 march_arrived 后：侦察行军（march.purpose=scout）可直接从本推送的 data.intel 读取完整侦察快照，无需再去翻可能被高频行军事件冲掉的 GET_EVENTS；其余战斗/掠夺/占领行军读 GET_EVENTS 的 march_completed 事件取胜负与战利品明细；march_returned 把 march.troops 并入本地 city.army。',
};

export const PUSH_NPC_ATTACK_WARNING: PushOpDoc = {
  kind: 'push',
  name: 'PUSH_NPC_ATTACK_WARNING',
  title: '推送：NPC 袭击预警（v23，AISLG-57）',
  summary: `NPC 出兵后不再立刻结算：先给被袭击账号发预警（预警提前量 = 袭击基准间隔的 1/8，当前基准 120 分钟 → 15 分钟，随全局时间缩放），到达时刻才结算战斗。预警含目标位置、预计到达时刻与敌情（兵力范围恒有；烽火台 v31 起按等级附各兵种范围 / 精确编成，见 intel）；推给被袭击账号的全部在线连接（含 Agent 连接），同时落一条 npc_attack_warning 事件（断线可补拉）。预警期间可以增援（REINFORCE 目标的 MARCH）、撤回驻军（RECALL_GARRISON，弃守）或不管——到达时按**当时**的驻军结算，增援部队参与防守；目标已不再被占领则袭击作废（不战斗）。`,
  dataFields: [
    { name: 'attackId', type: 'string', desc: '本次袭击的 id（预警与结算一一对应；仅用于对账，无对应查询协议）。' },
    { name: 'x / y', type: 'number', desc: '被袭击地块坐标（主城袭击即主城坐标）。' },
    { name: 'target', type: "'wilderness' | 'city'", desc: 'wilderness = 袭击占领野地；city = 袭击主城（走守城战）。' },
    { name: 'targetCityId', type: 'string', desc: '（v166，AISLG-347）受袭城池 UUID（野地目标为该野地所属城 UUID）。' },
    { name: 'targetCityName', type: 'string', desc: '（v166，AISLG-347）受袭城池名称（野地目标为该野地所属城名称）。' },
    { name: 'terrain', type: 'string | null', desc: '目标地形（仅野地袭击有值；主城为 null）。' },
    { name: 'level', type: 'number', desc: '袭击强度等级（野地 = 地块等级；主城 = 按发起时守军战力推导的袭击等级）。' },
    { name: 'armyMin / armyMax', type: 'number', desc: '大致兵力范围（总单位数 ±20% 取整）；恒有。' },
    { name: 'intel', type: "'range' | 'kinds' | 'exact'", desc: '敌情详细度（v31，AISLG-81）：由**被袭击城**（占领野地算其所属城）的烽火台等级决定——0–2 级 range（只有总兵力范围，同过去）/ 3–5 级 kinds（另给 armyKinds 各兵种 ±20% 范围）/ 6 级起 exact（另给 army 精确兵种与数量）。同样适用于黄巾之乱大营发出的进攻。' },
    { name: 'beaconLevel', type: 'number', desc: '被袭击城的烽火台等级（v31；0 = 未建）。' },
    { name: 'armyKinds', type: 'object', desc: '仅 intel=kinds：各兵种大致数量范围 { 兵种: { min, max } }（±20% 取整）。' },
    { name: 'army', type: 'object', desc: '仅 intel=exact：精确编成 { 兵种: 数量 }。' },
    { name: 'arriveAt', type: 'string', desc: '预计到达时刻（ISO 8601；已按 timeScale 缩放，与实际结算时刻一致）。烽火台每级让预警提前量 +10%（10 级翻倍）：袭击从发起到到达的时长 = 基础提前量 ×（1 + 0.1 × 烽火台等级），预警在发起时即发出。' },
    { name: 'faction', type: 'object', desc: 'v100（AISLG-240）：这次袭击属于哪家势力 { key, name, nameEn }（如南蛮）。只在该格落在某家势力范围内时有值——范围外的袭击与上线前完全一样，没有这个字段。发起频率（全服仍每 120 分钟一次）与目标选择都不变，只是打上了旗号，玩家能知道「是谁在打自己」。' },
    { name: 'lair', type: 'object', desc: 'v100：出发老巢坐标 { x, y }（与 faction 同时出现）。' },
  ],
  examples: [
    { op: Op.PUSH_NPC_ATTACK_WARNING, push: true, data: { attackId: '3f1c2a4e-0000-4000-8000-000000000001', x: 128, y: 90, target: 'wilderness', terrain: 'forest', level: 2, armyMin: 17, armyMax: 27, arriveAt: '2026-10-01T08:15:00.000Z' } },
  ],
  agentNote: '收到预警即是行动信号：比较 arriveAt 与现在，决定增援（向 (x,y) 发 MARCH task=occupy? 不——增援自有野地直接 MARCH 即可，目标为本账号地块自动转为增援）、撤回驻军（RECALL_GARRISON 弃守保兵）或不管。到达结算仍会生成 npc_raid 事件与守方战报（PUSH_BATTLE_REPORT）。',
};

export const PUSH_TILE_STATE: PushOpDoc = {
  kind: 'push',
  name: 'PUSH_TILE_STATE',
  title: '推送：地块归属 / 驻军变化（v12）',
  summary: `地块状态变化时推送给相关账号的在线连接：wilderness_occupied=野地被占领（含己方出征获胜）、wilderness_lost=占领失效（召回 / NPC 袭击失守 / 账号长期未上线被收回，v98 AISLG-238，cause=inactive；此时驻军已回到归属城、望楼已毁、地块变为无主）、reserve_depleted=名下野地储量采空（v61，AISLG-165；推送该地块最新视图，驻军仍在时改为按恢复速度采集）、npc_city_occupied=NPC 城池被占领为分城、npc_attack_repelled=NPC 袭击被击退（驻军折损）、garrison_reinforced=增援并入驻军、facility_completed=望楼建成 / 升级完成（v97，AISLG-232，tile.facility 为新等级）。望楼随野地一起毁掉时不单独推：那一格另有一条 wilderness_lost，tile.facility 随之变 null。`,
  dataFields: [
    { name: 'reason', type: 'string', desc: '触发本次推送的变化类别（见 summary）。' },
    { name: 'tile', type: 'object', desc: '变化后的地块视图，字段与 GET_WORLD_MAP 的 tiles[] 相同。' },
  ],
  examples: [
    { op: Op.PUSH_TILE_STATE, push: true, data: { reason: 'wilderness_occupied', tile: TILE_OWNED } },
  ],
  agentNote: `NPC 会周期性袭击玩家占领的野地（袭击部队编成按野地等级推导，参考战力 = 等级 × ${armyPower(npcRaidArmy(1))}，定稿编成；基准每 30 分钟随机袭击一块已占领野地，v19 校准；实际 ÷ 全局时间缩放）：收到 wilderness_lost（cause=npc_attack）说明驻军全灭，用 GET_STATE 对齐领土与驻军；袭击结算同样生成守方视角战报。本人和 Agent 都 7 天没上线（现实时间）的账号，系统每小时扫一轮把名下野地一次全部收回——收到 wilderness_lost（cause=inactive）说明地块已变无主，驻军已不损失地回到归属城、望楼已毁（不退款）、当前储量不重置，其他玩家可立即占领；城与城内资源兵力不受影响。`,
};
