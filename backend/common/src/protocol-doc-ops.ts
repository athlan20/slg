// 各协议号的对外文档：字段表、专属错误、完整帧示例与 Agent 行为提示。
// 本文件只放账号与会话、查询类协议；建造与推送类见 protocol-doc-ops-build.ts，
// 共用示例常量见 protocol-doc-shared.ts。
// Record<Op, OpDoc> 由类型系统强制覆盖全部协议号：新增协议漏写文档时 typecheck 失败。

import { Op } from './protocol';
import { REQUEST_GET_TILES } from './protocol-doc-ops-tiles';
import { EXCHANGE_INPUT_PER_GOLD, FARM_COST, INITIAL_RESOURCES } from './rules';
import type { OpDoc, RequestOpDoc } from './protocol-doc';
import { withCityId } from './protocol-doc-ops-city-scope';
import { EMPTY_ARMY } from './protocol-doc-army-consts';
import { REQUEST_LOGIN, REQUEST_LOGOUT, REQUEST_SET_NICKNAME, PUSH_ACCOUNT_STATE } from './protocol-doc-ops-auth';
import {
  AFTER_COST,
  BUILD_VIEW,
  CITY_ID,
  BUILD_ID,
  FARM_BUILT_COSTS,
  FARM_PRODUCTION,
  INITIAL_BUILDINGS_VIEW,
  INITIAL_COSTS,
  INITIAL_LEVELS,
  INITIAL_POPULATION_VIEW,
  INITIAL_PRODUCTION,
  INITIAL_STORAGE,
  QUEUED_BUILD_VIEW,
  STARTED_AT,
  exampleCity,
} from './protocol-doc-shared';
import {
  PUSH_AGENT_STATUS,
  PUSH_BUILD_STATE,
  REQUEST_BUILD,
  REQUEST_BUILD_FARM,
  REQUEST_UPGRADE,
} from './protocol-doc-ops-build';
import {
  PUSH_CITY_STATE,
  REQUEST_CANCEL_BUILD,
  REQUEST_RENAME_CITY,
  REQUEST_RESET_ACCOUNT,
  REQUEST_DISCARD_CITY,
  REQUEST_SET_CAPITAL,
} from './protocol-doc-ops-city';
import {
  PUSH_AGENT_PLAN,
  PUSH_SERVER_BROADCAST,
  REQUEST_AGENT_DAILY_REPORT,
  REQUEST_AGENT_REPORT_PLAN,
  REQUEST_GET_OFFLINE_REPORT,
  REQUEST_GET_LEADERBOARD,
  REQUEST_GET_SERVER_BROADCASTS,
} from './protocol-doc-ops-agent';
import { PUSH_STARVATION_STATE } from './protocol-doc-ops-starvation';
import { REQUEST_FACILITY_BUILD } from './protocol-doc-ops-facility';
import { CITY_TRANSFER_OP_DOCS } from './protocol-doc-ops-city-transfer';
import {
  PUSH_HERO_STATE,
  REQUEST_ASSIGN_HERO,
  REQUEST_DISMISS_HERO,
  REQUEST_GET_HEROES,
  REQUEST_RECRUIT_HERO,
} from './protocol-doc-ops-hero';
import {
  PUSH_WX_QR_STATUS,
  REQUEST_GET_AGENT_TOKEN,
  REQUEST_RESET_AGENT_TOKEN,
  REQUEST_WX_CANCEL,
  REQUEST_WX_CONFIRM,
  REQUEST_WX_QR_CREATE,
  REQUEST_WX_SCAN,
} from './protocol-doc-ops-wechat';
import { REQUEST_GOOGLE_BIND, REQUEST_GOOGLE_LOGIN } from './protocol-doc-ops-google';
import { REQUEST_GITHUB_AUTH_START, REQUEST_OAUTH_REDEEM } from './protocol-doc-ops-github';
import { REQUEST_OAUTH_AUTH_START } from './protocol-doc-ops-linuxdo';
import { REQUEST_MAPP_LOGIN } from './protocol-doc-ops-mapp';
import { PUSH_YELLOW_TURBAN_STATE, REQUEST_GET_YELLOW_TURBAN } from './protocol-doc-ops-yt';
import { PUSH_MOVING_TARGET_STATE, REQUEST_GET_MOVING_TARGETS } from './protocol-doc-ops-moving';
import {
  PUSH_TECH_STATE,
  REQUEST_CANCEL_RESEARCH,
  REQUEST_GET_TECHS,
  REQUEST_RESEARCH_TECH,
} from './protocol-doc-ops-tech';
import { PUSH_RECRUIT_STATE, REQUEST_RECRUIT, REQUEST_CANCEL_RECRUIT, REQUEST_DISBAND_TROOPS } from './protocol-doc-ops-army';
import { REQUEST_GET_TROOP_POOLS, REQUEST_RELEASE_TROOPS, REQUEST_RESTORE_TROOPS } from './protocol-doc-ops-troop-pools';
import { REQUEST_GET_CITIES_STATE } from './protocol-doc-ops-cities-state';
import { REQUEST_BATCH_MARCH } from './protocol-doc-ops-batch-march';
import { PUSH_DEFENSE_STATE, REQUEST_CANCEL_DEFENSE_CRAFT, REQUEST_CRAFT_DEFENSE } from './protocol-doc-ops-defense';
import { REQUEST_DISMISS_ASSIST } from './protocol-doc-ops-assist';
import { PUSH_STRATAGEM, REQUEST_CAST_STRATAGEM, REQUEST_GET_STRATAGEMS } from './protocol-doc-ops-stratagem';
import { PUSH_EXPLORATION_REPORT } from './protocol-doc-ops-fog';
import { REQUEST_GET_VISIBLE_MARCHES } from './protocol-doc-ops-visible-marches';
import { PUSH_FACTION_LAIR, PUSH_FACTION_SIEGE, REQUEST_GET_FACTIONS } from './protocol-doc-ops-faction';
import { REQUEST_CLAIM_NOBILITY_SALARY, REQUEST_GET_NOBILITY } from './protocol-doc-ops-nobility';
import { REQUEST_GET_LUOYANG, REQUEST_PUBLISH_DECREE } from './protocol-doc-ops-luoyang';
import {
  REQUEST_BUY_MARKET_ORDER,
  REQUEST_CANCEL_MARKET_ORDER,
  REQUEST_CREATE_MARKET_ORDER,
  REQUEST_GET_MARKET,
} from './protocol-doc-ops-market';
import {
  REQUEST_ALLIANCE_DIPLOMACY_END,
  REQUEST_ALLIANCE_DIPLOMACY_HOSTILE,
  REQUEST_ALLIANCE_DIPLOMACY_INVITE,
  REQUEST_ALLIANCE_DIPLOMACY_RESPOND,
  REQUEST_GET_ALLIANCE_DIPLOMACY,
} from './protocol-doc-ops-diplomacy';
import {
  PUSH_BATTLEFIELD_STATE,
  REQUEST_BUY_BATTLEFIELD_ITEM,
  REQUEST_CHAIN_BATTLEFIELD_STRONGHOLD,
  REQUEST_ENTER_BATTLEFIELD,
  REQUEST_FIRE_BATTLEFIELD_STRONGHOLD,
  REQUEST_GET_BATTLEFIELD,
  REQUEST_MARCH_BATTLEFIELD_SQUAD,
  REQUEST_SIGNUP_BATTLEFIELD,
  REQUEST_SPLIT_BATTLEFIELD_SQUAD,
} from './protocol-doc-ops-battlefield';
import {
  PUSH_MARCH_STATE,
  PUSH_NPC_ATTACK_WARNING,
  PUSH_TILE_STATE,
  REQUEST_GET_TILE,
  REQUEST_GET_MAP_OVERVIEW,
  REQUEST_GET_WORLD_MAP,
  REQUEST_MARCH,
  REQUEST_RECALL_GARRISON,
} from './protocol-doc-ops-world';
import {
  PUSH_BATTLE_REPORT,
  PUSH_BATTLE_REPORT_COMMENT,
  REQUEST_AGENT_COMMENT_REPORT,
  REQUEST_GET_BATTLE_REPORTS,
  REQUEST_RECALL_MARCH,
  REQUEST_SCOUT,
} from './protocol-doc-ops-battle';
import { PUSH_ATTACK_WARNING, PVP_OP_DOCS } from './protocol-doc-ops-pvp';
import { CHAT_OP_DOC } from './protocol-doc-ops-chat';
import { ARENA_OP_DOCS } from './protocol-doc-ops-arena';
import { STAR_TOWER_OP_DOCS } from './protocol-doc-ops-star-tower';
import { ANNOUNCEMENT_OP_DOCS } from './protocol-doc-ops-announcement';
import { ALLIANCE_OP_DOCS } from './protocol-doc-ops-alliance';
import { ALLIANCE_MARK_OP_DOCS } from './protocol-doc-ops-alliance-mark';
import { ALLIANCE_RALLY_OP_DOCS } from './protocol-doc-ops-alliance-rally';
import { ALLIANCE_HELP_OP_DOCS } from './protocol-doc-ops-alliance-help';
import { SEASON_OP_DOCS } from './protocol-doc-ops-season';
import { HERO_GROWTH_OP_DOCS } from './protocol-doc-ops-hero-growth';
import { REQUEST_GET_DAILY, REQUEST_CLAIM_DAILY, REQUEST_GET_SIGNIN, REQUEST_SIGNIN } from './protocol-doc-ops-quest';
import { REQUEST_GET_QUESTS, REQUEST_CLAIM_QUEST, REQUEST_GET_ACTIVITIES, REQUEST_CLAIM_ACTIVITY } from './protocol-doc-ops-quests';
import { GIFT_STATE_FIELDS } from './protocol-doc-gift';
import { ITEMS_STATE_FIELDS, REQUEST_BUY_ITEM, REQUEST_GET_ITEMS, REQUEST_USE_ITEM } from './protocol-doc-ops-items';
import { INGOT_STATE_FIELDS, REQUEST_CREATE_TOPUP, REQUEST_THEME_PURCHASE } from './protocol-doc-ops-topup';
import { REQUEST_REDEEM_CODE } from './protocol-doc-ops-redeem';
import { MOVE_CITY_STATE_FIELDS, REQUEST_MOVE_CITY } from './protocol-doc-ops-move-city';
import { REQUEST_RANSOM_HERO } from './protocol-doc-ops-hero-loyalty';

const REQUEST_GET_STATE: RequestOpDoc = {
  kind: 'request',
  name: 'GET_STATE',
  title: '查询当前城池状态',
  preAuth: false,
  summary:
    '返回一座城（缺省主城，即账号创建最早的城；v24 起可传 cityId 查分城）的资源、人口、仓储上限、按类型统计的已建建筑、当前小时产量、建造 / 征兵队列、进行中行军与占领野地（v12）；响应另附 cities：账号全部城池的坐标、名称与等级（主城在前，占领城池后出现分城）以及 branch 分城名额。v143（AISLG-316）起响应还附 fixedCities：本季最多 50 座固定城与当前归属（无主时 ownerId / ownerName 为 null，本人持有另给 mine）。读取时服务端会先把离线累积的产量与人口结算进状态，返回值即权威现状。v24（AISLG-58）起每座分城可独立建造、征兵、出征（城池类协议带 cityId），各城资源 / 人口 / 仓储 / 军队独立结算。v150（AISLG-329）新增可选请求字段 cityOnly：缺省 / false 保持完整响应与 cityId 语义不变；true 时只返回 city（单城各字段与完整模式的 city 同口径、结构一致，仍先结算本城产量与人口），不返回 cities / branch / fixedCities / capitalSwap / plunderDaily / gift / giftSeasonGrant / items / paidCounts / ingot / agentSlotUntil / agentSlotCount / agentConnLimit / tradePermitUntil / artisanOrderDaily / harvestOrder / moveCity，并跳过这些账号级公共查询（城池列表、设为主城、迁城条件、每日掠夺、礼金 / 背包 / 元宝、幕僚令、通商令、能工巧匠令每日额度、固定城归属）。连续查分城可传 cityId + cityOnly:true，复用上一次完整 GET_STATE 的账号级字段；刷新时机：首次登录 / 重连、换季或账号重置、城池增删 / 改主 / 改名 / 迁城、固定城易主、购买 / 消耗道具、礼金或元宝变动、幕僚令或通商令变动、准备发起 MOVE_CITY 或迁城前后、成功掠夺后或跨游戏日，以及收到 PUSH_ACCOUNT_STATE / PUSH_CITY_STATE 等提示时，再发一次完整 GET_STATE（或对应 GET_ITEMS / MOVE_CITY 预览）。本模式与批量查城接口互相独立，不新增 op。',
  requestFields: [
    { name: 'cityOnly', type: 'boolean', desc: '可选（v150，AISLG-329）。默认 false / 缺省返回完整响应；true 时只返回 data.city，跳过并省略账号级公共查询与字段（cities / branch / fixedCities / capitalSwap / plunderDaily / gift / giftSeasonGrant / items / paidCounts / ingot / agentSlotUntil / agentSlotCount / agentConnLimit / tradePermitUntil / artisanOrderDaily / harvestOrder / moveCity）。cityId 语义不变（缺省主城）。非布尔值返回 INVALID_PARAMS。可复用上一次完整 GET_STATE 的账号级字段；首次登录 / 重连、换季或账号重置、城池增删 / 改主 / 改名 / 迁城、固定城易主、背包 / 礼金 / 元宝 / 幕僚令 / 通商令变化、准备迁城或迁城前后、成功掠夺后或跨游戏日时，重新发一次完整 GET_STATE（或对应 GET_ITEMS / MOVE_CITY 预览）。' },
  ],
  dataFields: [
    { name: 'city.id', type: 'string', desc: '城池 UUID。' },
    { name: 'city.name', type: 'string', desc: '城池名称，注册时创建的主城默认为「主城」，可用 RENAME_CITY 修改。' },
    { name: 'city.level', type: 'number', desc: '城池等级（v7 新增；v24 起 = 该城官府等级 levels.government，不另设升级系统；此前恒为 1）。官府升级，城池等级跟着升。' },
    { name: 'city.title', type: 'string', desc: '城池称号（v76，AISLG-197）：按官府等级 1–4 城池 / 5–9 县城 / 10–14 郡城 / 15–19 州城 / 20+ 都城；都城只给主城，分城最高州城。无数值加成。' },
    { name: 'city.nobility', type: 'object', desc: '账号爵位（v76，AISLG-197）：{ index（0 = 平民，索引见 GET_NOBILITY）, name }。' },
    { name: 'city.resources.gold', type: 'number', desc: '金（由官府自动生产）。' },
    { name: 'city.resources.wood', type: 'number', desc: '木。' },
    { name: 'city.resources.food', type: 'number', desc: '粮。' },
    { name: 'city.resources.stone', type: 'number', desc: '石（v3 新增）。' },
    { name: 'city.resources.iron', type: 'number', desc: '铁（v3 新增）。' },
    { name: 'city.deploy', type: 'object', desc: '在外部队数与上限（v30，AISLG-80；v117 AISLG-269 改取较小值；v130 AISLG-297 扩大 5 倍）：{ count, limit, paradeLevel, governmentCapped }——count = 本城行军中（含返程、运输、侦察）+ 驻守野地（每块占领野地算一支）的部队数，不计城内驻军；limit = 生效上限 = max(1, min(校场等级, 本城官府等级)) × 5（未建校场或未建官府按保底 5 支，每级 +5 支，满级 20 级为 100 支）；paradeLevel = 校场实际等级；governmentCapped = 是否被官府等级压住（校场等级 > 官府等级）。count ≥ limit 时 MARCH / SCOUT 返回 DEPLOY_LIMIT；已在外的部队不受影响。分城各算各的（带 cityId 查询）。' },
    { name: 'city.tower', type: 'object | null', desc: '箭塔数值（v30，AISLG-82）：{ damage 每回合固定伤害, range 射程 }；未建箭塔为 null。仅守城战（NPC 袭击主城）生效，战报 towerDamage 单独列出。' },
    { name: 'city.techs', type: 'object', desc: '账号科技等级（v27，AISLG-77；全账号所有城共享）：{ farming, carrying, marching, storage, scouting, defense }，0 = 未研究。农耕 / 储存已计入 city.production / city.storage，城防已计入 city.defenseBonus；负重与行军加成不在 city 里预计算，客户端预估时自行折算（完整科技表见 GET_TECHS）。' },
    { name: 'city.buildings', type: 'object', desc: '**DEPRECATED（v3 遗留，勿用）**：按类型统计的已建数量，v5 单实例规则下恒为 0 或 1——切勿当作等级，解析城池建筑状态请一律读 city.levels。键集：{ farm, lumber_mill, quarry, iron_mine, house, government, barracks, warehouse, wall, academy, parade_ground, beacon, post_station, arrow_tower }（v7 起九种，v27 起加书院，v30 起再加校场 / 烽火台 / 驿站 / 箭塔共十四种）；v87 起分城不含 tavern / academy。' },
    { name: 'city.levels', type: 'object', desc: '各建筑类型的当前等级（v5 新增）：0 = 未建造；产量、人口上限与仓储上限均按等级推导。v87（AISLG-217）：**分城不含 tavern / academy 两个键**（酒馆与书院只在主城建，分城的 city.levels / city.costs / city.buildings 都不下发这两项；主城照旧）。' },
    { name: 'city.costs', type: 'object', desc: '各建筑「下一步动作」成本（v6 新增，v25 起附时长）：{ build, upgrade, buildSeconds, upgradeSeconds }，按类型；未建时 build 为建造成本、upgrade 为 null，已建未满级时 upgrade 为升级成本（= 建造成本 × 当前等级）、build 为 null，满级成本均为 null；buildSeconds / upgradeSeconds（v25，AISLG-71）为对应动作的单级时长（秒，已按当前全局时间缩放折算），null 语义与对应成本字段一致。发起前可用它展示消耗与耗时并预判资源不足。v87：分城不含 tavern / academy。' },
    { name: 'city.levelMax', type: 'object', desc: '各建筑的等级上限（v63 AISLG-167；v154 AISLG-338 迁移至对应固定城，兼容存量旧名城）：{ 建筑类型: 上限 }，普通建筑 20；占有对应固定城（或存量旧名城）时其主题建筑为 25——洛阳城墙、长安箭塔、官渡农田、成都铁矿、建业伐木场、邺城官府、许昌驿站、襄阳仓库。等级上限按固定城编号随城池走（普通城与同名自建城无效）。失守后超出上限的存量等级按当前上限生效（产出、守城减伤、箭塔、仓库、升级判定一律按上限计，levelMax 与 levels 一致；库存不改，重新占领即恢复）。city.costs 的 upgrade 与连升（UPGRADE toLevel）都按此上限判定。' },
    { name: 'city.farms', type: 'number', desc: '**DEPRECATED（v3 遗留，勿用）**：兼容字段，= buildings.farm（0/1 已建标记）；等级请读 city.levels.farm。' },
    { name: 'city.production', type: 'object', desc: '当前小时产量（v3 新增，v7 起含 gold）：{ gold, food, wood, stone, iron }；四种生产资源各含 100/小时的基础产量（无对应建筑也产出），建筑产量按等级叠加；金币由官府（100×等级/小时，v19）与占领金矿生产（无基础产量）。产量随建筑建成即时生效。' },
    { name: 'city.population', type: 'object', desc: '人口现状（v7 新增，v8 规则确认，v19 数值修订）：{ current 当前人口, cap 上限（= 50 + 100 × 民房等级 × (民房等级 + 1)，无民房即基线 50）, growthPerHour 每小时增长（基准 = 10 × 民房等级 × (等级 + 1)，无民房为 0；实际 × 全局时间缩放） }；current ≥ cap 时停止增长（新号即 50/50 满编、增速 0，建民房后恢复增长）；征兵将消耗人口。' },
    { name: 'city.army', type: 'object', desc: '城内驻军（v11 新增）：{ porter, militia, scout, pikeman, swordsman, archer, cavalry, iron_cavalry, supply_wagon, ballista, siege_ram }（后四种为 v33 二期兵种），按兵种统计；征兵完成（recruit_completed）时累加。v64（AISLG-168）起键集再加 yulin_guard、danyang_soldier、baimao_soldier、huwei_guard、zhuge_crossbow、xiandeng_warrior、hubao_cavalry、xiliang_cavalry 八种专属兵（v154 AISLG-337 起占领对应固定城即可在当地军营征募，兼容存量旧名城；易主后已练出的兵留在原主人手里，在训与排队征兵作废）。' },
    { name: 'city.armyFoodUsePerHour', type: 'number', desc: '全军小时耗粮（v14 新增，实际值 × 全局时间缩放，与产出同幅；v180 AISLG-412 统一减半）：城内驻军 0.5 倍 + 行军中/野地驻军/协防/联盟集结 1 倍（仍是城内的 2 倍；单兵基准耗粮见各兵种 foodUse）。production.food 为毛产量，净粮 = production.food − 本值，可为负；结算把粮食扣到 0 为止、不记负债；**v34（AISLG-107）起断粮不再只是停止增长**：粮食为 0 且净产量为负时，每小时（缩放后）城内驻军每兵种减 10%（见 city.starveAt / city.mutinyNextAt 与 PUSH_STARVATION_STATE）。' },
    { name: 'city.wounded / city.captives / city.deserters', type: 'object', desc: '伤兵营 / 俘虏营 / 逃兵营（v85 新增，AISLG-212）：各 = { troops 按兵种合计, earliestExpireAt 最早一批的过期时刻（ISO 8601，池子为空为 null；过期行读取时已过滤，到期即视为消失）}。伤兵 = 玩家一方每场世界地图战斗各兵种损失 × 20%，俘虏 = 胜方从败方损失抓的 10%（仅基础七兵种），逃兵 = 断粮哗变每小时减掉的 10%；三池不吃粮、不参战、不能被掠夺。处置用 RESTORE_TROOPS（治疗 / 招降 / 劝回）与 RELEASE_TROOPS（放弃 / 释放，仅 wounded / captive）。' },
    { name: 'city.inBattle', type: 'boolean', desc: '是否有敌情（v84，AISLG-209）：本城或其名下野地正有行军在途指向（来袭 / 运输 / 占领 / 侦察），或有未结的 NPC 来袭。为 true 时 DISBAND_TROOPS 返回 CITY_IN_BATTLE（与放弃分城的判定同口径），客户端据此置灰遣散按钮。' },
    { name: 'city.starveAt', type: 'string | null', desc: '预计断粮时间（v34，AISLG-107；ISO 8601）：按当前粮食与净产量（粮毛产量 production.food − armyFoodUsePerHour）推算，已断粮 = 当前时刻，净产量不为负（不会断粮）为 null。距断粮不足 1 小时（缩放后）推送一次预警。大兵团跨城补粮优先从富余城池用 MARCH task=transport 派辎重车（supply_wagon，负重 5000 = 民夫 10 倍，行军速度 1.0 与民夫持平），运输到达即时入账且不钳仓库上限。' },
    { name: 'city.mutinyNextAt', type: 'string | null', desc: '下一次断粮哗变时刻（v34）：已断粮（粮食 0 且净产量为负）时有值——到点本城城内驻军每个兵种减 10%（向上取整、至少 1 个，在外部队不受影响、不强制召回；v85 AISLG-212 起减少的进本城逃兵营 city.deserters，断粮结束后可 50% 劝回）；否则 null。'  },
    { name: 'city.timeScale', type: 'number', desc: '当前部署的全局时间缩放（v20 新增，AISLG-38）：文档时长基准 ÷ 本值 = 实际耗时（钳 1 秒）、速率基准 × 本值。客户端需本地折算时长（如掠夺冷却剩余）时用本值，不要按文档数值硬算。' },
    { name: 'city.truceUntil', type: 'string | null', desc: '当前城池的被动免战截止（ISO 8601）。主城 NPC 袭击攻破后 2 × 袭击基准间隔，玩家掠夺攻破后 4 小时；v158（AISLG-340）起玩家占领攻破分城未易主时按目标分城已建成官府等级分档（见 MARCH），易主保护另按 6 小时。基准时长随 timeScale 缩放，所有来源共用该截止字段；从未受过保护为 null。到期自动失效，无事件通知。' },
    { name: 'city.newbieUntil', type: 'string | null', desc: '新手保护截止（v38，AISLG-122，账号级）：注册后 3 天或任一城官府升到 8 级（v42 校准：原 5 级在加速服几分钟即达，形同虚设），先到为准；期内别人不能侦察 / 攻击你（NEWBIE_PROTECTED），你自己侦察 / 攻击其他玩家会立即失效（事件 newbie_protection_ended，打野地 / NPC 不触发）。已出保为 null。' },
    { name: 'city.shieldUntil', type: 'string | null', desc: '主动免战截止（v38，AISLG-122，账号级）：TRUCE 开启后 12 小时基准随缩放；开着时别人打不了你（含 NPC 袭击目标池跳过）、你也不能出兵打玩家（SELF_TRUCE_ACTIVE，打野地 / NPC 不受限）。未开启为 null。' },
    { name: 'city.shieldNextAt', type: 'string | null', desc: '下一次可开启主动免战的时刻（v38，AISLG-122；每周一次，ISO 8601）；当前可开启为 null。' },
    { name: 'city.itemTruceUntil', type: 'string | null', desc: '本城道具免战（免战牌 truce_card）截止时刻（v158，AISLG-342；ISO 8601）；未生效或不是当前挂牌城池为 null。仅防玩家攻击 / 侦察 / 进攻计谋，不防 NPC 与势力。' },
    { name: 'city.itemTruceNextAt', type: 'string | null', desc: '账号共享的免战牌冷却截止时刻（v158，AISLG-342；ISO 8601；24 小时基准随缩放）；当前可用为 null。' },
    { name: 'city.harvestOrderUntil', type: 'string | null', desc: '单城丰收令生效截止时刻（v171，AISLG-364；ISO 8601；仅 cityId 目标生效时为截止时刻，null = 未生效或已过期）；生效期间该城农田 / 伐木场 / 采石场 / 铁矿 / 官府的建筑产量翻倍（含金币），基础产量、所属野地与人口增长不翻倍。' },
    { name: 'city.durability', type: 'number | null', desc: '分城城防值（v40 AISLG-124；v165 AISLG-346 调整）：0..100，被「占领」打赢一击 −40（冲车加成最多再 −15，满额 55）、归零一击换主；未换主时另按普通 PvP 掠夺口径带走 50% 资源（随残部返程入账）；免战结束后每小时回涨 5 至满（免战内不回涨，维修科技满级 7.5 点/小时）。主城为 null（永不被占领）。' },
    { name: 'city.luoyangBonusPercent（v79 洛阳之主联盟 +5%，已计入 production）/ city.famousName / city.productionBonusPercent / city.famousExpiresAt', type: 'string | null / number', desc: '名城分城标记（v24 新增，AISLG-56）：占领名城得到的分城带名城名（famousName）与独占产量加成百分数（productionBonusPercent，当前 20，已计入 production）；普通城为 null / 0。v64（AISLG-168）：占领名城的分城可征募该名城的专属兵（名城 → 兵种对照见 RECRUIT 的 summary），失守即失去征募资格。v111（AISLG-259 名城任期轮换）：famousExpiresAt 为该城的任期到期时刻（ISO 8601；普通城为 null），到期该城重归无主（城里驻军 / 名下野地驻军 / 在外部队回主城，建筑与库存随城作废）。' },
    { name: 'city.fixedCityId / city.eliteTroop', type: 'number | null / string | null', desc: 'v155 新增（AISLG-337）：若本城位于固定城坐标，fixedCityId 为该固定城编号（1..51），否则 null；eliteTroop 为本城军营可招募的专属兵种 TroopKind（按固定城编号映射，兼容存量旧名城），无专属兵为 null。' },
    { name: 'city.famousEffect', type: 'object | null', desc: `名城特色效果（v62 AISLG-166；v156 AISLG-338 迁移至对应固定城，兼容存量旧名城）：{ kind, percent, resources }，只有当前城主享受、按固定城编号跟着城走（易主后权益立即转移，普通城与同名自建城无效）。洛阳守城城墙减伤 +5 个百分点、长安箭塔伤害 +20%、官渡 / 成都 / 建业 / 邺城辖下对应资源的野地产出 +25%、许昌自己城池之间的调兵 / 运输行军速度 +20%、襄阳仓库防掠夺保护额 +50%。普通城为 null。` },
    { name: 'city.guard', type: 'object | null', desc: '城守（v36 新增，AISLG-115）：该城任命的武将 { heroId, name, famous, lead, force, wit, level, bonusPercent }；未任为 null。产量加成（四资源非金，智力 × 0.1% 封顶 5%）已计入 production；守城战另享攻防加成（见 ASSIGN_HERO）。' },
    { name: 'city.recruitQueue', type: 'array', desc: '征兵队列（v11 新增）：第 1 项为征募中（status=recruiting，dueAt 非空），其余为排队（status=queued，dueAt 为 null）；已取消条目不在其中。' },
    { name: 'city.assistIn', type: 'array', desc: '（v74，AISLG-194）驻扎在本城的盟友协防部队：{ id, accountId, username, fromCityId, fromCityName, troops（全兵种计数）, arrivedAt, initiator }。城主与盟友可见；外人侦察时只计入守军总数。' },
    { name: 'city.assistOut', type: 'array', desc: '（v74）本城派出、正在盟友城里驻扎的协防部队：{ id, hostCityId, hostCityName, hostUsername, troops, arrivedAt }。占校场出征名额，可用 DISMISS_ASSIST 召回。' },
    { name: 'city.assistCap', type: 'number', desc: '（v74）本城可接收的协防部队上限（当前 5 支；洛阳 10 支留待洛阳争夺需求）。' },
    { name: 'city.defenses', type: 'object', desc: '城防器械（v73，AISLG-193）：{ cap 库存上限（城墙等级 × 60）, stock 四种器械已入库件数（trap / chevaux / rolling_log / boulder，恒含四个键）, total 合计, queue 打造队列（第 1 项 status=crafting、其余 queued；条目结构同 CRAFT_DEFENSE 的 craft） }。守城战开打时按需自动消耗，战报的 defenses 字段给出用量与杀伤。' },
    { name: 'city.defenseBonus', type: 'number', desc: '城墙基准守城减伤（百分数，含城防科技和名城加成）。遭其他玩家掠夺或征服时，11 至 20 级城墙每级比基准额外少 0.5 个百分点，20 级及以上累计少 5 个百分点。战斗只对位于城墙位的守军应用城墙减伤。' },
    { name: 'city.marches', type: 'array', desc: '本城进行中的行军（v12 新增）：status=marching 的出征与返程条目，按到达时间排序；到达结算后不在其中（结果见 march_completed 事件与推送）。' },
    { name: 'city.territory', type: 'array', desc: '本城占领的野地（v12 新增）：{ x, y, terrain, level, resource, bonusRate 占领加成/小时, gatherRate 驻军采集/小时, garrison 驻军总数, clusterSize 连片块数（v23 新增，AISLG-59）, clusterBonusPercent 连片产量加成百分数（v23 新增：3–4 块 10 / ≥5 块 20，不足 3 块为 0）, reserve 野地储量（v61 新增，AISLG-165；档位与当前储量 / 上限 / 预计采空或回满时刻，本城占领的地块恒给出数值）, facility 这块地上的望楼（v97 新增，AISLG-232；{ kind（恒为 watchtower）, level 已建成等级 0..3, visionRadius 视野半径 1 级 6 / 2 级 8 / 3 级 10 格（丘陵上的野地各 +2：8 / 10 / 12，上限 12；level 为 0 时 0，AISLG-233）, building: { toLevel, finishAt } | null 进行中的建造 / 升级 }，没盖为 null）, harvestOrderUntil 该野地的丰收令生效截止时刻（v171，AISLG-364；ISO 8601，null = 未生效；生效期间该地占领收益与驻军实际采集翻倍，储量与扣减不变）}；production 已计入 bonusRate、gatherRate 与连片加成——连片按同地形 + 上下左右相邻计算，占领 / 失守后按最新领地自动重算。v61 起 gatherRate 受储量约束：储量空时驻军只按恢复速度（5%/h，v130 起）采集，采空不需要撤兵，留兵即按恢复速度小量采集。' },
    { name: 'plunderDaily', type: 'object', desc: '（v118，AISLG-270；v122 AISLG-275 起野地与 NPC 城共用；v133 AISLG-298 调整为两档）今日掠夺次数与下一次的收益倍数：{ count 今日已成功的掠夺次数（野地与 NPC 城合计）, lootPercent 下一次掠夺（野地或 NPC 城）的收益倍数（100 / 20）, resetAt 次数清零时刻（ISO 8601，东八区自然日；时间缩放时按缩放后的日长切分，与竞技场 / 武将每日次数同口径） }。规则：同一账号当天第 1~1000 次掠夺全额（100%）、超过 1000 次（第 1001 次起）只剩两成（20%）（只打折资源，战斗 / 伤亡 / 声望 / 连胜照旧）；野地掠夺与 NPC 城掠夺（普通 NPC 城，含名城的内城 / 城守阶段）**记同一个计数**，按当天第几次统一打折——只有**成功的掠夺**（打赢且目标不在掠夺冷却内（野地 18 小时 / NPC 城 24 小时，基准））计数，打输、冷却内收益为零的都不计数；NPC 城库存按打折后的装车量扣减（剩下的库存留在城里，后面的人还能抢）。截击、玩家城掠夺、黄巾营地 / 首领、名城外城、五方势力老巢、占领 NPC 城（occupy 拿库存）都不计数、不打折。跨游戏日自动回到 100%。' },
    ...GIFT_STATE_FIELDS,
    ...ITEMS_STATE_FIELDS,
    ...INGOT_STATE_FIELDS,
    ...MOVE_CITY_STATE_FIELDS,
    { name: 'cities', type: 'array', desc: 'v12 新增：账号全部城池 { id, name, level, x, y, isMain, kind（v158 新增：main / ordinary / fixed / legacy）, fixedCityId（v158 新增：固定城编号或 null）, title 城池称号, nobility 爵位 }，主城在前；v24 起 level = 各城官府等级。未占领 NPC 城池时只有主城一座。' },
    { name: 'branch', type: 'object', desc: 'v24 新增（AISLG-58；v173 AISLG-370 更新为共用 60 座分城上限与 500 合计上限）：分城与野地名额现状 { count 除主城外城池总数（ordinary + fixed + legacy）, limit 分城共用上限（v173 起恒为 60）, ordinaryCount 普通分城持有数, ordinaryLimit 兼容字段（v173 起同为 60，不再是旧的 5 座限制）, fixedCount 固定城持有数（v173 新增）, sharedCount 普通分城 + 固定城共用计数（v173 新增，上限 60；不含主城与旧名城）, sharedLimit 分城共用上限（60，v173 新增）, wildernessCount 账号下全部城（含主城）所属野地总数（v173 新增）, totalCount 除主城外城池 + 全部城所属野地合计（v173 新增，上限 500）, totalLimit 分城与野地合计上限（500，v173 新增）, holdingDenial 账号级资产上限拒绝原因（BRANCH_LIMIT / TERRITORY_TOTAL_LIMIT / null，v173 新增）, ordinaryDenial 无主 NPC 城账号级资格拒绝原因（GOVERNMENT_TOO_LOW / BRANCH_LIMIT / TERRITORY_TOTAL_LIMIT / null；玩家分城不受 GOVERNMENT_TOO_LOW 限制，AISLG-369）, minGovernment 占领无主 NPC 城所需的主城官府最低等级（3；玩家分城不受限）, famousCount 现有旧名城数（v111 新增，AISLG-259）, famousLimit 同时可占旧名城数上限（v111：恒为 1；固定城不计入） }。' },
    { name: 'fixedCities', type: 'array', desc: 'v143 新增（AISLG-316；v155 AISLG-337 增设第 51 座官渡并接入八种专属兵；v156 AISLG-338 继承名城特色与 25 级主题建筑）：本季最多 51 座固定城，按固定编号 id 升序。每项 = { id（1..51 固定编号，跨季不变）, name（历史城名，不能改名）, tier（城池等级 A / S / SS / SSS：决定固定分城基础非粮〔木/石/铁/金币〕产出与人口增长系数——SSS 100% / SS 80% / S 60% / A 40%，即 SSS 为 A 的 2.5 倍、SS 为 2 倍、S 为 1.5 倍；粮食产出、征兵、仓储与城防不受影响；账号名下固定分城系数之和 W > 3 后所有固定分城非粮产出与人口增长统一乘扩张折扣 1 / (1 + 0.1 × (W − 3))；另对应无主 NPC 守军档位 A→Lv1 / S→Lv2 / SS·SSS→Lv3）, x / y（固定坐标，不会迁移）, ownerId（当前城主账号 id；无主为 null）, ownerName（当前城主昵称；无主为 null）, mine（当前登录账号是否持有这座城）, eliteTroop（v155 新增：占领后当地军营解锁的专属兵种 TroopKind，无专属兵为 null）, famousEffect（v156 新增：特色效果 { kind, percent, resources } 或 null）, themeBuilding（v156 新增：上限可升至 25 级的主题建筑 BuildingKind 或 null） }。归属按当前所有者实时计算；保留固定城自身的分级经济规则（不吃旧名城 +20% 总产量）。' },
    { name: 'capitalSwap', type: 'object', desc: 'v82 新增（AISLG-205，设为主城）：{ cooldownUntil 设为主城的冷却截止（ISO 8601，冷却未结束才有值，否则 null）, underAttack 本账号任一城或野地正有他人玩家的掠夺 / 占领出征在途, blocked 逐分城的不可设原因 { [cityId]: FIXED_CITY_NOT_CAPITAL / FAMOUS_CITY_NOT_CAPITAL / CAPITAL_SWAP_DURABILITY_LOW }（v143 起不再有分城数量上限；未列出的分城可设） }。供前端置灰，权威判定仍在 SET_CAPITAL。' },
    { name: 'city.storage', type: 'object', desc: '储量上限（v7 新增，v8 规则确认；v22 AISLG-41 随全局缩放）：{ gold, food, wood, stone, iron }；四资源各自 = （10000 + 对应资源**建筑产量**（各生产建筑等级 × 每级速率之和，**不含**无建筑的 100/h 基础产量）× 100）× timeScale，金币 = 100 万 × timeScale——上限与产出同幅缩放，填满时长不受缩放影响：四资源恒为基准 100 小时；金币随官府等级与金矿占领加成变化（仅有官府产金时 = 10000 ÷ 官府等级 小时，官府 Lv4 时才是 2500 小时），请用 storage[k] ÷ production[k] 现算。达到上限后停止对应生产；已有超限存量不扣减。仓库不改变储量上限（v21 起防掠夺保护消费方已接入：NPC 袭击主城攻破后可掠量 = max(0, 存量 − 保护额)，保护量 4000×等级、四资源固定均分各 1000×等级；金币不受仓库保护，但 NPC 单次最多抢走存量的 5%（v41 AISLG-125）、玩家互掠为存量的 10%）。' },
    { name: 'city.queue', type: 'array', desc: '建造队列（v4 新增）：第 1 项为在建（status=building，dueAt 非空），其余为排队（status=queued，dueAt 为 null），按入队顺序；已取消的条目不在其中（CANCEL_BUILD 取消）。' },
    {
      name: 'city.building',
      type: 'object | null',
      desc: '兼容字段：当前在建建筑（= queue 中 status=building 的首项），无在建时为 null。',
    },
  ],
  errors: [],
  examples: [
    {
      caption: '初始状态（无在建，自带 1 级官府产金）',
      request: { op: Op.GET_STATE, seq: 2 },
      responses: [
        {
          op: Op.GET_STATE,
          seq: 2,
          ok: true,
          data: {
            cities: [{ id: CITY_ID, name: '主城', level: 1, x: 20, y: 20, isMain: true }],
            city: exampleCity(),
          },
        },
      ],
    },
    {
      caption: '队列中有在建与排队（v4）',
      request: { op: Op.GET_STATE, seq: 3 },
      responses: [
        {
          op: Op.GET_STATE,
          seq: 3,
          ok: true,
          data: {
            city: exampleCity({
              resources: AFTER_COST,
              queue: [BUILD_VIEW, QUEUED_BUILD_VIEW],
              building: BUILD_VIEW,
            }),
          },
        },
      ],
    },
    {
      caption: '一座农田建成后（产量生效）',
      request: { op: Op.GET_STATE, seq: 4 },
      responses: [
        {
          op: Op.GET_STATE,
          seq: 4,
          ok: true,
          data: {
            city: exampleCity({
              resources: AFTER_COST,
              buildings: { ...INITIAL_BUILDINGS_VIEW, farm: 1 },
              levels: { ...INITIAL_LEVELS, farm: 1 },
              costs: FARM_BUILT_COSTS,
              farms: 1,
              production: { ...FARM_PRODUCTION },
            }),
          },
        },
      ],
    },
    {
      caption: '仅单城模式（v150）：传 cityOnly:true，只返回 city，账号级公共字段全部省略',
      request: { op: Op.GET_STATE, seq: 5, data: { cityId: CITY_ID, cityOnly: true } },
      responses: [
        {
          op: Op.GET_STATE,
          seq: 5,
          ok: true,
          data: { city: exampleCity() },
        },
      ],
    },
  ],
  agentNote: '分城连续查询用 cityId + cityOnly:true，只取本城状态、省去账号级公共查询与传输；账号级字段（cities / branch / fixedCities / capitalSwap / plunderDaily / gift / giftSeasonGrant / items / paidCounts / ingot / agentSlot* / moveCity）复用上一次完整 GET_STATE，并在首次登录 / 重连、换季 / 账号重置、城池增删 / 改主 / 改名 / 迁城、固定城易主、背包 / 礼金 / 元宝 / 幕僚令变动、迁城前或成功掠夺 / 跨日后重新拉完整 GET_STATE。断线重连后先用它对齐本地状态；它不含历史事件（事件用 GET_EVENTS 查询）。资源与人口按时间累积，两次查询之间数值自然增长属正常；达到仓储上限后对应资源不再增长也属正常。解析城池建筑状态请只读 city.levels（city.buildings / city.farms 为 v3 遗留的 0/1 已建标记，已废弃）。两条要提前算进计划的规则（v118，AISLG-270；v130 AISLG-298 调整）：①掠夺按账号每日递减，野地与 NPC 城共用同一个计数——读 plunderDaily 的 count / lootPercent，前 1000 次全额、超过 1000 次后只剩两成（跨游戏日 resetAt 归零），靠无限刷野地或 NPC 城印钞不可持续；②打仗抢回来的资源装不下就作废——入账城每种资源最多补到 storage 上限（金币 100 万 × 缩放），满了再抢 wasted 等于白打，出兵前先看城里余量，该升级储存科技 / 花掉 / 运输分流就别硬抢。',
};

const REQUEST_GET_EVENTS: RequestOpDoc = {
  kind: 'request',
  name: 'GET_EVENTS',
  title: '查询历史事件',
  preAuth: false,
  summary:
    '按需拉取账号的历史事件（建造与征兵的开始/入队/完成/取消、城池改名、账号重置、行军与占领结算、NPC 袭击、Agent 上下线）。默认返回最新 50 条并按事件 id 倒序；给 sinceId 时改为返回该 id 之后的旧→新事件。事件只保留最近 7 天，更早的已清理不可查（需要长期记录请自行存档）。',
  requestFields: [
    {
      name: 'limit',
      type: 'number',
      desc: '可选。返回条数上限 1..200，默认 50；越界或缺失时取默认值。',
    },
    {
      name: 'beforeId',
      type: 'number',
      desc: '可选。分页游标：返回 id 小于该值的最新事件（倒序），用于翻更早的历史。',
    },
    {
      name: 'sinceId',
      type: 'number',
      desc: '可选。增量游标：返回 id 大于该值的旧→新事件（正序），用于补读断线期间的事件；与 beforeId 互斥。',
    },
    {
      name: 'excludeInitiator',
      type: "'player' | 'agent'",
      desc: '可选（v166，AISLG-347）。服务端排除指定登录类型发起的事件（如传 agent 排除 Agent 操作日志，同时保留 initiator 为 null 的系统/战斗事件与 player 事件）。',
    },
  ],
  dataFields: [
    { name: 'events', type: 'array', desc: '事件数组，顺序见各游标说明。' },
    { name: 'events[].id', type: 'number', desc: '事件自增 id，可作为 beforeId / sinceId 游标。' },
    {
      name: 'events[].type',
      type: 'string',
      desc: "事件类型：'build_started' | 'build_queued' | 'build_completed' | 'build_cancelled'（v7） | 'recruit_started' | 'recruit_queued' | 'recruit_completed' | 'recruit_cancelled'（v11） | 'march_started' | 'march_completed' | 'wilderness_occupied' | 'wilderness_lost'（detail = { x, y, cause = npc_attack / recall / conquest / inactive（v98，AISLG-238，账号长期未上线被收回）, terrain, level }） | 'npc_city_occupied' | 'npc_raid'（v12） | 'city_renamed'（v7） | 'account_reset'（v9，重置后事件流只剩这一条） | 'famous_expiring' / 'famous_expired'（v111，AISLG-259 名城任期快到 / 任期届满重归无主；detail = { name, cityId, x, y, stage?, expiresAt?, expiredAt?, bannedUntil? }） | 'agent_connected' | 'agent_disconnected' | 'gift_spent'（v89，礼金扣除，detail = { reason, amount, balance }）· 'item_granted' / 'item_used' / 'item_bought'（v90，AISLG-222，道具发放 { itemId, requested, granted, reason } / 消耗 { itemId, amount, left, reason } / 礼金购买 { itemId, count, price, cost, owned, gift }） | 'resource_exchanged'（v22，集市兑换成交，detail = { resource, amount, gold, rate }） | 'npc_attack_warning'（v23，NPC 袭击预警，detail = { x, y, target, terrain, level, armyMin, armyMax, arriveAt, attackId }；v100 起势力范围内的袭击另带 faction = { key, name, nameEn } 与 lair = { x, y }（出发老巢），见 PUSH_NPC_ATTACK_WARNING） | 'starvation_warning' / 'mutiny'（v34，断粮预警 / 哗变） | 'hero_recruited' / 'hero_dismissed' / 'hero_arrears' / 'hero_wounded' / 'hero_level_up' / 'hero_granted' / 'hero_grant_pending' / 'guard_changed'（v36，AISLG-114/115/116，武将：招募 / 解雇 / 欠饷 / 重伤 / 升级 / 获得名将 / 城守任命；v172 AISLG-365：hero_grant_pending 为满员保留的当季待领取资格 detail = { pendingId, heroName, source, key, seasonId, awardedAt, expiresAt }，与真正到手的 hero_granted 区分）· 'wilderness_depleted'（v61，AISLG-165，名下野地储量采空，detail = { x, y, terrain, level, at }）· 'truce_cancelled'（v71，AISLG-190，主动免战提前解除，detail = { until, cancelledAt }）· 'troops_disbanded'（v84，AISLG-209，遣散城内驻军，detail = { cityId, troops, refunded }）· 'hero_left'（v94，AISLG-228，名将下野，detail = { heroId, heroName, cause = loyalty / captive_expired }，胜方得结交资格时另有一条 qualified = true）/ 'hero_captured'（v94，名将被俘，主人与胜方各一条，detail = { heroId, heroName, ownerUsername, captorUsername, capturedUntil, ransomGold, side }）/ 'hero_ransomed'（v94，名将被赎回，detail = { heroId, heroName, ransomGold, taxShare, destroyed, side }）/ 'hero_loyalty_low'（v94，忠诚度降到 30 及以下，detail = { heroId, heroName, loyalty }）· 'faction_siege_warning'（v100，AISLG-240，势力围攻分城预警，detail = { siegeId, faction: { key, name, nameEn }, cityId, cityName, x, y, level, power, durability, beaconLevel, intel, armyMin, armyMax, arriveAt }）/ 'faction_siege'（v100，围攻结算，detail = { siegeId, faction, cityId, cityName, x, y, power, garrisonPower, rounds, losses, reportId, outcome = repelled / hit / swallowed, durability, damage?, durabilityAfter?, protectedUntil? }）/ 'faction_city_lost'（v100，城被势力吞下，detail = { cityId, cityName, x, y, faction, mainCityId, wildernessLost, facilitiesLost, reportId, siegeId }）。",
    },
    { name: 'events[].initiator', type: "'player' | 'agent' | null", desc: '发起事件的连接声明的登录类型。' },
    { name: 'events[].cityId', type: 'string | null', desc: '关联城池 id，无关联时为 null。' },
    { name: 'events[].buildId', type: 'string | null', desc: '关联建造 / 征兵 / 行军条目 id，无关联时为 null。' },
    { name: 'events[].detail', type: 'object', desc: '事件详情：建造开始/入队含 { kind, cost, level }（队列激活时另含 fromQueue: true；连续升级 UPGRADE toLevel 的整链另含 toLevel——此时 cost 是整链总额、level 是首个推进的等级，v37）、完成含 { kind, level }、建造取消含 { kind, level, refund }（v7）、征兵开始/入队含 { troop, count, cost, population }（队列激活时另含 fromQueue: true）、征兵完成含 { troop, count }、征兵取消含 { troop, count, refund, population }（v11）、行军出发含 { x, y, troops, purpose, arriveAt }（v16：plunder / occupy 出征另含 task）、行军结算含 { x, y, purpose, outcome（plunder_won / battle_won / battle_lost / reinforced / returned / aborted / scouted / transferred）, …胜负与战利品明细；battle_lost 详情含 survivors 与 returning（幸存部队撤回的返程行军 id，全灭为 null，v15）；plunder_won（v16）含 loot（按负重装填的战利品，v21 起含金币；v118 起为**实际入账量**）、lootPercent（v118；v130 起两档 100 / 20，只有掠夺会低于 100；v122 起 NPC 城掠夺也走同一档递减）、wasted（v118：因城池储量上限作废的资源，五种资源，全 0 = 没作废）、carry（幸存部队负重）与 returning（幸存部队返程行军 id）；battle_won 在 purpose=occupy 时含 occupied（false 时附 denial=TERRITORY_LIMIT） }、野地占领含 { x, y, terrain, level, resource, bonusRate, gatherRate }、占领失效含 { x, y, cause（npc_attack / recall）, … }、NPC 城池占领含 { x, y, cityId, name, buildings, loot }、NPC 袭击含 { x, y, target（wilderness=袭击野地 / city=袭击主城，v21）, level（编成推导等级，v21）, outcome（garrison_lost / repelled）, npcPower, …（target=city 且 outcome=garrison_lost 时另含 loot，v21） }（v12）、改名含 { from, to }（v7）、账号重置无附加详情（v9）。' },
    { name: 'events[].createdAt', type: 'string', desc: '事件时间（ISO 8601）。' },
  ],
  errors: ['INVALID_PARAMS'],
  examples: [
    {
      request: { op: Op.GET_EVENTS, seq: 3, data: { limit: 20 } },
      responses: [
      {
        op: Op.GET_EVENTS,
        seq: 3,
        ok: true,
        data: {
          events: [
            {
              id: 102,
              type: 'build_started',
              initiator: 'agent',
              cityId: CITY_ID,
              buildId: BUILD_ID,
              detail: { kind: 'farm', cost: FARM_COST },
              createdAt: STARTED_AT,
            },
            {
              id: 101,
              type: 'agent_connected',
              initiator: 'agent',
              cityId: null,
              buildId: null,
              detail: {},
              createdAt: '2026-09-25T07:59:00.000Z',
            },
          ],
        },
      },
    ],
    },
    {
      caption: 'limit 超出范围（失败响应无 data）',
      request: { op: Op.GET_EVENTS, seq: 19, data: { limit: 0 } },
      responses: [
        {
          op: Op.GET_EVENTS,
          seq: 19,
          ok: false,
          error: { code: 'INVALID_PARAMS', message: '请求参数缺失或格式不正确' },
        },
      ],
    },
  ],
  agentNote: '断线补状态的组合：GET_STATE 拿现状 + GET_EVENTS（sinceId=本地最后事件 id）补增量。事件只在主动查询时返回，不会补推。**游标注意**：sinceId 是**不含**该 id 的严格大于；事件 id 在写入时分配、提交时才可见，后台结算（Worker）与你自己的操作并发时，id 较小的事件可能比 id 较大的晚几十毫秒才可见——所以补增量时建议把 sinceId 取「本地最后事件 id − 50」左右并按事件 id 去重，不要恰好用最后一个 id。判断某次占领 / 行军结算是否入账，可按 march_started / march_completed 事件里的 buildId（行军 id）对账，也可以用 beforeId 倒序翻页确认。',
};

const REQUEST_GET_AGENT_INFO: RequestOpDoc = {
  kind: 'request',
  name: 'GET_AGENT_INFO',
  title: '查询 Agent 信息',
  preAuth: false,
  summary: '返回当前 Agent 是否在线、各在线 Agent 连接的上线时间、Agent 最近上报的计划（v10 起的 plan 快照），以及 Agent 近期事件（最新 10 条，只含 initiator 为 agent 的事件）；账号绑定状态（wechatBound / googleBound / githubBound + githubLogin，供网页设置区；Agent 令牌不在此下发——它经 GET_AGENT_TOKEN 专门协议、仅玩家连接可查，v46）。v49 起不再返回 directive（作战方针已移除：玩家改与自己的 Agent 直接讨论）。v116 新增 accountCreatedAt（账号创建时间，只读）。',
  requestFields: [],
  dataFields: [
    { name: 'accountCreatedAt', type: 'string', desc: '账号第一次创建的时间（ISO 8601，v116 新增）：取账号表已有的 accounts.created_at，玩家连接与 Agent 连接取到的值相同。纯只读字段，不参与任何游戏规则。' },
    { name: 'agentOnline', type: 'boolean', desc: '是否存在至少一条声明为 Agent 的在线连接。' },
    { name: 'connections', type: 'array', desc: '当前在线的 Agent 连接列表。' },
    { name: 'connections[].role', type: "'agent'", desc: '恒为 agent（本列表只含 Agent 连接）。' },
    { name: 'connections[].connectedAt', type: 'string', desc: '该连接的上线时间（ISO 8601）。' },
    { name: 'plan', type: 'object | null', desc: 'Agent 最近一次上报的计划（v10 新增；从未上报为 null），结构与 AGENT_REPORT_PLAN 响应的 plan 相同。' },
    { name: 'plan.nextAction', type: 'string | null', desc: '当前下一步动作；已清除为 null。' },
    { name: 'plan.overallPlan', type: 'string | null', desc: '当前整体计划；已清除为 null。' },
    { name: 'plan.updatedAt', type: 'string', desc: '最近一次上报时间（ISO 8601）。' },
    { name: 'recentEvents', type: 'array', desc: 'Agent 近期事件，元素结构与 GET_EVENTS 的 events 相同。' },
    { name: 'wechatBound', type: 'boolean', desc: '账号是否已绑定微信（v43 新增）；服务端没配置微信扫码登录时恒为 false。' },
    { name: 'googleBound', type: 'boolean', desc: '账号是否已绑定 Google（v44 新增）；服务端没配置 GOOGLE_CLIENT_ID 时恒为 false。' },
    { name: 'githubBound', type: 'boolean', desc: '账号是否已绑定 GitHub（v45 新增）；服务端没配置 GitHub OAuth App 时恒为 false。' },
    { name: 'githubLogin', type: 'string | null', desc: '绑定的 GitHub 用户名（v45 新增；未绑定为 null）。用户名可在 GitHub 改名，绑定键是数字 id，此处仅展示。' },
    { name: 'linuxdoBound', type: 'boolean', desc: '是否已绑定 Linux.do（v110）。' },
    { name: 'linuxdoLogin', type: 'string | null', desc: 'Linux.do 展示用户名；绑定键是不可变数字 id（v110）。' },
  ],
  errors: [],
  examples: [
    {
      request: { op: Op.GET_AGENT_INFO, seq: 4 },
      responses: [
      {
        op: Op.GET_AGENT_INFO,
        seq: 4,
        ok: true,
        data: {
          accountCreatedAt: '2026-09-20T11:22:33.000Z',
          agentOnline: true,
          connections: [{ role: 'agent', connectedAt: '2026-09-25T07:59:00.000Z' }],
          plan: {
            nextAction: '攒木料到 5000 后升 2 级伐木场',
            overallPlan: '先补齐四种资源建筑到 Lv3，再攒资源建军营并开始征兵',
            updatedAt: '2026-09-25T08:00:30.000Z',
          },
          wechatBound: true,
          recentEvents: [
            {
              id: 101,
              type: 'agent_connected',
              initiator: 'agent',
              cityId: null,
              buildId: null,
              detail: {},
              createdAt: '2026-09-25T07:59:00.000Z',
            },
          ],
        },
      },
    ],
    },
  ],
  agentNote: '玩家网页用它渲染 Agent 面板；Agent 也可用它确认同账号的其他 Agent 连接是否在线。',
};

/** EXCHANGE（op 37，v22 AISLG-42）：集市兑换——四基础资源按固定汇率换金币 */
export const REQUEST_EXCHANGE: RequestOpDoc = {
  kind: 'request',
  name: 'EXCHANGE',
  title: '集市兑换（资源 → 金币）',
  preAuth: false,
  summary: `把四种基础资源（粮/木/石/铁）之一按固定汇率换成金币（v22 新增，AISLG-42——满级 / 满仓后的**可持续资源出口**）：汇率 = ${EXCHANGE_INPUT_PER_GOLD} 单位资源 → 1 金（金币不可逆向兑换）。兑换即时入账、不钳储量上限（与掠夺入账同规则）；无队列、无冷却、可反复调用。存量不足返回 INSUFFICIENT_RESOURCES（附 shortfall 与 retryAfterSeconds，口径同 UPGRADE）。产出 resource_exchanged 事件（detail = { resource, amount, gold, rate }）。定位说明：兑换产出远低于官府产金（官府 Lv10 = 1000 金/h），不构成最优策略，只为过满资源保底变现。`,
  requestFields: [
    { name: 'resource', type: "'food' | 'wood' | 'stone' | 'iron'", desc: '必填。要兑换的资源（金币不可作为输入）。' },
    { name: 'amount', type: 'number', desc: `必填。兑换数量（正整数）；换得金币 = floor(amount ÷ ${EXCHANGE_INPUT_PER_GOLD})，不足 ${EXCHANGE_INPUT_PER_GOLD} 单位（换不出 1 金）返回 INVALID_PARAMS。` },
  ],
  dataFields: [
    { name: 'exchange', type: 'object', desc: '成交回执：{ resource, amount, gold（换得金币）, rate（当前汇率 = 输入单位 / 金） }。' },
    { name: 'city', type: 'object', desc: '兑换后的城池状态（字段同 GET_STATE；资源与金币已更新）。' },
  ],
  errors: ['INVALID_PARAMS', 'INSUFFICIENT_RESOURCES'],
  examples: [
    {
      caption: '把 4000 存粮换成 1000 金',
      request: { op: Op.EXCHANGE, seq: 1, data: { resource: 'food', amount: 4000 } },
      responses: [
        { op: Op.EXCHANGE, seq: 1, ok: true, data: { exchange: { resource: 'food', amount: 4000, gold: 1000, rate: EXCHANGE_INPUT_PER_GOLD }, city: '（兑换后的城池状态，字段同 GET_STATE）' } },
      ],
    },
    {
      caption: '存量不足：附缺口与重试等待秒数',
      request: { op: Op.EXCHANGE, seq: 2, data: { resource: 'wood', amount: 2000 } },
      responses: [
        { op: Op.EXCHANGE, seq: 2, ok: false, error: { code: 'INSUFFICIENT_RESOURCES', message: '资源不足以支付建造' }, data: { shortfall: { wood: 320 }, retryAfterSeconds: 21, city: '（当前城池状态）' } },
      ],
    },
  ],
  agentNote: `满级 / 满仓后的资源去处：四资源顶满上限后产出冻结，用本协议把过满资源换成金币（金币是官府升级与征募的通用货币）；兑换不设冷却，可按需分批。汇率 ${EXCHANGE_INPUT_PER_GOLD}:1 为占位决策。`,
};

export const OP_DOC: Record<Op, OpDoc> = {
  [Op.LOGIN]: REQUEST_LOGIN,
  [Op.LOGOUT]: REQUEST_LOGOUT,
  [Op.SET_NICKNAME]: REQUEST_SET_NICKNAME,
  [Op.PUSH_ACCOUNT_STATE]: PUSH_ACCOUNT_STATE,
  [Op.GET_STATE]: withCityId(REQUEST_GET_STATE),
  // v149（AISLG-328）：多城经营状态批量查询（不按 cityId 作用域）
  [Op.GET_CITIES_STATE]: REQUEST_GET_CITIES_STATE,
  [Op.GET_EVENTS]: REQUEST_GET_EVENTS,
  [Op.GET_AGENT_INFO]: REQUEST_GET_AGENT_INFO,
  [Op.BUILD_FARM]: withCityId(REQUEST_BUILD_FARM),
  [Op.BUILD]: withCityId(REQUEST_BUILD),
  [Op.UPGRADE]: withCityId(REQUEST_UPGRADE),
  [Op.CANCEL_BUILD]: REQUEST_CANCEL_BUILD,
  [Op.RENAME_CITY]: withCityId(REQUEST_RENAME_CITY),
  [Op.RESET_ACCOUNT]: REQUEST_RESET_ACCOUNT,
  [Op.DISCARD_CITY]: REQUEST_DISCARD_CITY,
  [Op.SET_CAPITAL]: REQUEST_SET_CAPITAL,
  [Op.AGENT_REPORT_PLAN]: REQUEST_AGENT_REPORT_PLAN,
  [Op.RECRUIT]: withCityId(REQUEST_RECRUIT),
  [Op.CANCEL_RECRUIT]: REQUEST_CANCEL_RECRUIT,
  [Op.DISBAND_TROOPS]: withCityId(REQUEST_DISBAND_TROOPS),
  // v85（AISLG-212）：伤兵 / 俘虏 / 逃兵的治疗 / 招降 / 劝回与放弃 / 释放
  [Op.RESTORE_TROOPS]: withCityId(REQUEST_RESTORE_TROOPS),
  [Op.RELEASE_TROOPS]: withCityId(REQUEST_RELEASE_TROOPS),
  // v88（AISLG-218）：全账号伤兵营汇总（不需要 cityId——返回的就是全部城）
  [Op.GET_TROOP_POOLS]: REQUEST_GET_TROOP_POOLS,
  [Op.CRAFT_DEFENSE]: withCityId(REQUEST_CRAFT_DEFENSE),
  [Op.CANCEL_DEFENSE_CRAFT]: REQUEST_CANCEL_DEFENSE_CRAFT,
  [Op.DISMISS_ASSIST]: REQUEST_DISMISS_ASSIST,
  [Op.GET_STRATAGEMS]: REQUEST_GET_STRATAGEMS,
  [Op.GET_ITEMS]: REQUEST_GET_ITEMS,
  // 充值（v108，AISLG-251）：仅玩家连接，不进 Agent 文档（见 protocol-doc-ops-topup.ts 的 TOPUP_AGENT_HIDDEN_OPS）
  [Op.CREATE_TOPUP]: REQUEST_CREATE_TOPUP,
  [Op.THEME_PURCHASE]: REQUEST_THEME_PURCHASE,
  [Op.BUY_ITEM]: REQUEST_BUY_ITEM,
  // 使用道具（v126，AISLG-291）：目前只有幕僚令；玩家与 Agent 通用
  [Op.USE_ITEM]: REQUEST_USE_ITEM,
  // 兑换码（v109，AISLG-253）：玩家与 Agent 通用（不进隐藏列表，MCP 会生成对应工具）
  [Op.REDEEM_CODE]: REQUEST_REDEEM_CODE,
  [Op.MOVE_CITY]: REQUEST_MOVE_CITY,
  [Op.RANSOM_HERO]: REQUEST_RANSOM_HERO,
  [Op.CAST_STRATAGEM]: REQUEST_CAST_STRATAGEM,
  [Op.PUSH_STRATAGEM]: PUSH_STRATAGEM,
  [Op.PUSH_EXPLORATION_REPORT]: PUSH_EXPLORATION_REPORT,
  [Op.GET_BATTLEFIELD]: REQUEST_GET_BATTLEFIELD,
  [Op.SIGNUP_BATTLEFIELD]: REQUEST_SIGNUP_BATTLEFIELD,
  [Op.ENTER_BATTLEFIELD]: REQUEST_ENTER_BATTLEFIELD,
  [Op.SPLIT_BATTLEFIELD_SQUAD]: REQUEST_SPLIT_BATTLEFIELD_SQUAD,
  [Op.MARCH_BATTLEFIELD_SQUAD]: REQUEST_MARCH_BATTLEFIELD_SQUAD,
  [Op.BUY_BATTLEFIELD_ITEM]: REQUEST_BUY_BATTLEFIELD_ITEM,
  [Op.FIRE_BATTLEFIELD_STRONGHOLD]: REQUEST_FIRE_BATTLEFIELD_STRONGHOLD,
  [Op.CHAIN_BATTLEFIELD_STRONGHOLD]: REQUEST_CHAIN_BATTLEFIELD_STRONGHOLD,
  [Op.GET_NOBILITY]: REQUEST_GET_NOBILITY,
  [Op.CLAIM_NOBILITY_SALARY]: REQUEST_CLAIM_NOBILITY_SALARY,
  [Op.ALLIANCE_DIPLOMACY_INVITE]: REQUEST_ALLIANCE_DIPLOMACY_INVITE,
  [Op.ALLIANCE_DIPLOMACY_RESPOND]: REQUEST_ALLIANCE_DIPLOMACY_RESPOND,
  [Op.ALLIANCE_DIPLOMACY_END]: REQUEST_ALLIANCE_DIPLOMACY_END,
  [Op.ALLIANCE_DIPLOMACY_HOSTILE]: REQUEST_ALLIANCE_DIPLOMACY_HOSTILE,
  [Op.GET_ALLIANCE_DIPLOMACY]: REQUEST_GET_ALLIANCE_DIPLOMACY,
  [Op.GET_MARKET]: REQUEST_GET_MARKET,
  [Op.CREATE_MARKET_ORDER]: REQUEST_CREATE_MARKET_ORDER,
  [Op.BUY_MARKET_ORDER]: REQUEST_BUY_MARKET_ORDER,
  [Op.CANCEL_MARKET_ORDER]: REQUEST_CANCEL_MARKET_ORDER,
  [Op.GET_LUOYANG]: REQUEST_GET_LUOYANG,
  [Op.PUBLISH_DECREE]: REQUEST_PUBLISH_DECREE,
  [Op.PUSH_BATTLEFIELD_STATE]: PUSH_BATTLEFIELD_STATE,
  [Op.GET_TILES]: REQUEST_GET_TILES,
  [Op.GET_WORLD_MAP]: REQUEST_GET_WORLD_MAP,
  [Op.GET_MAP_OVERVIEW]: REQUEST_GET_MAP_OVERVIEW,
  // 视野内的他人部队（v96，AISLG-230）：玩家与 Agent 同一接口、同一套裁剪
  [Op.GET_VISIBLE_MARCHES]: REQUEST_GET_VISIBLE_MARCHES,
  // 五方势力（v99，AISLG-239）：只读；老巢坐标对全服公开，不做迷雾裁剪
  [Op.GET_FACTIONS]: REQUEST_GET_FACTIONS,
  // 势力围攻分城（v100，AISLG-240）：预警 / 打输 / 扣城防 / 城被吞
  [Op.PUSH_FACTION_SIEGE]: PUSH_FACTION_SIEGE,
  [Op.PUSH_FACTION_LAIR]: PUSH_FACTION_LAIR,
  [Op.GET_TILE]: REQUEST_GET_TILE,
  [Op.MARCH]: withCityId(REQUEST_MARCH),
  [Op.BATCH_MARCH]: withCityId(REQUEST_BATCH_MARCH),
  [Op.EXCHANGE]: withCityId(REQUEST_EXCHANGE),
  [Op.RECALL_GARRISON]: REQUEST_RECALL_GARRISON,
  [Op.SCOUT]: withCityId(REQUEST_SCOUT),
  [Op.RECALL_MARCH]: REQUEST_RECALL_MARCH,
  [Op.GET_BATTLE_REPORTS]: REQUEST_GET_BATTLE_REPORTS,
  [Op.AGENT_COMMENT_REPORT]: REQUEST_AGENT_COMMENT_REPORT,
  [Op.AGENT_DAILY_REPORT]: REQUEST_AGENT_DAILY_REPORT,
  [Op.GET_OFFLINE_REPORT]: REQUEST_GET_OFFLINE_REPORT,
  [Op.GET_SERVER_BROADCASTS]: REQUEST_GET_SERVER_BROADCASTS,
  [Op.GET_LEADERBOARD]: REQUEST_GET_LEADERBOARD,
  [Op.GET_TECHS]: withCityId(REQUEST_GET_TECHS),
  [Op.GET_HEROES]: withCityId(REQUEST_GET_HEROES),
  [Op.RECRUIT_HERO]: withCityId(REQUEST_RECRUIT_HERO),
  [Op.DISMISS_HERO]: withCityId(REQUEST_DISMISS_HERO),
  [Op.ASSIGN_HERO]: withCityId(REQUEST_ASSIGN_HERO),
  ...PVP_OP_DOCS,
  [Op.WX_QR_CREATE]: REQUEST_WX_QR_CREATE,
  [Op.WX_SCAN]: REQUEST_WX_SCAN,
  [Op.WX_CONFIRM]: REQUEST_WX_CONFIRM,
  [Op.WX_CANCEL]: REQUEST_WX_CANCEL,
  [Op.GET_AGENT_TOKEN]: REQUEST_GET_AGENT_TOKEN,
  [Op.RESET_AGENT_TOKEN]: REQUEST_RESET_AGENT_TOKEN,
  [Op.GOOGLE_LOGIN]: REQUEST_GOOGLE_LOGIN,
  [Op.GOOGLE_BIND]: REQUEST_GOOGLE_BIND,
  [Op.GITHUB_AUTH_START]: REQUEST_GITHUB_AUTH_START,
  [Op.OAUTH_AUTH_START]: REQUEST_OAUTH_AUTH_START,
  // Linux.do 微应用（v113，AISLG-261）：仅玩家连接，不进 Agent 文档（见 protocol-doc-ops-mapp.ts 的 MAPP_AGENT_HIDDEN_OPS）
  [Op.MAPP_LOGIN]: REQUEST_MAPP_LOGIN,
  [Op.OAUTH_REDEEM]: REQUEST_OAUTH_REDEEM,
  [Op.RESEARCH_TECH]: withCityId(REQUEST_RESEARCH_TECH),
  [Op.CANCEL_RESEARCH]: REQUEST_CANCEL_RESEARCH,
  [Op.GET_MOVING_TARGETS]: REQUEST_GET_MOVING_TARGETS,
  [Op.GET_YELLOW_TURBAN]: REQUEST_GET_YELLOW_TURBAN,
  [Op.PUSH_BUILD_STATE]: PUSH_BUILD_STATE,
  [Op.PUSH_AGENT_STATUS]: PUSH_AGENT_STATUS,
  [Op.PUSH_CITY_STATE]: PUSH_CITY_STATE,
  [Op.PUSH_AGENT_PLAN]: PUSH_AGENT_PLAN,
  [Op.PUSH_RECRUIT_STATE]: PUSH_RECRUIT_STATE,
  [Op.PUSH_DEFENSE_STATE]: PUSH_DEFENSE_STATE,
  [Op.PUSH_MARCH_STATE]: PUSH_MARCH_STATE,
  [Op.PUSH_TILE_STATE]: PUSH_TILE_STATE,
  [Op.PUSH_BATTLE_REPORT]: PUSH_BATTLE_REPORT,
  [Op.PUSH_BATTLE_REPORT_COMMENT]: PUSH_BATTLE_REPORT_COMMENT,
  [Op.PUSH_NPC_ATTACK_WARNING]: PUSH_NPC_ATTACK_WARNING,
  [Op.PUSH_SERVER_BROADCAST]: PUSH_SERVER_BROADCAST,
  [Op.PUSH_TECH_STATE]: PUSH_TECH_STATE,
  [Op.PUSH_MOVING_TARGET_STATE]: PUSH_MOVING_TARGET_STATE,
  [Op.PUSH_YELLOW_TURBAN_STATE]: PUSH_YELLOW_TURBAN_STATE,
  [Op.PUSH_STARVATION_STATE]: PUSH_STARVATION_STATE,
  [Op.PUSH_HERO_STATE]: PUSH_HERO_STATE,
  [Op.PUSH_ATTACK_WARNING]: PUSH_ATTACK_WARNING,
  [Op.PUSH_WX_QR_STATUS]: PUSH_WX_QR_STATUS,
  [Op.GET_DAILY]: REQUEST_GET_DAILY,
  [Op.CLAIM_DAILY]: REQUEST_CLAIM_DAILY,
  [Op.GET_SIGNIN]: REQUEST_GET_SIGNIN,
  [Op.SIGNIN]: REQUEST_SIGNIN,
  [Op.GET_QUESTS]: REQUEST_GET_QUESTS,
  [Op.CLAIM_QUEST]: REQUEST_CLAIM_QUEST,
  [Op.GET_ACTIVITIES]: REQUEST_GET_ACTIVITIES,
  [Op.CLAIM_ACTIVITY]: REQUEST_CLAIM_ACTIVITY,
  // 聊天（v51）：条目在 protocol-doc-ops-chat.ts，对外 Agent 文档不收录
  ...CHAT_OP_DOC,
  // 竞技场（v53，AISLG-145）：条目在 protocol-doc-ops-arena.ts，玩家与 Agent 同一套规则，收录进对外 Agent 文档
  ...ARENA_OP_DOCS,
  // 武将培养与在野名将（v54，AISLG-144）：条目在 protocol-doc-ops-hero-growth.ts
  ...HERO_GROWTH_OP_DOCS,
  // 将星塔（v55，AISLG-146）：条目在 protocol-doc-ops-star-tower.ts，玩家与 Agent 同一套规则，收录进对外 Agent 文档
  ...STAR_TOWER_OP_DOCS,
  // 公告（v60，AISLG-162）：条目在 protocol-doc-ops-announcement.ts，玩家与 Agent 同一套规则，收录进对外 Agent 文档
  ...ANNOUNCEMENT_OP_DOCS,
  // 赛季（v65，AISLG-134）：条目在 protocol-doc-ops-season.ts，玩家与 Agent 同一套规则，收录进对外 Agent 文档
  ...SEASON_OP_DOCS,
  // 联盟（v66，AISLG-181）：条目在 protocol-doc-ops-alliance.ts；创建与管理类仅限玩家，对外 Agent 文档不收录（见 ALLIANCE_AGENT_HIDDEN_OPS）
  ...ALLIANCE_OP_DOCS,
  // 联盟地图标记（v69，AISLG-184）：条目在 protocol-doc-ops-alliance-mark.ts；玩家与 Agent 通用，收录进对外 Agent 文档
  ...ALLIANCE_MARK_OP_DOCS,
  // 野地设施（望楼，v97，AISLG-232）：条目在 protocol-doc-ops-facility.ts，玩家与 Agent 通用，收录进对外 Agent 文档
  [Op.FACILITY_BUILD]: REQUEST_FACILITY_BUILD,
  // 固定城联盟转让（v162，AISLG-343）
  ...CITY_TRANSFER_OP_DOCS,
  // 联盟集结（v167，AISLG-348）
  ...ALLIANCE_RALLY_OP_DOCS,
  // 联盟资源求助与捐助（v168，AISLG-350）
  ...ALLIANCE_HELP_OP_DOCS,
};
