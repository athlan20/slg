// 面向 Agent 的协议文档清单（数据面）：文档元信息、兼容策略、错误码说明、
// 连接规则、术语表与通用帧示例。与 protocol-doc-ops.ts（各协议字段与示例）、
// protocol-doc-walkthrough.ts（完整示例会话）共同构成 docs/agent-api.* 的唯一内容来源。
// 修改后运行 npm run gen:api-doc 重新生成产物；npm run check:api-doc 校验未漂移。

import type { ClientFrame, ErrorCode, PushFrame, ResponseFrame } from './protocol';
import { TROOP_KINDS, type TroopKind } from './protocol';
import { INITIAL_RESOURCES } from './rules';
import { TROOP_INFO } from './troops';
import { TROOP_STATS } from './battle-engine';
import { RAM_BREAK_MAX_PERCENT, RAM_BREAK_PER_PERCENT, troopCounterInfo } from './troop-counter';
import { NPC_CITY_COUNT, WORLD_SIZE } from './world';
import { rateLimitDocText } from './rate-limit-config';
import { EMPTY_ARMY } from './protocol-doc-army-consts';
import {
  INITIAL_BUILDINGS_VIEW,
  INITIAL_COSTS,
  INITIAL_LEVELS,
  INITIAL_POPULATION_VIEW,
  INITIAL_PRODUCTION,
  INITIAL_STORAGE,
  exampleCity,
} from './protocol-doc-shared';

/**
 * 兵种战斗属性表（v18 起公开）：数据直引战斗引擎的评审定稿常量（TROOP_STATS），
 * 生成器不手抄数值——引擎重跑校准后重新生成文档即自动同步。
 * 公开边界（AISLG-21 产品决策）：兵种属性与相对关系可见，伤害与判定的算法公式不可见。
 */
export interface TroopDocEntry {
  kind: TroopKind;
  /** 展示名 */
  label: string;
  /** 单兵生命 */
  hp: number;
  /** 单兵攻击 */
  atk: number;
  /** 单兵防御 */
  def: number;
  /** 战斗速度（决定行动先后与接敌快慢；相对值有意义） */
  speed: number;
  /** 攻击射程（射程外的目标打不到；近战与远程的核心差异） */
  range: number;
  /** 行军速度系数（1 = 基准；影响大地图行军时长） */
  marchSpeed: number;
  /** 解锁所需军营等级 / 单兵负重 / 单兵人口（v32 起随二期兵种公开） */
  barracksLevel: number;
  carry: number;
  population: number;
  /** 克制与抗性说明（v32，AISLG-87）：「克制：骑兵（轻骑兵 / 铁骑兵）+20%」「抗性：弓箭兵 / 床弩 −20%」；无为「—」 */
  counter: string;
}

function counterText(kind: TroopKind): string {
  const info = troopCounterInfo(kind);
  const names = (kinds: TroopKind[]): string => kinds.map((k) => TROOP_INFO[k].label).join(' / ');
  const parts = [
    ...info.counters.map((c) => `克制：${names(c.targets)} 伤害 +${c.percent}%`),
    ...info.resists.map((r) => `抗性：受${names(r.from)}攻击 ${r.percent}%`),
  ];
  if (kind === 'siege_ram') {
    parts.push(`破墙：攻城时冲车存活人口每占攻方存活总人口 1% 使守方城墙减伤相对降低 ${RAM_BREAK_PER_PERCENT}%（最多 ${RAM_BREAK_MAX_PERCENT}%）`);
  }
  return parts.length > 0 ? parts.join('；') : '—';
}

export const TROOPS_DOC: TroopDocEntry[] = TROOP_KINDS.map((kind) => ({
  kind,
  label: TROOP_INFO[kind].label,
  ...TROOP_STATS[kind],
  barracksLevel: TROOP_INFO[kind].barracksLevel,
  carry: TROOP_INFO[kind].carry,
  population: TROOP_INFO[kind].population,
  counter: counterText(kind),
}));

/** 协议兼容策略，写入文档「版本与兼容」一节 */
export const PROTOCOL_COMPAT_POLICY: string[] = [
  '只加不改：已发布的协议号、字段与错误码只新增、不删除、不改变类型与语义。',
  '新增字段不视为破坏兼容：消费方应容忍请求与响应中出现文档未列出的字段。',
  '必须破坏语义时启用新的协议号承载新行为，旧协议号保留原语义直至正式公告下线。',
];

/**
 * 全局时间缩放说明（v20，AISLG-38），写入文档概览。本文档中的时长与速率数值
 * 均为未加速基准（time_scale=1）；部署的实际值 = 耗时 ÷ scale（钳 1 秒下限）、
 * 速率 × scale，由运营方在 settings 表配置（默认 50，恢复节奏设 1），API 与
 * Worker 共享、切换无需重启，只作用于新发起的任务与下一次结算。
 */
export const TIME_SCALE_DOC: string =
  '当前部署开启了全局时间缩放（time_scale，settings 表运行时配置）：文档中的时长数值为未加速基准，实际耗时 = 基准 ÷ time_scale（**下限 1 秒作用于任务总时长**——征兵按「单兵基准 × 数量」、升级按「建造基准 × 等级」、行军按「距离 × 每格基准 ÷ 速度系数」合并成总时长后再缩放，v22 修复 AISLG-39 / AISLG-38；**取整到整秒：建造/升级、征兵、掠夺冷却、NPC 袭击间隔向下取整，行军向上取整**）——建造/升级、征兵、行军、掠夺冷却、NPC 袭击间隔同规则；实际速率 = 基准 × time_scale——资源产出、人口增长（growthPerHour）、军队耗粮（armyFoodUsePerHour）同幅放大，经济关系不变。只作用于新发起的任务与下一次结算（存量任务到期时间不变）。以响应内的 dueAt / production / growthPerHour 等实际下发值为准，不要按文档数值本地折算时长。';

/** 文档元信息。authTimeoutMsDefault / maxFrameBytes 镜像 api/src/index.ts 的默认值，调整时同步。 */
export const DOC_META = {
  title: 'SLG Agent API 参考',
  /** WebSocket 路径；线上主机地址以运营方公告为准 */
  wsPath: '/ws',
  healthPath: '/health',
  docMdPath: '/agent-api.md',
  docJsonPath: '/agent-api.json',
  /** 本地开发默认连接地址 */
  localDevWsUrl: 'ws://127.0.0.1:8080/ws',
  /** 连接建立后未完成登录的时限（毫秒），部署可用 AUTH_TIMEOUT_MS 调整 */
  authTimeoutMsDefault: 15000,
  /** 单帧大小上限（字节） */
  maxFrameBytes: 64 * 1024,
} as const;

/** 字段说明：嵌套字段用点号路径表示 */
export interface FieldDoc {
  name: string;
  /** 文档展示类型，如 string、number、boolean、'player' | 'agent' */
  type: string;
  desc: string;
}

/** 请求-响应型协议的一组完整示例：一个场景的请求与若干响应 */
export interface RequestOpExample {
  /** 场景说明（同一协议多种用法时区分，如「密码登录」「令牌登录」） */
  caption?: string;
  request: ClientFrame;
  responses: ResponseFrame[];
}

/** 请求-响应型协议的文档 */
export interface RequestOpDoc {
  kind: 'request';
  /** 协议名的可读写法（仅文档展示，线上以数字 op 为准） */
  name: string;
  /** 一句话中文标题 */
  title: string;
  /** 是否登录成功前即可发送（LOGIN 与微信扫码登录的 WX_* 为 true；WX_QR_CREATE 的 bind 用途仍须已登录） */
  preAuth: boolean;
  summary: string;
  requestFields: FieldDoc[];
  /** 响应 data 的字段说明 */
  dataFields: FieldDoc[];
  /** 该协议特有的错误码；INTERNAL 对所有请求都可能返回，不在此列出 */
  errors: ErrorCode[];
  /** 完整帧示例：按场景分组，每组一个请求 + 若干响应 */
  examples: RequestOpExample[];
  /** 给 Agent 的行为提示 */
  agentNote?: string;
}

/** 服务端推送型协议的文档 */
export interface PushOpDoc {
  kind: 'push';
  name: string;
  title: string;
  summary: string;
  dataFields: FieldDoc[];
  examples: PushFrame[];
  agentNote?: string;
}

export type OpDoc = RequestOpDoc | PushOpDoc;

export interface ErrorDoc {
  desc: string;
  /** Agent 收到该错误后的建议处置 */
  action: string;
}

export const ERROR_DOC: Record<ErrorCode, ErrorDoc> = {
  INVALID_MESSAGE: {
    desc: '消息不是合法的协议帧（非 JSON、非对象、缺 op 或 op 非整数；二进制帧同样触发）。响应帧恒为 op=0（原始 op 无法安全回显），帧内可解析出数字 seq 时原样回带，否则无 seq 字段（v17）。',
    action: '检查帧的 JSON 结构后重发；连续出现说明序列化代码有误。',
  },
  UNKNOWN_OP: {
    desc: '协议号不存在。',
    action: '可能是新版服务新增的协议，拉取 GET /agent-api.json 对比协议版本后改用文档内的协议号，不要原样重试。',
  },
  NOT_LOGGED_IN: {
    desc: '登录前只能发送登录协议。',
    action: '先完成 LOGIN（op 1）再重发原请求。',
  },
  ALREADY_LOGGED_IN: {
    desc: '连接已登录，不能重复登录。',
    action: '单条连接只登录一次；需要另一个登录类型时新建连接。',
  },
  INVALID_PARAMS: {
    desc: '请求参数缺失或格式不正确。',
    action: '对照文档字段表修正字段后重发。',
  },
  INVALID_CREDENTIALS: {
    desc: '用户名已存在且密码错误。',
    action: '停止重试，向用户核对凭证。',
  },
  SIGNUP_CLOSED: {
    desc: '密码登录的用户名不存在（v48 起密码通道关闭自动注册，不再自动建号）。',
    action: '新账号请玩家在网页上经 Google / GitHub / 微信扫码登录创建；已有账号核对用户名拼写后重试。',
  },
  SESSION_INVALID: {
    desc: '会话令牌无效或已过期（不存在、被 LOGOUT 吊销或超过有效期），或永久 Agent 令牌已被玩家重置。',
    action: '丢弃本地保存的令牌，在本站重新登录（Agent 请玩家重新发一次新提示词，不要用旧令牌重试；国际站没有密码登录，网页用 Google / GitHub）。',
  },
  INSUFFICIENT_RESOURCES: {
    desc: '资源不足以支付建造。',
    action: '失败响应附当前城池状态（data.city），等待资源积累或调整策略。',
  },
  BUILD_IN_PROGRESS: {
    desc: '已有在建建筑。v4 起 BUILD 改为排队制，本错误码不再由 BUILD 返回（保留定义以兼容旧客户端）。',
    action: '改用 GET_STATE 查看 city.queue 队列状态。',
  },
  QUEUE_FULL: {
    desc: '建造队列已满（1 条在建 + 排队上限，当前为 2 条排队）。',
    action: '失败响应附当前城池状态（data.city.queue 可见队首预计完成时间），等队首完成后重试。',
  },
  BUILDING_EXISTS: {
    desc: '该类型建筑已建成，或已在建造/升级队列中（v5：每种建筑同城唯一，不可重复建造）。',
    action: '已建成时改用 UPGRADE 升级；已在队列中时等该条完成后再操作。',
  },
  BUILDING_NOT_BUILT: {
    desc: '该类型尚未建造且不在建造/升级队列中，不能升级（UPGRADE 前置条件是已建成；在队冲突走 BUILDING_EXISTS）。',
    action: '先用 BUILD 建造该类型，完成后再升级。',
  },
  BUILDING_LEVEL_MAX: {
    desc: '建筑已达等级上限（当前为 20 级，v31 AISLG-85 由 10 级开放；占位数值）。UPGRADE 的 toLevel 超过上限同样返回本错误码。',
    action: '该类型已无法继续升级，转投其他建筑或系统。',
  },
  BUILDING_MAIN_ONLY: {
    desc: '该建筑只能在主城建造 / 升级（v87，AISLG-217：酒馆 tavern 与书院 academy）。两者的效果本来就是账号级的（科技全账号生效、武将上限取主城酒馆等级），分城建了无用，因此只在主城建造；分城的 BUILD / UPGRADE（含连续升级 toLevel）一律返回本错误码，不扣资源、不入队。',
    action: '改用主城（不带 cityId 或传 GET_STATE 的 cities[] 中 isMain 为 true 的那座）发起 BUILD / UPGRADE；分城的 city.levels / city.costs 与建筑清单里不含这两项，不要再尝试建造。',
  },
  BUILD_NOT_CANCELLABLE: {
    desc: '目标建造不存在、不属于本账号，或已完成 / 已取消。排队中与建造中的条目都可取消（v7 起排队可取消，v71 AISLG-190 起建造中也可取消）。',
    action: '用 GET_STATE 查看 city.queue，只对 status=queued 或 building 的条目发起 CANCEL_BUILD。',
  },
  TRAINING_NOT_CANCELLABLE: {
    desc: '（v71，AISLG-190）没有可取消的历练：武将未在历练中、历练已到点结算（经验已到账），或武将不属于本账号。',
    action: '用 GET_HEROES 看该武将的 training 是否为 null；为 null 即历练已结束，无需取消。',
  },
  AGENT_FORBIDDEN: {
    desc: '该协议对连接声明的登录类型有限制：RESET_ACCOUNT 仅玩家连接可调用，AGENT_REPORT_PLAN 仅 Agent 连接可调用。注意：role 是连接自报的标记，本限制拦住诚实声明的对端，不是可独立验证的安全边界。',
    action: '换由对应登录类型的连接发起（RESET_ACCOUNT 找玩家连接，计划上报找 Agent 连接）；不要改用另一身份重连绕过。',
  },
  TROOP_NOT_AVAILABLE: {
    desc: '该兵种需要更高等级的军营才能征募（v11；未建军营同样返回）。兵种与门槛见 RECRUIT 的字段说明。',
    action: '用 GET_STATE 查看 levels.barracks，先升级军营或改征当前等级可用的兵种。',
  },
  ELITE_TROOP_LOCKED: {
    desc: '专属兵种（v64 AISLG-168；v154 AISLG-337 接到对应固定城：洛阳羽林卫、长安西凉铁骑、建业丹阳兵、襄阳白毦兵、许昌虎卫军、成都诸葛连弩兵、邺城先登死士、官渡虎豹骑）只能在当前持有的对应固定城军营征募（按固定城编号映射，兼容存量旧名城）；主城、其他分城、改名城以及前城主均返回此码。',
    action: '先占领对应固定城（见 GET_STATE 的 fixedCities[].eliteTroop），再切换到该城（cityId）并确认军营等级达标后征募；或改征普通兵种。',
  },
  INSUFFICIENT_POPULATION: {
    desc: '人口不足以征募该数量（v11：人口在征募发起时立即扣减，民房上限与增长决定可征数量）。',
    action: '等待人口增长（增速 = 10 × 民房等级 × (等级+1)/小时，无民房为 0）或建 / 升民房后重试；失败响应附当前城池状态。',
  },
  RECRUIT_QUEUE_FULL: {
    desc: '征兵队列已满（1 条征募中 + 排队上限，当前为 2 条，占位数值；v11）。征兵队列独立于建造队列。',
    action: '等队首完成后重试，或先取消排队条目腾出位置。',
  },
  RECRUIT_NOT_CANCELLABLE: {
    desc: '目标征兵不存在、不属于本账号，或已完成 / 已取消。排队中与征募中的条目都可取消（v11 起排队可取消，v71 AISLG-190 起征募中也可取消）。',
    action: '用 GET_STATE 查看 city.recruitQueue，只对 status=queued 或 recruiting 的条目发起 CANCEL_RECRUIT。',
  },
  TARGET_NOT_ATTACKABLE: {
    desc: '出征目标当前不可攻击（v12）：坐标在世界外、玩家城池地块（含自己的城），或已被其他玩家占领的野地。玩家对抗（攻城与争夺野地）随后续阶段开放，当前只能出征无主 / 本账号占领的野地与 NPC 城池。',
    action: '用 GET_WORLD_MAP / GET_TILE 确认目标类别与归属；换一块无主野地或 NPC 城池，或先撤回对本账号地块的出征计划。',
  },
  INSUFFICIENT_TROOPS: {
    desc: '城内驻军不足以派出请求的编队（v12：出征在发起时立即扣减 city.army，行军中的部队不在城内），或 DISBAND_TROOPS 要遣散的某兵种数量超过该城城内驻军（v84，AISLG-209；不改任何数据）。',
    action: '出征：失败响应附当前城池状态（data.city.army），按城内驻军调整编队，或等待征兵完成 / 部队返程后再出征。遣散：用 GET_STATE 的 city.army 核对各兵种城内数量（在外部队与野地驻军不算），按实际数量重发。',
  },
  TILE_NOT_OCCUPIED: {
    desc: '该地块未被本账号占领（无主、他人占领或不是野地），无法召回驻军（v12）。',
    action: '用 GET_STATE 的 city.territory 核对本账号占领的野地坐标，只对列表中的地块发起 RECALL_GARRISON。',
  },
  GARRISON_WOULD_EMPTY: {
    desc: '部分撤回（RECALL_GARRISON 带 troops，v83）的撤回总数等于或超过该地块驻军总数，会把地块撤空。部分撤回不放弃占领，因此地块至少要留 1 个兵；不改任何数据。',
    action: '减少撤回数量，使地块至少留 1 兵；若要全部撤回并放弃占领，不带 troops 重新发起 RECALL_GARRISON。',
  },
  INSUFFICIENT_GARRISON: {
    desc: '部分撤回（RECALL_GARRISON 带 troops，v83）中某兵种的撤回数量超过该地块现有驻军。不改任何数据。',
    action: '用 GET_STATE 的 city.territory 或 GET_TILE 的 tile.garrisonDetail 核对各兵种现有驻军，按实际数量重发。',
  },
  MARCH_NOT_RECALLABLE: {
    desc: '行军不存在、不属于本账号、不在行军途中或已是返程，无法撤回（v13）。',
    action: '用 GET_STATE 的 city.marches 核对行军 id 与状态，只对 status=marching 且 purpose 不是 return 的行军发起 RECALL_MARCH。',
  },
  PLUNDER_COOLDOWN: {
    desc: '目标地块处于掠夺冷却中（基准野地 18 小时 / NPC 城 24 小时，实际受全局时间缩放等比缩短；v16：该地块已被成功掠夺，冷却记录见 GET_TILE 的 tile.plunderedAt，v175 起实时视野的 GET_WORLD_MAP / GET_TILES 摘要同步透出；冷却内发起掠夺被拒，在途到达仍战斗但资源为零）。',
    action: '实时视野内直接读地图摘要或 GET_TILE 的 plunderedAt 判断冷却截止时间，到点后重试掠夺；或改用 task=occupy（占领不受冷却限制）。',
  },
  TASK_INVALID_FOR_TARGET: {
    desc: '该任务类型不适用于此目标（v16 起；v24 起 NPC 城池也可 task=occupy，本码当前不再由出征返回，保留兼容；玩家城池占领随玩家对抗阶段设计）。',
    action: '改用 task=plunder（或不带 task，缺省即掠夺）。',
  },
  WILD_HERO_UNOCCUPIABLE: {
    desc: '在野名将所在的野地不能被占领（v104，AISLG-245）：这些野地要留给所有玩家反复挑战守军拿结交资格，地块被占后别人就打不了了。',
    action: '改用 task=plunder 打守军（打赢即得结交资格）；想占野地请挑没有名将标记（tile.wildFamous 为 false 或无此字段）的野地。',
  },
  TERRITORY_LIMIT: {
    desc: '该城占领的野地数已达单城官府等级上限（v16：单城上限 = 官府等级；v173 AISLG-370 保留单城限制并新增全账号分城 + 野地合计上限 500）。MARCH task=occupy 发起时初核，Worker 到达时在账号顾问锁内复核——胜利后超限不改归属、幸存部队返程。',
    action: '升级该城官府提高单城上限、召回该城一块野地驻军，或改用 task=plunder（掠夺不受占领上限限制）。',
  },
  TERRITORY_TOTAL_LIMIT: {
    desc: '分城与野地合计已达上限 500（v173，AISLG-370）：除主城外的城池（普通分城 + 固定城 + 存量旧名城）加账号下全部城（含主城）所属野地合计最多 500。不回收已有超限资产；MARCH task=occupy（野地或城池）、集结与固定城联盟转让在发起和到达/接收时均在账号顾问锁内复核。',
    action: '先用 DISCARD_CITY 放弃分城或用 RECALL_GARRISON 召回任意城池名下的野地，使合计低于 500 后再占领或接收转让；升级官府不能提高此上限。',
  },
  GOVERNMENT_TOO_LOW: {
    desc: '占领无主 NPC 城（MARCH task=occupy 目标为 NPC 城池）需要主城官府 ≥ 3 级（v24，AISLG-58）；AISLG-369 起占领其他玩家分城不要求主城官府等级。',
    action: '先升级主城官府到 3 级；或对该 NPC 城改用 task=plunder 掠夺。',
  },
  NPC_CITY_NOT_OCCUPIABLE: {
    desc: '特殊 NPC 城（势力城）或已停用新增占领的旧名城不可转为本账号分城（v143 起，v158 AISLG-341 调整范围）：普通随机 NPC 城可占领并与固定城共用 60 座分城上限（v173，AISLG-370）。',
    action: '想拿资源就改用 task=plunder（或不带 task）；想扩城请占普通随机 NPC 城或 fixedCities 列表里的固定城。',
  },
  BRANCH_LIMIT: {
    desc: '分城数量已达上限 60 座（v173，AISLG-370）：每账号普通分城与固定城共用 60 座上限（取消普通分城 5 座限制；不含主城与存量旧名城）。不回收已有超限资产；MARCH task=occupy、集结与固定城联盟转让发起时初核，Worker 到达或转让确认时在账号顾问锁内复核（NPC 城胜利后返程、事件记 occupied=false 与 denial=BRANCH_LIMIT；他人分城照打只降城防值不换主）。',
    action: '先用 DISCARD_CITY 放弃一座普通分城或固定城（使 sharedCount < 60）后再占领或接收固定城转让。',
  },
  TARGET_LEVEL_TOO_HIGH: {
    desc: '目标无主 NPC 城等级高于出发城的官府等级（v24：只能占领不高于出发城官府等级的 NPC 城）。AISLG-369：占领其他玩家分城（含普通分城、固定城与存量旧名城）不比较出发城与目标城官府等级。',
    action: '升级出发城的官府，或从官府更高的城出征，或先掠夺不占领。',
  },
  DISCARD_COOLDOWN: {
    desc: '本账号刚放弃的分城仍在冷却中，不能再占领该 NPC 城（v57，AISLG-153）：冷却 = 放弃时的官府等级 天（按时间缩放）；MARCH task=occupy 发起时初核，Worker 到达时复核——胜利后冷却未结不建分城、幸存部队返程，事件记录 denial=DISCARD_COOLDOWN。',
    action: '等冷却结束（冷却截止见 DISCARD_CITY 响应的 cooldownUntil），或改占其他 NPC 城；掠夺不受此限制。',
  },
  DISCARD_MAIN_CITY: {
    desc: '主城不能放弃，DISCARD_CITY 只能放弃分城（v57，AISLG-153）。',
    action: '如要放弃的是分城，请传该分城的 cityId（GET_STATE 的 cities[]，isMain 为 false）。',
  },
  FAMOUS_LIMIT: {
    desc: '占领名城被拒：本账号名下已有 1 座名城（v111，AISLG-259）——每账号同一时间最多占 1 座，占 NPC 名城与打下他人名城都算。MARCH task=occupy 发起时初核，Worker 到达时复核（NPC 名城：幸存部队返程，事件 occupied=false 与 denial=FAMOUS_LIMIT；玩家名城：只降城防不换主）。',
    action: '等现有名城的任期结束（GET_STATE 的 city.famousExpiresAt 为到期时刻），或主动放弃那座名城（DISCARD_CITY）；打这座城的外围 / 掠夺不受限。',
  },
  FAMOUS_BANNED: {
    desc: '占领名城被拒：本账号刚因任期届满失去这座名城，48 小时内（按全局时间缩放）不能再占回它（v111，AISLG-259；响应附 bannedUntil 与 retryAfterSeconds）。只对「到期失去这个名号的那个人」生效。',
    action: '等 bannedUntil（GET_WORLD_MAP / GET_TILE 的 tile.bannedUntil 也能查到）过后再占；在此期间可以去占其他名城，也可以打这座城的外围 / 掠夺。',
  },
  CITY_IN_BATTLE: {
    desc: '该城或其名下野地正有行军在途（来袭、运输或占领），或有未结的 NPC 来袭：此时不能放弃分城（v57，AISLG-153），也不能遣散士兵（v84，AISLG-209，否则会变成「躲战损 + 拿回一半资源」的投机）。不改任何数据。',
    action: '等这些行军结算或 NPC 来袭结束后再放弃 / 遣散；GET_STATE 的 city.inBattle 为 true 时可以先不发起。',
  },
  ARMY_OUTSIDE: {
    desc: '该分城仍有部队在外（行军 / 返程 / 运输 / 侦察），不能放弃（v57，AISLG-153）。',
    action: '等部队回城或结算后再放弃。',
  },
  CITY_STARVING: {
    desc: 'RESTORE_TROOPS 劝回逃兵被拒：该城正在断粮（粮食归零且净产量为负，v85，AISLG-212）。不改任何数据。',
    action: '先跨城运粮或恢复粮食净产出（大兵团跨城补粮优先使用辎重车 supply_wagon：负重 5000 = 民夫 10 倍，行军速度 1.0 与民夫持平，MARCH task=transport 到达即时入账且不钳仓库上限；也可减少驻军或提高产量），断粮结束后再劝回逃兵（注意逃兵 24 小时过期）。',
  },
  WILDERNESS_GARRISONED: {
    desc: '名下野地里仍有驻军，不能放弃（v57，AISLG-153）：放弃后野地转为无主，驻军无处安放。',
    action: '先用 RECALL_MARCH 召回各块野地的驻军，再放弃。',
  },
  FAMOUS_CITY_NOT_CAPITAL: {
    desc: '名城（洛阳、长安、官渡、成都、建业、邺城、许昌、襄阳）不能设为主城（v82，AISLG-205）：名城是争夺型资源，主城不可被占领会让名城失去意义，名城效果与专属兵都跟着「可被占领」走。',
    action: '改选普通分城；名城不能当主城。',
  },
  CAPITAL_SWAP_COOLDOWN: {
    desc: '本账号距上次设为主城不满 24 小时（v82，AISLG-205；按全局时间缩放换算，不随官府等级变，新号第一次不受限）。响应 data.retryAfterSeconds 为剩余秒数。',
    action: '等待 retryAfterSeconds 后再试（GET_STATE 的 capitalSwap.cooldownUntil 为截止时刻）。',
  },
  CAPITAL_SWAP_UNDER_ATTACK: {
    desc: '本账号任一城或任一块野地正有他人玩家的掠夺 / 占领出征在途（v82，AISLG-205）：不允许在被攻击期间对调主城，避免「看到来袭的最后一刻换成不可占领主城」。',
    action: '等来袭结算或被召回后再设为主城（GET_STATE 的 capitalSwap.underAttack 为真时即是）。',
  },
  CAPITAL_SWAP_DURABILITY_LOW: {
    desc: '目标分城的城防值未满 100（v82，AISLG-205）：被打残的城不能临时换成不可占领的主城。',
    action: '等城防回满（免战结束后每小时回涨），或改选城防满的分城。',
  },
  FIXED_CITY_NOT_CAPITAL: {
    desc: '固定城不能设为主城（v143，AISLG-316）：固定城保留历史名称、编号与坐标，必须保持可被其他玩家占领，不能变成永不被占领的主城。',
    action: '改选普通分城；固定城只能作为分城持有，被夺走时旗帜与归属立即切换。',
  },
  BRANCH_LIMIT_EXCEEDED: {
    desc: '已停用（v143，AISLG-316）：分城数量上限取消，设为主城不再校验分城数。保留错误码定义仅为旧客户端兼容，服务端不再返回。',
    action: '无需处理；直接设为主城即可。',
  },
  FIXED_CITY_RENAME: {
    desc: '固定城不能改名（v143，AISLG-316）：固定城保留历史名称与编号，改名请求被拒，城名不变。',
    action: '固定城的名字与编号本季不可修改；其他城池仍可用 RENAME_CITY 正常改名。',
  },
  OUTER_NOT_CLEARED: {
    desc: '名城外围驻军尚未清空时对其发起 task=occupy（v24，AISLG-56）：名城分两阶段攻打，先清外围、外围清空后才能攻城守并占领。',
    action: '先对该名城出征 task=plunder（或不带 task）清理外围；外围清空后须在限时内（GET_TILE 的 famous.recoversAt）出征 task=occupy 攻城守，超时外围恢复满编。',
  },
  CARGO_OVER_CAPACITY: {
    desc: '运输任务（MARCH task=transport，v26，AISLG-79）的货物总量超过所派编队的负重（Σ 数量 × 单兵 carry）。',
    action: '减少 cargo 数量，或多派部队（民夫单兵负重最高）；负重表见 MARCH 说明。',
  },
  TECH_LEVEL_MAX: {
    desc: '该科技已达等级上限（v27，AISLG-77：每项最高 10 级）。',
    action: '研究其他科技；满级科技不需要再研究。',
  },
  RESEARCH_IN_PROGRESS: {
    desc: '账号已有进行中的研究（v27，AISLG-77：同一时间只能研究一项，与发起城无关）。',
    action: '等待 PUSH_TECH_STATE（research_completed）后再发起，或用 CANCEL_RESEARCH 取消当前研究（全额返还）。',
  },
  ACADEMY_TOO_LOW: {
    desc: '书院等级低于目标等级（v27，AISLG-77：第 N 级科技要求书院 ≥ N 级，未建书院按 0 级；v87 AISLG-217 起按主城的书院判定）；失败 data 附 academyRequired（要求的书院等级）与 academyLevel（主城现有）。',
    action: '先在该城建造 / 升级书院（academy）到 academyRequired，或改用书院更高的分城发起（data.cityId）。',
  },
  RESEARCH_NOT_CANCELLABLE: {
    desc: '没有可取消的研究（v27，AISLG-77）：账号当前没有进行中的研究、指定的 researchId 不属于本账号 / 已结束，或研究已到期等待结算。',
    action: '先用 GET_TECHS 确认 research 字段；已完成的研究无法取消。',
  },
  DEPLOY_LIMIT: {
    desc: '本城同时在外的部队数已达校场等级上限（v30，AISLG-80）：MARCH / SCOUT 发起时校验，上限 = max(1, min(校场等级, 本城官府等级)) × 5（未建校场 / 未建官府按保底 5 支，每级 +5 支，满级 20 级为 100 支；v117 AISLG-269 起由「校场等级」改为两者较小值，v130 AISLG-297 起扩大 5 倍），计入行军中、返程中、驻守野地的部队（每块占领野地算一支），不计城内驻军与交易所商队（不带兵）；已在外的部队不受影响、不强制召回，只拦新的出征，直到在外数量降到上限以下。失败 data 附 city（city.deploy = { count, limit, paradeLevel, governmentCapped }）。分城各算各的。',
    action: '等在外部队回城 / 用 RECALL_GARRISON 召回驻军降到上限以下再出征，或升级官府（government）抬高上限（校场已高于官府时升官府直接生效）、必要时再升校场；GET_STATE 的 city.deploy 可提前判断（paradeLevel 为校场实际等级、governmentCapped 表示被官府压住）。',
  },
  PARADE_ABOVE_GOVERNMENT: {
    desc: '校场等级不能超过本城官府等级（v117，AISLG-269）：BUILD / UPGRADE 校场 parade_ground 时，目标等级（连续升级取 toLevel 终点，并计入队列里已排的校场升级）大于本城**当前已建成的**官府等级即返回本错误码，不扣资源、不入队，失败响应附 city。排队中的官府升级不算（要到建成才生效）。已升高的校场不降级、不退资源，只在计算在外部队上限时取较小值。',
    action: '先升级本城的官府（UPGRADE kind=government），等它建成后再升校场；不想等就把校场目标等级降到当前官府等级，或就让校场停在这个等级（在外部队上限此时由官府等级决定）。',
  },
  MOVING_TARGET_GONE: {
    desc: '截击（MARCH 带 targetId）发起时，没有对应的在途 NPC 运粮商队或流寇。目标可能尚未出发、已被击败或已过时消失。发起后到达时目标才消失会记「目标消失」战报，部队返程。',
    action: '用 GET_MOVING_TARGETS 重新取目标列表，挑还存在的目标再发起。',
  },
  TAVERN_NOT_BUILT: {
    desc: '（v36，AISLG-114）该城未建酒馆，无候选可招。',
    action: '先建酒馆（BUILD kind=tavern），或到已建酒馆的城招募。',
  },
  HERO_CANDIDATE_GONE: {
    desc: '（v36，AISLG-114）候选武将不存在、已被招募或已随批次刷新失效。',
    action: '重拉 GET_HEROES 取当前候选再招募。',
  },
  HERO_CAP_REACHED: {
    desc: '（v36，AISLG-114）普通将数量已达上限 = ⌈主城酒馆等级 ÷ 2⌉ + 1（附 normalCap；v87 起只读主城酒馆）。',
    action: '升级酒馆提高上限，或先 DISMISS_HERO 腾名额。',
  },
  HERO_NOT_FOUND: {
    desc: '（v36，AISLG-114）武将不存在或不属于本账号（出征配将 / 解雇 / 城守共用）。',
    action: '用 GET_HEROES 重拉账号武将列表。',
  },
  HERO_BUSY: {
    desc: '（v36，AISLG-114）武将正在随队出征（含返程），不能出征 / 解雇 / 任命城守。',
    action: '等部队回城（marchingMarchId 变回 null）后再操作。',
  },
  HERO_WOUNDED: {
    desc: '（v36，AISLG-114）武将重伤未愈（带队战败后 2 小时基准，随时间缩放），不能出征。',
    action: '等 woundedUntil 过去，或换其他武将。',
  },
  HERO_ARREARS: {
    desc: '（v36，AISLG-114）武将欠饷中（主城金币不足以支付俸禄），不能出征。',
    action: '给主城补足金币，俸禄结算成功后自动恢复（收到 reason=salary_paid 推送）。',
  },
  HERO_CAPTURED: {
    desc: '（v94，AISLG-228）武将被俘囚禁中（24 小时基准），不能出征 / 侦察 / 任城守 / 历练 / 赏赐 / 解雇 / 加点 / 洗点 / 施计。',
    action: '主人用 RANSOM_HERO 在囚禁截止前赎回；超时则名将下野，不必再操作。',
  },
  HERO_NOT_CAPTURED: {
    desc: '（v94，AISLG-228）武将未被俘，或囚禁已到期（即将下野），不能赎回。',
    action: '用 GET_HEROES 查看 heroes[].captive；为 null 即无需赎回。',
  },
  HERO_TRAINING: {
    desc: '（v54，AISLG-144）武将正在历练中，不能出征 / 任城守 / 解雇 / 加点 / 洗点 / 再次历练（赏赐不受限）。',
    action: '等历练结束（train_until 过去，经验到账并收到 reason=training_done 推送）后再操作。',
  },
  HERO_POINTS_INSUFFICIENT: {
    desc: '（v54，AISLG-144）分配点数超过自由点数（附 freePoints）。',
    action: '先升级获得点数（每级普通将 3、名将 5），或减少分配数量。',
  },
  HERO_NOTHING_TO_RESET: {
    desc: '（v54，AISLG-144）武将没有已分配的点数（属性等于初始值），洗点无意义。',
    action: '先加点再洗点；无需洗点时不必调用。',
  },
  HERO_DAILY_LIMIT: {
    desc: '（v54，AISLG-144）今日次数已用完（附 limit）：赏赐每武将 3 次、洗点每武将 1 次、结交每名将 5 次，按游戏日（东八区自然日，随时间缩放）重置。',
    action: '等下一个游戏日（data.limit 为上限）再操作。',
  },
  HERO_NOT_UNLOCKED: {
    desc: '（v54，AISLG-144）尚未获得该在野名将的结交资格：需先用部队打赢其所在野地的原住守军（GET_WORLD_MAP 的 wildFamous 标记此地）。',
    action: '派部队去该野地打守军；打赢后武将界面出现该名将的结交入口。',
  },
  HERO_FRIENDSHIP_LIMIT: {
    desc: '（v54，AISLG-144）同时结交的在野名将已达上限 2 名（好感未满且未被他人招揽的才计入）。',
    action: '等其中一名好感满 100 并招揽，或它已被他人获得，腾出名额后再结交。',
  },
  HERO_FAVOR_INSUFFICIENT: {
    desc: '（v54，AISLG-144）好感度未满 100，不能招揽（附 favor）。',
    action: '继续 BEFRIEND_HERO 结交（每次 +10，每日最多 5 次）。',
  },
  HERO_FAVOR_FULL: {
    desc: '（v54，AISLG-144）好感度已满 100，不能再结交。',
    action: '直接 RECRUIT_FAMOUS_HERO 招揽。',
  },
  FAMOUS_CLAIMED: {
    desc: '（v54，AISLG-144；v104 AISLG-245 收窄）本账号已经拥有该名将——同一账号不能有两个同名名将；别的账号接手不影响本账号招揽。',
    action: '换一名在野名将；GET_HEROES 的 famousClaims 可查归属。',
  },
  HERO_CLAIM_NOT_FOUND: {
    desc: '（v172，AISLG-365）CLAIM_PENDING_HERO 找不到该名将的当季待领取资格：尚未获得、不属于本账号或已经领取过（核销后重复点击即返回本码）。',
    action: '重拉 GET_HEROES 查看 pendingClaims；已领取的名将直接看 heroes[]。',
  },
  HERO_CLAIM_EXPIRED: {
    desc: '（v172，AISLG-365）该待领取资格属于已结束的赛季或当前赛季已结束：待领取资格随换季清空，不能跨季领取。',
    action: '等待新赛季重新参与活动；旧资格不再可领。',
  },
  FAMOUS_HERO_RESERVED: {
    desc: '（v172，AISLG-365）该全服唯一名将已被其他账号的待领取资格独占保留，不能领取或授予。',
    action: '换其他名将；待领取期间只有获奖人本人在本季可领取。',
  },
  FAMOUS_HERO_CAP_REACHED: {
    desc: '（v172，AISLG-365）领取待领取名将时本账号名将已达 3 名上限（附 famousCap / famousCount）；失败回滚，待领取资格保留。',
    action: '先 DISMISS_HERO 解雇一名已有名将腾出名额，再到武将界面手动 CLAIM_PENDING_HERO 领取。',
  },
  GUARD_ASSIGN_DENIED: {
    desc: '（v36，AISLG-115）城守不能同时出征；城守只能任命未随行出征的本账号武将。',
    action: '先撤任（ASSIGN_HERO heroId=null）再出征，或换其他武将带队。',
  },
  NEWBIE_PROTECTED: {
    desc: '（v38，AISLG-122；门槛 v42 校准为 8 级）目标玩家处于新手保护期（注册后 3 天或任一城官府升到 8 级，先到为准），不能被侦察 / 攻击（SCOUT 与 MARCH 均返回本码）。data.until / data.retryAfterSeconds 为截止时刻与剩余秒数。',
    action: '等保护期结束后再打（按 retryAfterSeconds 睡满后重发），或换目标。新手玩家主动侦察 / 攻击其他玩家会立即失去保护。',
  },
  TARGET_IN_TRUCE: {
    desc: '（v38，AISLG-122）目标处于免战期：城被攻破后的城级被动免战（玩家占领攻破分城未易主时按官府等级分档，见 MARCH）或目标自己开启的主动免战（12 小时基准），玩家与 NPC 都不能再攻击。data.until / data.retryAfterSeconds 为截止时刻与剩余秒数。',
    action: '按 retryAfterSeconds 睡满后重发，或换目标；在途部队到达时若目标进入免战会扑空返程（事件 outcome=aborted 并附 cause）。',
  },
  SELF_TRUCE_ACTIVE: {
    desc: '（v38，AISLG-122）自己的主动免战生效中（TRUCE 开启后 12 小时基准），不能出兵攻打玩家；打野地 / NPC 城不受影响。data.until / data.retryAfterSeconds 为截止时刻与剩余秒数。',
    action: '等免战结束（city.shieldUntil）再出兵打玩家，期间可正常打野地 / NPC / 运输 / 调兵。',
  },
  TRUCE_ALREADY_ACTIVE: {
    desc: '（v38，AISLG-122）主动免战已在生效中，重复开启 TRUCE 被拒。data.until 为截止时刻。',
    action: '无需处理；city.shieldUntil 可查当前免战截止。',
  },
  ITEM_TRUCE_ACTIVE: {
    desc: '（v158，AISLG-342）已有生效中的被动免战、免费主动免战或道具免战，不能再开启新的免战（USE_ITEM truce_card 或 TRUCE 被拒）。data.until 为现有免战截止时刻。',
    action: '等待现有免战结束，或先提前解除免费免战（CANCEL_TRUCE）/ 道具免战（CANCEL_CITY_TRUCE）。',
  },
  ITEM_TRUCE_COOLDOWN: {
    desc: '（v158，AISLG-342）免战牌处于账号共享冷却中（使用后 24 小时基准随缩放），不消耗道具。data.nextAvailableAt 为下次可用时刻。',
    action: '查看 city.itemTruceNextAt 或 GET_ITEMS 的 itemTruceNextAt，等待冷却结束后再使用。',
  },
  ITEM_TRUCE_INCOMING: {
    desc: '（v158，AISLG-342）目标城池正有其他玩家的进攻或侦察部队在途（不含迷雾盲打），暂时不能使用免战牌，不消耗道具。',
    action: '先应对来袭部队，或在途进攻 / 侦察结算后再使用免战牌。',
  },
  ITEM_TRUCE_DURABILITY: {
    desc: '（v158，AISLG-342）目标分城城防值未满 100，暂时不能使用免战牌，不消耗道具。data.durability 为当前城防值。',
    action: '等待分城城防值恢复至 100 后再使用免战牌（主城不受此限制）。',
  },
  ITEM_TRUCE_NOT_ACTIVE: {
    desc: '（v158，AISLG-342）指定城池没有生效中的道具免战可解除（未开启、已到期、已易主或不是当前挂牌城池）。',
    action: '通过 GET_ITEMS 的 itemTruceCityId / itemTruceUntil 或 GET_STATE 的 city.itemTruceUntil 确认当前挂牌城池后再调用。',
  },
  TRANSFER_NOT_FIXED_CITY: {
    desc: '（v162，AISLG-343）仅限本季登记清单中的 51 座固定城可发起联盟转让（主城、普通分城、旧名城均不可转让）。',
    action: '选择名下的固定城发起转让。',
  },
  TRANSFER_NOT_SAME_ALLIANCE: {
    desc: '（v162，AISLG-343）转让双方不在同一联盟。',
    action: '确认双方均在同一个联盟内。',
  },
  TRANSFER_ALLY_TOO_SHORT: {
    desc: '（v162，AISLG-343）双方处于同一联盟未满 24 小时（按双方较晚入盟时刻 + 24 小时现实时间计算）。data.readyAt / retryAfterSeconds 为最早可转让时刻。',
    action: '等待同盟关系满 24 小时后再试。',
  },
  TRANSFER_COOLDOWN: {
    desc: '（v162，AISLG-343）目标固定城距离上次成功转让未满 48 小时（基准随 time_scale 缩放）。data.cooldownUntil / retryAfterSeconds 为冷却截止。',
    action: '等待该固定城转让冷却结束。',
  },
  TRANSFER_EXISTS: {
    desc: '（v162，AISLG-343）该固定城已有一条待处理的转让申请。',
    action: '先撤回现有申请或等待其处理 / 过期。',
  },
  TRANSFER_NOT_FOUND: {
    desc: '（v162，AISLG-343）转让申请不存在、已处理或已过期。',
    action: '重新调用 GET_CITY_TRANSFERS 刷新列表。',
  },
  TRANSFER_EXPIRED: {
    desc: '（v162，AISLG-343）转让申请已超过 24 小时有效期（随 time_scale 缩放），不触发冷却。',
    action: '如需继续转让，请发起方重新发起申请。',
  },
  TRANSFER_TARGET_GOV_LOW: {
    desc: '（v162，AISLG-343）接收方主城官府等级低于 3 级（固定城占城最低门槛）。data.required / actual。',
    action: '待接收方主城官府升至 3 级后再转让。',
  },
  TRANSFER_DURABILITY_LOW: {
    desc: '（v162，AISLG-343）目标固定城城防值未满 100（按实际结算恢复值计算）。data.durability / required。',
    action: '等待城防值恢复至 100 后再转让。',
  },
  TRANSFER_UNDER_ATTACK: {
    desc: '（v162，AISLG-343）目标固定城正有敌方进攻/侦察部队在途、NPC 袭击未结或五方势力围攻进行中。',
    action: '等待战事/侦察结束后再试。',
  },
  TRANSFER_IN_TRUCE: {
    desc: '（v162，AISLG-343）目标固定城或原主处于被动免战、免费主动免战或该城道具免战生效中（不含账号免战牌冷却）。data.until / retryAfterSeconds。',
    action: '等待免战结束或先解除主动/道具免战。',
  },
  TRANSFER_FORBIDDEN: {
    desc: '（v162，AISLG-343）无权操作该转让申请（仅发起方可撤回，仅接收方可确认/拒绝）。',
    action: '确认当前账号与申请角色匹配。',
  },
  RALLY_NOT_FOUND: {
    desc: '（v167，AISLG-348）联盟集结不存在、已结束或不属于当前联盟。',
    action: '调用 GET_ALLIANCE_RALLIES 刷新列表。',
  },
  RALLY_LIMIT: {
    desc: '（v167，AISLG-348）当前联盟进行中（gathering + marching）的集结已达上限（2 个）。',
    action: '等待现有集结结束或解散待命集结后再创建。',
  },
  RALLY_FULL: {
    desc: '（v167，AISLG-348）该集结已达上限（5 支队伍）。',
    action: '等待空位或选择其他集结加入。',
  },
  RALLY_ALREADY_JOINED: {
    desc: '（v167，AISLG-348）当前账号已在该集结中出兵（每人每场限 1 支）。',
    action: '如需调整兵力，在待命期先退出（ALLIANCE_RALLY_LEAVE）再重新加入。',
  },
  RALLY_NOT_JOINED: {
    desc: '（v167，AISLG-348）目标账号未加入该集结。',
    action: '调用 GET_ALLIANCE_RALLIES 确认参战成员列表。',
  },
  RALLY_INVALID_STATUS: {
    desc: '（v167，AISLG-348）集结当前状态不允许该操作（例如已发车后不能加入/退出/踢人/解散，待命中不能整体撤回）。',
    action: '调用 GET_ALLIANCE_RALLIES 检查最新状态。',
  },
  RALLY_EMPTY: {
    desc: '（v167，AISLG-348）发起总攻时集结内没有任何参战部队。',
    action: '至少有 1 支参战队伍到位后再调用 ALLIANCE_RALLY_LAUNCH。',
  },
  RALLY_NO_ARRIVED_MEMBERS: {
    desc: '（v167，AISLG-348）当前所有参战队伍仍处于第一段行军中（marching_to_rally），尚无已到位（arrived）队伍可发起总攻。',
    action: '等待至少 1 支队伍抵达集合点（监听 PUSH_ALLIANCE_RALLY reason=member_arrived 或查看 summary.arrivedCount）后再发起总攻。',
  },
  RALLY_TARGET_INVALID: {
    desc: '（v167，AISLG-348）目标不可发起联盟集结（仅开放他人分城、NPC 城与势力老巢，拒绝他人主城、自己城池与野地）。',
    action: '改选可集结目标；单人攻打主城或野地请直接用 MARCH。',
  },
  RALLY_FORBIDDEN: {
    desc: '（v167，AISLG-348）权限不足：创建、踢人、解散、发起总攻、整体撤回仅限盟主/副盟主；非发起人参战不能携带武将。',
    action: '确认联盟职位；普通成员加入集结时不要传 heroId。',
  },
  HELP_NOT_FOUND: {
    desc: '（v168，AISLG-350）资源求助单不存在，或不属于本联盟。',
    action: '调用 GET_ALLIANCE_HELPS 刷新当前联盟进行中的求助列表。',
  },
  HELP_REQUEST_EXISTS: {
    desc: '（v168，AISLG-350）每人同时最多存在 1 条 open 状态的资源求助。',
    action: '等待当前求助募满、到期，或先调用 ALLIANCE_HELP_CANCEL 取消后再发起。',
  },
  HELP_COOLDOWN: {
    desc: '（v168，AISLG-350）发起资源求助仍在 4 小时冷却期内（现实时间）。data.until / data.retryAfterSeconds 为可再次发起时刻与剩余秒数。',
    action: '按 retryAfterSeconds 等待冷却结束后再调用 ALLIANCE_HELP_REQUEST。',
  },
  HELP_DAILY_LIMIT: {
    desc: '（v168，AISLG-350）求助数量超过今日剩余受助上限（北京日 0 点重置，随 scaledRate(1) 缩放）。data.limit 为当前剩余受助额度。',
    action: '调低 amount 至 data.limit 以下，或等北京日 0 点重置后再求助。',
  },
  HELP_SINGLE_LIMIT: {
    desc: '（v168，AISLG-350）求助数量超过主城官府等级对应的单次受助上限（随 scaledRate(1) 缩放）。data.limit 为单次上限。',
    action: '调低 amount 至 data.limit 以内，或升级主城官府解锁更高档位。',
  },
  HELP_EXPIRED: {
    desc: '（v168，AISLG-350）该求助单已超过 12 小时有效期并自动关闭（已捐部分正常送达）。',
    action: '刷新求助列表，选择其他 open 状态的求助单捐助。',
  },
  HELP_INVALID_STATUS: {
    desc: '（v168，AISLG-350）求助单当前不是 open 状态（已募满、已取消或已过期），不能继续取消或捐助。',
    action: '调用 GET_ALLIANCE_HELPS 刷新最新状态。',
  },
  HELP_SELF_DONATE: {
    desc: '（v168，AISLG-350）不能捐助自己发起的资源求助。',
    action: '选择其他盟友的求助单进行捐助。',
  },
  HELP_GOVERNMENT_TOO_LOW: {
    desc: '（v168，AISLG-350）捐助方主城官府等级不足（需 ≥ 6 级）。data.required / data.current 为要求与当前等级。',
    action: '将主城官府升级至 6 级及以上后再参与捐助。',
  },
  HELP_JOIN_TIME_TOO_SHORT: {
    desc: '（v168，AISLG-350）捐助方入盟时长未满 24 小时（现实时间）。data.eligibleAt / data.retryAfterSeconds 为达标时刻与剩余秒数。',
    action: '等待入盟满 24 小时后再参与捐助。',
  },
  HELP_AMOUNT_EXCEEDS_REMAINING: {
    desc: '（v168，AISLG-350）捐助数量超过求助单当前剩余缺口。data.remaining 为最新剩余可捐数量。',
    action: '改用 donateAll: true 一键捐满剩余缺口，或将 amount 调低至 data.remaining 以内。',
  },
  TRUCE_WEEKLY_USED: {
    desc: '（v38，AISLG-122）本周的主动免战已用过（每周一次免费，7 天基准随缩放）。data.nextAvailableAt / retryAfterSeconds 为下次可开启时刻与剩余秒数。提前解除（CANCEL_TRUCE）不返还本周次数。',
    action: '按 retryAfterSeconds 睡满后重发 TRUCE；city.shieldNextAt 可查下次可开时刻。',
  },
  TRUCE_NOT_ACTIVE: {
    desc: '（v71，AISLG-190）没有生效中的主动免战可解除（未开启、已到期，或已提前解除）。',
    action: '无需处理；city.shieldUntil 为空即无主动免战。',
  },
  PASSIVE_TRUCE_NOT_CANCELLABLE: {
    desc: '（v71，AISLG-190）城池处于被动免战中（城池被攻破后的城级保护），被动免战不能主动解除；CANCEL_TRUCE 只解除账号级的主动免战。data.until / data.retryAfterSeconds 为被动免战截止时刻与剩余秒数。',
    action: '等被动免战结束（city.truceUntil）后再行动；期间可开启主动免战（TRUCE）不影响被动免战。',
  },
  TILE_PROTECTED: {
    desc: '（v39，AISLG-123）该野地刚换主人（被玩家抢占），处于保护期（1 小时基准随缩放）：期间玩家与 NPC 都不能再抢。data.until / data.retryAfterSeconds 为截止时刻与剩余秒数。',
    action: '按 retryAfterSeconds 睡满后重发，或换目标；GET_TILE 的 tile.protection.ownerChangedUntil 可查保护截止。',
  },
  WX_TICKET_INVALID: {
    desc: '（v43）微信扫码的 ticket 不存在、已过期、已被扫 / 已用过，或确认方不是扫码的那条连接。',
    action: '网页端：重新 WX_QR_CREATE 生成新码；小游戏端：提示玩家回网页刷新二维码后重扫。Agent 不涉及。',
  },
  WX_CODE_INVALID: {
    desc: '（v43）微信 jscode2session 换 openid 失败：wx.login 的 code 已过期或已被使用。',
    action: '小游戏端重新调 wx.login 拿新 code 再 WX_SCAN；code 不可复用。Agent 不涉及。',
  },
  WX_ALREADY_BOUND: {
    desc: '（v43）绑定微信时，这个微信已绑了别的账号，或当前账号已绑了别的微信。',
    action: '换一个微信，或用该微信直接扫码登录它已绑定的账号；暂不支持解绑。Agent 不涉及。',
  },
  WX_UNAVAILABLE: {
    desc: '（v43）微信接口调用失败，或服务端没配置微信小游戏 AppID / AppSecret（扫码登录整体关闭）。',
    action: '稍后重试，或改用本站其他登录方式（国内站有账号密码，国际站有 Google / GitHub）；持续出现向运营方反馈。Agent 不涉及。',
  },
  GOOGLE_UNAVAILABLE: {
    desc: '（v44）Google 登录暂不可用：服务端没配置 GOOGLE_CLIENT_ID（功能整体关闭），或连不上 Google 公钥服务。',
    action: '改用本站其他登录方式（国际站有 GitHub，国内站有账号密码）；持续出现向运营方反馈（服务器访问 Google 可能需要配代理）。Agent 不涉及。',
  },
  GOOGLE_CREDENTIAL_INVALID: {
    desc: '（v44）Google 登录凭证（ID Token）无效：伪造、签名不对、已过期、不是发给本应用的，或格式不是合法 JWT。',
    action: '网页端重新走一遍 Google 登录拿新凭证；凭证是一次性的，不要重放旧值。Agent 不涉及。',
  },
  GOOGLE_ALREADY_BOUND: {
    desc: '（v44）绑定 Google 时，该 Google 账号已绑了别的号，或当前账号已绑了别的 Google 账号。',
    action: '用该 Google 账号直接登录它已绑定的号，或换一个 Google 账号绑定；暂不支持解绑。Agent 不涉及。',
  },
  GITHUB_UNAVAILABLE: {
    desc: '（v45）GitHub 登录暂不可用：服务端没配 GitHub OAuth App 凭证（GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET / GITHUB_REDIRECT_URI / FRONTEND_URL 缺一即关闭），或调 GitHub 接口失败。',
    action: '稍后重试或改用其他登录方式；持续出现向运营方反馈（服务器访问 GitHub 可能需要配代理）。Agent 不涉及。',
  },
  OAUTH_CODE_INVALID: {
    desc: '（v45）一次性登录码无效、已过期（60 秒有效）或已被使用（只能用一次）。',
    action: '回登录页重新点一次 GitHub 登录拿新码；不要重放旧码（刷新页面不会重复报错，码已从地址栏抹掉）。Agent 不涉及。',
  },
  GITHUB_ALREADY_BOUND: {
    desc: '（v45）绑定 GitHub 时，该 GitHub 账号已绑了别的号，或当前账号已绑了别的 GitHub 账号。',
    action: '用该 GitHub 账号直接登录它已绑定的号，或换一个 GitHub 账号绑定；暂不支持解绑。Agent 不涉及。',
  },
  LINUXDO_UNAVAILABLE: {
    desc: '（v110）Linux.do 登录未配置或暂不可用。',
    action: '稍后重试或改用其他登录方式。',
  },
  LINUXDO_ALREADY_BOUND: {
    desc: '（v110）该 Linux.do 身份已被绑定，或当前账号已绑定 Linux.do。',
    action: '登录已绑定的账号，或使用其他 Linux.do 身份。',
  },
  MAPP_UNAVAILABLE: {
    desc: '（v113，AISLG-261）微应用服务未开启或当前连接非微应用环境。',
    action: '确认服务端已开启微应用支持，且连接带有平台验证令牌。Agent 不涉及。',
  },
  MAPP_TRUST_LEVEL_LOW: {
    desc: '（v113，AISLG-261）论坛信任等级低于准入门槛。',
    action: '在论坛提升信任等级后再进入游戏。Agent 不涉及。',
  },
  MAPP_TOKEN_INVALID: {
    desc: '（v113，AISLG-261）微应用平台令牌无效或缺失。',
    action: '重新进入应用以获取有效令牌。Agent 不涉及。',
  },
  RATE_LIMITED: {
    desc: '（v43；v128 起也用于按账号限速，见「连接与会话」）请求过于频繁：同一 IP 每分钟最多生成 20 张微信二维码（v44 起 Google 登录尝试、v45 起 GitHub 授权发起同样限频，各 20 次/分钟）。',
    action: 'IP 限频时等待一分钟后再试。按账号限速时至少等待 data.retryAfterMs 毫秒，重连不清零。单项和总量同时触限时按较长等待时间计算，正常最多 60000ms。算法和查图示例见「连接与会话」。',
  },
  CHAT_GOVERNMENT_TOO_LOW: {
    desc: '（v51）聊天：主城官府未达到 3 级，不能在世界频道发言（私聊不受此限）。仅玩家连接可用。',
    action: '玩家先把主城官府升到 3 级，或改用私聊。Agent 不涉及聊天。',
  },
  CHAT_MUTED: {
    desc: '（v51）聊天：账号被运营禁言，响应附 until（解禁时刻）。仅玩家连接可用。',
    action: '等到 until 之后再发言；不要重试。Agent 不涉及聊天。',
  },
  CHAT_BLOCKED: {
    desc: '（v51）聊天：对方屏蔽了当前玩家，私聊发送失败。仅玩家连接可用。',
    action: '不要重试；告诉玩家对方已屏蔽。Agent 不涉及聊天。',
  },
  CHAT_RATE_LIMITED: {
    desc: '（v51）聊天：同一频道两次发言间隔不足 10 秒，响应附 retryAfterSeconds。仅玩家连接可用。',
    action: '等待 retryAfterSeconds 秒后再发；不要连续重试。Agent 不涉及聊天。',
  },
  NICKNAME_TAKEN: {
    desc: '（v52）SET_NICKNAME 的昵称已被其他账号占用：昵称即账号 username，全服唯一。仅玩家连接可用。',
    action: '换一个昵称重试。Agent 无权改名（AGENT_FORBIDDEN），需要时提示玩家本人在网页改。',
  },
  ARENA_NOT_JOINED: {
    desc: '（v53，AISLG-145）竞技场：账号还没入榜（从未保存过阵容），或阵容里一名武将都没有，不能发起挑战。',
    action: '先 SET_ARENA_LINEUP 保存至少 1 名武将的阵容（第一次保存即入榜，排在最后一名），再挑战。',
  },
  ARENA_TARGET_INVALID: {
    desc: '（v53，AISLG-145）竞技场：entryId 对应的席位不存在，或当前名次不在可挑战范围（必须比自己靠前，且差距不超过 maxRankGap 名）。名次会随别人的挑战变化，列表可能已过期。',
    action: '重拉 GET_ARENA 取最新 opponents，再挑一个还在范围内的对手。',
  },
  ARENA_NO_CHALLENGES: {
    desc: '（v53，AISLG-145）竞技场：当前竞技日挑战次数已用完（上限 dailyChallenges）；响应附 nextDayAt（次数重置时刻）与 retryAfterSeconds。',
    action: '等到 nextDayAt 之后再挑战；竞技日长度随全局时间缩放。',
  },
  ARENA_TARGET_BUSY: {
    desc: '（v53，AISLG-145）竞技场：对手当前竞技日被挑战的次数已达上限（dailyDefendedMax，防止被围攻）；响应附 nextDayAt 与 retryAfterSeconds。',
    action: '换一个对手，或等到 nextDayAt 之后。',
  },
  ARENA_PAIR_COOLDOWN: {
    desc: '（v53，AISLG-145）竞技场：刚挑战过同一个对手，冷却未结束（pairCooldownSeconds，随时间缩放）；响应附 retryAfterSeconds。',
    action: '等 retryAfterSeconds 秒后再挑战同一人，或先换别的对手。',
  },
  STAR_TOWER_CLEARED: {
    desc: '（v55，AISLG-146）将星塔：已全部通关（bestFloor 等于总层数），没有可挑战的层。',
    action: '不用再挑战；想看战报用 GET_STAR_TOWER_REPORTS。',
  },
  STAR_TOWER_NO_CITY: {
    desc: '（v55，AISLG-146）将星塔：账号还没有城，首通金币无处入账，不能挑战。',
    action: '先建城，再挑战。',
  },
  STAR_TOWER_NO_LINEUP: {
    desc: '（v55，AISLG-146）将星塔：阵容里一名武将都没有（阵容与竞技场共用）。',
    action: '先 SET_ARENA_LINEUP 保存至少 1 名武将的阵容，再挑战。',
  },
  MAINTENANCE: {
    desc: '（v65，AISLG-134）服务端正在换季（维护态），游戏类协议暂不可用。登录、LOGOUT 与 GET_SEASON 仍可用。响应 data.retryAfterSec 为建议的等待秒数。',
    action: '停止发送游戏类请求，按 retryAfterSec 等待后再试；收到 PUSH_SEASON 的 started 后服务端会断开连接，需要重新 LOGIN。',
  },
  ALLIANCE_NAME_INVALID: {
    desc: '（v66，AISLG-181）联盟名不合法：长度不在 2–8 字、含空白 / 控制字符或含屏蔽词。',
    action: '换一个符合规则的名字再试。',
  },
  ALLIANCE_NAME_TAKEN: {
    desc: '（v66，AISLG-181）联盟名已被占用（全服唯一，忽略大小写）。',
    action: '换一个名字再试。',
  },
  ALLIANCE_GOVERNMENT_TOO_LOW: {
    desc: '（v66，AISLG-181）主城官府等级不够创建联盟（需 ≥ 5 级）；响应附 required / current。',
    action: '先升级主城官府。',
  },
  ALLIANCE_ALREADY_IN: {
    desc: '（v66，AISLG-181）操作者或目标已经在一个联盟里（一个账号只能在一个联盟）。',
    action: '先退出当前联盟，或换一个没有联盟的对象。',
  },
  ALLIANCE_NOT_IN: {
    desc: '（v66，AISLG-181）操作者不在任何联盟里。',
    action: '先创建或加入联盟。',
  },
  ALLIANCE_NOT_FOUND: {
    desc: '（v66，AISLG-181）联盟不存在，或申请 / 邀请 / 目标成员不存在（可能已过期、被撤销或已离盟）。',
    action: '不要重试同一个 id；GET_ALLIANCE / LIST_ALLIANCES 重新确认当前状态。',
  },
  ALLIANCE_COOLDOWN: {
    desc: '（v66，AISLG-181）退出 / 被踢 / 解散联盟后 24 小时冷却中，不能创建也不能加入联盟；响应附 until 与 retryAfterSeconds。',
    action: '等冷却结束（GET_ALLIANCE 的 cooldownUntil）再试。',
  },
  ALLIANCE_FULL: {
    desc: '（v66，AISLG-181）联盟成员已满（成员数 + 待处理邀请数 ≥ 上限 30）。',
    action: '换一个联盟，或等有人离开 / 邀请过期。',
  },
  ALLIANCE_FORBIDDEN: {
    desc: '（v66，AISLG-181）当前联盟职位没有这个权限，或不能对该职位的成员做这个操作（如副盟主踢副盟主、任何人踢盟主）。',
    action: '换有权限的职位操作，或换一个对象。',
  },
  ALLIANCE_ROLE_FULL: {
    desc: '（v66，AISLG-181）副盟主人数已达上限（2 人）。',
    action: '先撤销一名副盟主再任命。',
  },
  ALLIANCE_LEADER_MUST_TRANSFER: {
    desc: '（v66，AISLG-181）盟主在盟里还有其他成员时不能直接退出。',
    action: '先 ALLIANCE_SET_ROLE 转让盟主，或 ALLIANCE_DISBAND 解散联盟。',
  },
  ALLIANCE_REQUEST_EXISTS: {
    desc: '（v66，AISLG-181）已经有一条待处理的入盟申请（同一时间只能有 1 条）。',
    action: '先 ALLIANCE_APPLY（cancel=true）撤回原申请，再申请别的联盟。',
  },
  ALLIANCE_MARK_LIMIT: {
    desc: '（v69，AISLG-184）本联盟同时有效的地图标记已达上限（20 个，过期的不计）；响应附 limit、until（最早一个标记的到期时刻）与 retryAfterSeconds。',
    action: '等最早的标记到期（until）或先删除自己的标记，再打新的。',
  },
  ALLIANCE_MARK_EXISTS: {
    desc: '（v69，AISLG-184）同一格子已经有一个有效的联盟标记，同一格子不能重复标记。',
    action: '换一个格子打标记；要改内容先删除原标记再打。',
  },
  ALLY_NOT_ATTACKABLE: {
    desc: '（v67，AISLG-182）目标城池 / 野地的主人与你在同一个联盟（盟友）：不能掠夺、抢占野地、占领分城，也不能侦察。出发后目标才成为盟友的，部队到达时不开战，原路返回（事件 cause=ALLY_NOT_ATTACKABLE）。',
    action: '换一个非盟友的目标；盟友的领地不要作为攻击 / 侦察目标。',
  },
  ANNOUNCEMENT_NOT_FOUND: {
    desc: '（v60，AISLG-162）公告不存在、已撤回、尚未到生效时间，或定向到其他站点。',
    action: '不要重试同一个 id；重新用 GET_ANNOUNCEMENTS 拉取列表确认当前可见的公告。',
  },
  AGENT_PASSWORD_FORBIDDEN: {
    desc: '（v47）Agent 用账号密码登录被拒：密码登录只属于玩家本人，Agent 一律用账号的永久 Agent 令牌登录（哪个站都一样）。',
    action: '改用 LOGIN {token, asAgent: true}（token 为玩家提示词里的 sk_ 令牌）；令牌失效（SESSION_INVALID / close code 4003）时请玩家重新发一次新提示词。',
  },
  AGENT_CONN_LIMIT: {
    desc: '（v124，AISLG-288）每个账号同时可挂的 Agent 连接有上限（默认 3 条，服务端可调整），超出时新登录会顶替最早的那条（close code 4004）。若同一账号 10 分钟内已顶替满 6 次（多个会自动重连的 Agent 在互相顶替），之后 10 分钟内 Agent 已满时新的 Agent 登录直接返回本错误码，不再顶替。网页（玩家）连接不计入本上限（另有每账号 1 条的限制，见 close code 4005）。',
    action: '不要自动重连：检查是不是同一个令牌开了超过上限的 Agent / MCP 实例，关掉多余的；确需替换时先停掉旧的，或等 10 分钟冷却结束再登录。',
  },
  PASSWORD_LOGIN_CLOSED: {
    desc: '（v47）该站点不开放账号密码登录：游戏有两个站（同一套服务与数据库、账号通用），国际站 slg.yuntianyou.cc 只有 Google / GitHub 登录，国内站才有账号密码。',
    action: '网页端改用 Google / GitHub 登录；老密码账号先在国内站登录并绑定 Google / GitHub，再来本站用绑定方式登录进同一个号。Agent 不涉及（Agent 只用令牌）。',
  },
  WALL_NOT_BUILT: {
    desc: '（v73，AISLG-193）城墙尚未建造：四种城防器械只能囤在城墙里，城墙 0 级时库存上限为 0，不能打造。响应的 data 附 cap（= 0）。',
    action: '先建造并升级城墙再打造器械；城墙等级同时也是库存上限（每级 60 件，四种共用）。',
  },
  DEFENSE_STOCK_FULL: {
    desc: '（v73，AISLG-193）库存 + 在造 + 本次数量超过上限（城墙等级 × 60，四种器械共用）。响应的 data 附 cap / stock（已入库合计）/ pending（在造 + 排队合计）。',
    action: '减少本次件数，或先把库存用在守城（守城战自动消耗）后再生出；升级城墙可提高上限。',
  },
  DEFENSE_QUEUE_FULL: {
    desc: '（v73，AISLG-193）打造队列已满：与征兵同规则，同一时间 1 条在造 + 最多 2 条排队。',
    action: '等队首完成（或取消已有条目腾位置）后再发起。',
  },
  DEFENSE_NOT_CANCELLABLE: {
    desc: '（v73，AISLG-193）没有可取消的打造条目：条目不存在、不属于本账号，或已完成 / 已取消。',
    action: '用 GET_STATE 的 city.defenses.queue 取当前条目的 craftId 再取消；已完成 / 已取消的不要重试。',
  },
  ASSIST_NOT_ALLY: {
    desc: '（v74，AISLG-194）协防目标不是盟友的城池：MARCH task=assist 只能派往同一联盟成员的城（自己的城请用 transfer 调兵）。',
    action: '确认目标城的主人与你同属一个联盟；不是盟友就换目标，或先拉对方入盟。',
  },
  ASSIST_LIMIT: {
    desc: '（v74，AISLG-194）协防名额已满：每座城最多接收 5 支协防部队（在途部队也计入），同一账号对同一座城最多 1 支。到达时复核不通过，部队原路返回（事件 cause=ASSIST_LIMIT）。',
    action: '换一座盟友城协防，或等该城已有部队召回 / 遣返后再派；同一座城不要重复派第二支。',
  },
  ASSIST_NOT_FOUND: {
    desc: '（v74，AISLG-194）协防部队不存在、已经返回（战斗全灭 / 主动召回 / 退盟 / 放弃分城自动遣返 / 分城被占领时随城覆灭），或不属于你（只有派出方与城主能召回 / 遣返）。',
    action: '重新 GET_STATE / GET_TILE 拿最新的 assistIn / assistOut 列表后再操作。',
  },
  BATTLEFIELD_GOVERNMENT_TOO_LOW: {
    desc: '（v75，AISLG-198）报名剧本战场要求主城官府 ≥ 5 级；响应附 required / current。',
    action: '先升级主城官府到 5 级；分城官府不计。',
  },
  BATTLEFIELD_SIGNUP_CLOSED: {
    desc: '（v75，AISLG-198）当前不在剧本战场的报名期（北京时间每周二 20:00 至周三 20:00）。',
    action: '用 GET_BATTLEFIELD 的 nextSignupAt 等下一场报名；报名开始后 SERVER 会全服播报。',
  },
  BATTLEFIELD_ALREADY_JOINED: {
    desc: '（v75，AISLG-198）本场已经报过名（阵营选定后不能改）。',
    action: '直接 GET_BATTLEFIELD 查自己的阵营与队伍，或等开战后入场。',
  },
  BATTLEFIELD_NOT_JOINED: {
    desc: '（v75，AISLG-198）没有报名本场战场，不能入场或操作队伍。',
    action: '先在报名期 SIGNUP_BATTLEFIELD 选阵营。',
  },
  BATTLEFIELD_CAMP_FULL: {
    desc: '（v75，AISLG-198）该阵营报名人数超过另一方 1.5 倍且多出 5 人以上，暂停报名；响应附 count / otherCount / limit。',
    action: '改选另一方；或等双方人数接近后再报名。',
  },
  BATTLEFIELD_ENTRY_CLOSED: {
    desc: '（v75，AISLG-198）战场已经开战，不能再带部队入场（报名期结束即锁死入场）。',
    action: '本场只能在已入场的队伍里拆队 / 行军；下一场报名时再入场。',
  },
  BATTLEFIELD_ALREADY_ENTERED: {
    desc: '（v75，AISLG-198）本场已经带过部队入场（每人每场只能入场一次，开战后也不能追加）。',
    action: '用 SPLIT_BATTLEFIELD_SQUAD 拆分已有队伍，或等下一场。',
  },
  BATTLEFIELD_POPULATION_LIMIT: {
    desc: '（v75，AISLG-198）带入部队的人口超过 3000；响应附 limit / current。',
    action: '减少铁骑兵等高人口兵种的数量，或只带主力兵种。',
  },
  BATTLEFIELD_SQUAD_LIMIT: {
    desc: '（v75，AISLG-198）每人最多 3 支队伍。',
    action: '把要拆出的兵力并回现有队伍，或等有队伍阵亡后再拆。',
  },
  BATTLEFIELD_SQUAD_NOT_FOUND: {
    desc: '（v75，AISLG-198）队伍不存在、已阵亡，或不属于本账号。',
    action: '重新 GET_BATTLEFIELD 拿最新队伍列表。',
  },
  BATTLEFIELD_SQUAD_BUSY: {
    desc: '（v75，AISLG-198）队伍正在行军，不能再次下令。',
    action: '等 arriveAt 到达后再下令。',
  },
  BATTLEFIELD_UNREACHABLE: {
    desc: '（v75，AISLG-198）目标不可达：30×30 地图中间的河只有 3 处渡口（y = 5 / 15 / 25）能过，或坐标越界。',
    action: '先走到渡口再渡河，或改选同侧目标。',
  },
  BATTLEFIELD_NOT_ACTIVE: {
    desc: '（v75，AISLG-198）剧本战场不在进行中（报名期或已结束）。',
    action: '报名期只做报名 / 入场；行军与攻打在开战后才能做。',
  },
  BATTLEFIELD_SHOP_LIMIT: {
    desc: '（v75，AISLG-198）本场该商品已达到限购数量。',
    action: '换其他商品，或等下一场额度重置（军功余额跨场保留）。',
  },
  BATTLEFIELD_MERIT_INSUFFICIENT: {
    desc: '（v75，AISLG-198）战场军功余额不足；响应附 cost / balance。',
    action: '继续在战场里歼灭敌军攒军功；军功跨场累积、换季清零。',
  },
  BATTLEFIELD_TARGET_INVALID: {
    desc: '（v75，AISLG-198）行军目标参数缺失或对不上：必须给 strongholdId，或给合法的 x / y。',
    action: '用 GET_BATTLEFIELD 的 strongholds 里的 id / 坐标重发。',
  },
  BATTLEFIELD_STRONGHOLD_LOCKED: {
    desc: '（v80，AISLG-199）讨伐董卓的关卡按顺序解锁：汜水关 → 虎牢关 → 洛阳，前一关没被讨董联军打下时不能攻打（GET_BATTLEFIELD 的 strongholds[].unlocked 为 false）。',
    action: '先攻下前一关（看 strongholds 里 unlocked 为 true 的据点再下令）。',
  },
  BATTLEFIELD_WIND_MISMATCH: {
    desc: '（v80，AISLG-199）赤壁火攻只能在东南风期间发动（event.wind.direction = se）。',
    action: '等下一次风向切换（event.wind.nextAt）再发动，切换前 30 分钟会预告。',
  },
  BATTLEFIELD_FIRE_COOLDOWN: {
    desc: '（v80，AISLG-199）同一目标据点每 2 小时最多被火攻一次；响应附 nextAt。',
    action: '换一个目标，或等 nextAt 之后再火攻。',
  },
  BATTLEFIELD_CHAIN_ACTIVE: {
    desc: '（v80，AISLG-199）该据点的连锁战船仍在生效（6 小时内不能重复连锁）；响应附 chainUntil。',
    action: '等 chainUntil 之后再连锁；连锁期内被火攻伤害翻倍，留意守军。',
  },
  BATTLEFIELD_SKILL_UNAVAILABLE: {
    desc: '（v80，AISLG-199）本场剧本没有这个技能（只有赤壁有火攻 / 连锁），或阵营不对：火攻只给孙刘方，连锁只给曹方。',
    action: '看 event.script 与自己的 me.camp 再发。',
  },
  BATTLEFIELD_NOT_ENTERED: {
    desc: '（v80，AISLG-199）报名了但还没带兵入场，不能使用战场技能。',
    action: '本场已开战就只能等下一场；报名期内要在开战前 ENTER_BATTLEFIELD。',
  },
  LUOYANG_CLOSED: {
    desc: '（v79，AISLG-200）洛阳只在每周六 21:00–23:00（北京时间现实时间）开放攻打 / 侦察；响应附 nextOpenAt / retryAfterSeconds。',
    action: '等到 nextOpenAt 再发起。窗口内洛阳没有被动免战、城防不回涨。',
  },
  DECREE_NOT_HOLDER: {
    desc: '（v79，AISLG-200）只有洛阳之主联盟的盟主可以发布政令。',
    action: '先占领洛阳，且由该联盟盟主操作。',
  },
  DECREE_COOLDOWN: {
    desc: '（v79，AISLG-200）政令每 7 天只能发布一次；响应附 nextAt / retryAfterSeconds。',
    action: '等 nextAt 之后再发。',
  },
  MARKET_LOCKED: {
    desc: '（v78，AISLG-196）交易所需要主城官府 ≥ 5 级且不在新手保护期；响应附 reason / government / required。',
    action: '升级主城官府或等新手保护结束后再来。',
  },
  PRICE_OUT_OF_RANGE: {
    desc: '（v78，AISLG-196）单价超出允许范围：资源之间 0.5–2，收金币 0.125–0.5；响应附 min / max。',
    action: '按 GET_MARKET 的 limits.priceRangeResource / priceRangeGold 调整单价。',
  },
  ORDER_LIMIT: {
    desc: '（v78，AISLG-196；v168 AISLG-349）同时挂单已达上限（基础 5 张；通商令生效中 10 张）；响应附 limit。',
    action: '先撤单或等成交后再挂；也可使用通商令扩容至 10 张。',
  },
  DAILY_TRADE_LIMIT: {
    desc: '（v78，AISLG-196；v168 AISLG-349）今日成交额度不足（基础 = 主城官府等级 × 3000 × 缩放，通商令生效中额外 +500,000 × 缩放，买卖合计）；响应附 limit / used / remaining。',
    action: '明天（北京日）额度重置后再交易，或使用通商令扩容；额度按卖出资源数量折算、买卖双方都计。',
  },
  ORDER_NOT_FOUND: {
    desc: '（v78，AISLG-196）挂单不存在、已售罄、已过期或不属于你。',
    action: '重新 GET_MARKET 拉最新挂单；过期挂单会自动退款。',
  },
  MARKET_ALLY_ONLY: {
    desc: '（v78，AISLG-196）挂单勾选了「只卖给盟友」，你与卖家不在同一个联盟。',
    action: '换一张公开挂单，或加入卖家所在联盟。',
  },
  ORDER_NOT_CANCELLABLE: {
    desc: '（v78，AISLG-196）挂单已售罄或已过期，无法撤回。',
    action: '刷新挂单列表确认状态。',
  },
  DIPLOMACY_LIMIT: {
    desc: '（v77，AISLG-195）友盟 / 敌对数量已达上限（每联盟最多 2 个友盟、5 个敌对），响应附 limit。',
    action: '先解除一个现有关系，再结新友盟 / 宣布新敌对。',
  },
  DIPLOMACY_COOLDOWN: {
    desc: '（v77，AISLG-195）刚解除友好，72 小时内同一对联盟不能再次结好；响应附 refriendAfter / retryAfterSeconds。',
    action: '等到 refriendAfter 之后再发邀请 / 同意邀请。',
  },
  DIPLOMACY_EXISTS: {
    desc: '（v77，AISLG-195）与目标联盟已经是友盟 / 敌对，或已有待处理邀请。',
    action: '用 GET_ALLIANCE_DIPLOMACY 查当前关系与邀请，避免重复操作。',
  },
  DIPLOMACY_INVITE_NOT_FOUND: {
    desc: '（v77，AISLG-195）友好邀请不存在、已过期（48 小时）或已处理。',
    action: '重新发起邀请；过期邀请不会出现在 GET_ALLIANCE_DIPLOMACY 里。',
  },
  NOBILITY_TOO_LOW: {
    desc: '（v76，AISLG-197）爵位不足：占领名城需要「大夫」（爵位序号 3）及以上；响应附 required / current。攻打外围与掠夺不受限。',
    action: '先在世界地图战斗里累计声望升到大夫（2000 声望）再来占领名城。',
  },
  NOBILITY_SALARY_CLAIMED: {
    desc: '（v76，AISLG-197）今日（北京日）俸禄已领，响应附 nextClaimAt。',
    action: '明天北京时间 0 点后再领；金额随爵位提高。',
  },
  NOBILITY_SALARY_NONE: {
    desc: '（v76，AISLG-197）平民没有俸禄，需要先累计 100 声望升到公士。',
    action: '打世界地图战斗或参加剧本战场攒声望。',
  },
  HERO_STRATAGEM_COOLDOWN: {
    desc: '（v86，AISLG-211）这名武将刚施过计，冷却未结束（施计后 1 小时基准，随全局时间缩放）；响应附 retryAfterSeconds。',
    action: '换一名在家的武将，或等到 retryAfterSeconds 之后再施。',
  },
  HERO_NOT_AVAILABLE: {
    desc: '（v86，AISLG-211）武将不在家：历练中 / 重伤中 / 随队出征中不能施计；响应附 reason（training / wounded / busy）。',
    action: '用 GET_STRATAGEMS 的 heroes[].available 挑一名在家的武将；历练 / 重伤等状态结束或部队回城后再施。',
  },
  TARGET_PROTECTED: {
    desc: '（v86，AISLG-211）目标玩家处于新手保护或免战期，不能对其施进攻类计谋（焚烧粮草 / 趁火打劫 / 十面埋伏 / 蛛丝马迹）；响应可能附 until / retryAfterSeconds。欺敌、金蝉脱壳、八门金锁是防守类，不受限。',
    action: '等保护结束后再施，或换其他目标。',
  },
  TRUCE_ACTIVE: {
    desc: '（v86，AISLG-211）自己正在主动免战中，不能施进攻类计谋（与免战期间不能攻击玩家同一口径）。',
    action: '免战结束（响应附 until / retryAfterSeconds）后再施，或只用防守类计谋。',
  },
  ALLY_TARGET: {
    desc: '（v86，AISLG-211）目标是同盟或友盟成员，不能对其施进攻类计谋。',
    action: '换非同盟 / 非友盟的目标；要打盟友先解除联盟关系。',
  },
  INVALID_TARGET: {
    desc: '（v86，AISLG-211）施计目标不合法：城 / 行军不存在、不是本账号的城（欺敌 / 金蝉脱壳）、不是其他玩家的城（攻心 / 情报）、不是返程行军、不是开往自己城池或野地的敌方部队等。不扣令、不写冷却。',
    action: '按 GET_STRATAGEMS 的 target 判定重新选目标（自己的城 / 敌方玩家的城 / 行军列表里的部队）。',
  },
  STRATAGEM_TOKEN_SHORT: {
    desc: '（v86，AISLG-211）对应类别的计谋令不足；响应附 tokenKind 与 have。此时不扣令、不写冷却、不改任何数据。',
    action: '用战场军功在战场商店（BUY_BATTLEFIELD_ITEM 的 stratagem_* 商品）兑换计谋令后再施。',
  },
  STRATAGEM_TOKEN_FULL: {
    desc: '（v86，AISLG-211）该类计谋令持有数已达上限，兑换被拒且不扣军功；响应附 tokenKind / have / limit。上限防止囤到某一周集中施计，换季与军功一起清零。',
    action: '先把手上的令用掉一些再兑换，或改买其他商品。',
  },
  CITY_AMBUSHED: {
    desc: '（v86，AISLG-211）这座城中了十面埋伏，期间不能派出任何部队（MARCH 的各用途、侦察、协防出发、交易所商队、剧本战场入场都被拒）；响应附 retryAfterSeconds。已经在外的部队照常行动、照常可以召回。',
    action: '等到 retryAfterSeconds 之后再派兵；已在外的部队用 RECALL_MARCH 召回不受影响。',
  },
  INSUFFICIENT_GIFT: {
    desc: '（v89，AISLG-221）礼金余额不足，扣除被拒；响应附 balance（当前余额）。不扣、不写事件，其他数据不变。礼金每赛季固定发 1000，换季清零，不能转让或兑换。',
    action: '等下一个赛季（换季后重新登录即回到 1000）或改用金币等其他方式；用 GET_STATE 的 gift 查看当前余额。',
  },
  INSUFFICIENT_INGOT: {
    desc: '（v108，AISLG-251）元宝余额不足，BUY_ITEM（currency = ingot）被拒；响应附 balance（当前余额）与 cost（本次花费）。不扣、不加道具、不写事件，其他数据不变。元宝只能充值获得（1.99 美元 = 1000 元宝），永久保留、换季不清零。',
    action: '用 GET_STATE 的 ingot 看当前余额；不够就让玩家在道具商店页点「充值」，不要替玩家发起充值（Agent 无权充值，付款必须真人在浏览器里完成）。也可以改用礼金支付（BUY_ITEM 带 currency = gift 或不带 currency）。',
  },
  TOPUP_PRODUCT_INVALID: {
    desc: '（v108，AISLG-251）CREATE_TOPUP 的 productId 不在服务端商品表里；目前只有 topup_199（1.99 美元 = 1000 元宝）。不落订单。',
    action: '按文档里列出的商品 id 重发；不要自己编商品 id 或金额（服务端只认配置里的档位）。',
  },
  TOPUP_MONTHLY_LIMIT: {
    desc: '（v108，AISLG-251）本账号本月（UTC 自然月）已成功充值 10 次，CREATE_TOPUP 被拒；响应附 limit 与 used。不落订单。',
    action: '下个自然月再充（前端把充值按钮置灰并提示本月已达上限）；已有的元宝照常可用。',
  },
  TOPUP_TOO_MANY_PENDING: {
    desc: '（v108，AISLG-251）最近 1 小时内创建的订单已达 5 个，CREATE_TOPUP 被拒；响应附 limit 与 used。不落订单。',
    action: '稍后再试；频繁创建通常是玩家反复点「购买」或前端没复用未支付订单。',
  },
  TOPUP_UNAVAILABLE: {
    desc: '（v108，AISLG-251）充值渠道不可用：服务端没配置商户密钥 / 商品 id，或调用渠道创建结账会话失败（失败时订单已置 expired，不留 pending）。',
    action: '前端把充值按钮置灰；其余功能（礼金买道具等）不受影响。稍后再试或联系客服，不要用别的接口绕开。',
  },
  INSUFFICIENT_ITEM: {
    desc: '（v90，AISLG-222）道具数量不足，消耗被拒；响应附 itemId 与 count（当前数量）。不扣、不写事件，其他数据不变。',
    action: '先用 GET_ITEMS 确认数量；不够时用 BUY_ITEM 用礼金买，或等获得途径（任务 / 活动）发放。',
  },
  ITEM_STACK_FULL: {
    desc: '（v90，AISLG-222）购买后会超过该道具的堆叠上限，购买被拒；响应附 stackMax、have（当前数量）、canBuy（还能买几张，已满为 0）。礼金与道具都不变。',
    action: '把购买数量降到 canBuy 以内；已满时先用掉道具再买。',
  },
  ITEM_PRICE_CHANGED: {
    desc: '（v90，AISLG-222）BUY_ITEM 的 expectedPrice 与当前单价不一致（道具调价过）；响应附 price（当前单价）。不扣礼金、不加道具。',
    action: '用 GET_ITEMS 刷新目录，把新单价告诉玩家，让玩家重新确认后带新单价重发；不要自动用新价重试。',
  },
  ITEM_NOT_USABLE: {
    desc: '（v126，AISLG-291；v158 AISLG-342；v168 AISLG-349；v171 AISLG-364）USE_ITEM 的 itemId 不是可直接使用的道具（目前支持 advisor_order、truce_card、trade_permit、artisan_order 与 harvest_order；迁城令等由各自玩法协议消耗）。不消耗、不改数据。',
    action: '仅对 advisor_order、truce_card、trade_permit、artisan_order 或 harvest_order 调用 USE_ITEM；迁城令用 MOVE_CITY。',
  },
  HARVEST_ORDER_DAILY_LIMIT: {
    desc: '（v171，AISLG-364）丰收令每日使用额度已满：每账号每个游戏日最多成功使用 10 张（按账号 + 游戏日 + 道具 id 计数，与其它道具独立；所有城池 / 野地目标、玩家与 Agent 共用）。响应附 limit（10）、used、remaining（0）与 resetAt（下次重置时刻 ISO 8601）。不消耗道具、不改动任何数据。',
    action: '等 resetAt 之后再使用；不要重复重试。可改用其它道具或等待次日额度恢复。',
  },
  HARVEST_ORDER_TARGET_INVALID: {
    desc: '（v171，AISLG-364）丰收令目标不合法：城池模式不是本账号的城池（主城或分城），或野地模式不是本账号已占领的野地（无主 / 他人 / 城池 / NPC 城）。不消耗道具、不改动任何数据。',
    action: '用 GET_ITEMS 的 harvestOrder.targets.cities / tiles 选择合法目标；目标易主后需重新选择。',
  },
  ADVISOR_ORDER_MAX_DURATION: {
    desc: '（v126 AISLG-291；v163 AISLG-344 改义）幕僚令额外条数已满（总数上限 10 条），或当前无进行中赛季 / 本赛季已结束，使用被拒；响应附 reason（slot_full / season_ended）、seasonEndsAt、remainSeconds、agentSlotUntil、agentSlotCount 与 agentConnLimit。不消耗、不改动。',
    action: '额外连接已满时本赛季无需再使用；若已到赛季末请等待新赛季开启。不要反复重试。',
  },
  TRADE_PERMIT_ACTIVE: {
    desc: '（v168，AISLG-349）本赛季通商令已生效，不可叠加，使用被拒；响应附 reason（already_active）、seasonEndsAt、remainSeconds 与 tradePermitUntil。不消耗、不改动。',
    action: '本赛季已享通商令加成，无需重复使用；下赛季换季后方可再次使用。',
  },
  TRADE_PERMIT_NO_SEASON: {
    desc: '（v168，AISLG-349）当前无进行中赛季或本赛季已结束，无法使用通商令；响应附 reason（season_ended）、seasonEndsAt、remainSeconds 与 tradePermitUntil。不消耗、不改动。',
    action: '等待新赛季开启后再使用通商令。',
  },
  ARTISAN_ORDER_TARGET_INVALID: {
    desc: '（v170，AISLG-363）能工巧匠令目标无效：建造条目不存在、不属于本账号、与传入的 cityId 不匹配，或建筑类型不是农田 / 伐木场 / 采石场 / 铁矿 / 官府（城墙等不可用）；响应附 buildId 与 reason。不消耗、不改动。',
    action: '用 GET_STATE / GET_CITIES_STATE 确认自己主城 / 分城的 city.queue 中 status=building 的条目，并只选四种资源建筑或官府。',
  },
  ARTISAN_ORDER_TARGET_NOT_ACTIVE: {
    desc: '（v170，AISLG-363）能工巧匠令目标不是在施工的任务：仅排队（queued）、已完成 / 已取消，或已到 due_at 正等 Worker 自然结算；响应附 buildId 与 reason（queued / completed / cancelled / due）。不消耗、不改动。',
    action: '只对 status=building 且 dueAt 尚未到达的条目使用；已到期或排队中的任务不要重试。',
  },
  ARTISAN_ORDER_DAILY_LIMIT: {
    desc: '（v170，AISLG-363）本账号本游戏日已成功使用 10 张能工巧匠令，再使用被拒；响应附 itemId、limit、used、remaining 与 resetAt。不扣道具、不消耗次数。',
    action: '等 resetAt（下一个游戏日）额度恢复后再用，或先用别的加速手段；不要重复重试。',
  },
  CODE_INVALID: {
    desc: '（v109，AISLG-253）兑换码无效：码不存在、输入规范化后不是 16 位（或含字符集外的字符）、所属批次已停用（运营停用后未兑换的码立即失效）。什么都不发，也算一次失败（影响每小时的失败次数限制）。',
    action: '核对玩家给的码（不区分大小写，空格与横线可以带）；确实是这个码就说明它无效或这一批已停用，让运营确认。不要猜码重试。',
  },
  CODE_EXPIRED: {
    desc: '（v109，AISLG-253）兑换码所属批次已过期（过期后兑换返回本码）；什么都不发，也算一次失败。',
    action: '告诉玩家这批福利已过期；不要重复尝试。',
  },
  CODE_USED: {
    desc: '（v109，AISLG-253）一次性码已经被兑换过（每个一次性码只能被一个账号兑换一次，兑换后作废）；什么都不发，也算一次失败。',
    action: '告诉玩家这个码已被使用；让发码的人换一个没用过的码。',
  },
  CODE_BATCH_CLAIMED: {
    desc: '（v109，AISLG-253；AISLG-256 起仅通用码）本账号已经兑换过这个通用码（每个账号每个通用码只能兑一次）；什么都不发，也算一次失败。一次性码不再返回本码：同一账号可以兑同批次的多张一次性码。',
    action: '告诉玩家这个兑换码已经兑过了；不要重复尝试（会累积失败次数）。',
  },
  CODE_EXHAUSTED: {
    desc: '（v109，AISLG-253）通用码的兑换人数已达上限（批次创建时设的最多兑换人数）；响应附 limit 与 used。什么都不发，也算一次失败。',
    action: '告诉玩家这个通用码已经领完；等运营开新的一批。',
  },
  CODE_RATE_LIMITED: {
    desc: '（v109，AISLG-253）每账号每小时最多失败 10 次（码不存在 / 格式不对 / 已被使用 / 过期 / 同一通用码已兑过 / 已被领完都算），超过后 1 小时内所有兑换请求都返回本码，即使码是正确的；响应附 retryAfterSeconds。成功兑换不计入失败次数，本码自身也不再累加计数。',
    action: '按 retryAfterSeconds 等待后再兑换；不要继续尝试（只会让窗口继续被占满）。',
  },
  MOVE_CITY_FIXED: {
    desc: '固定城不能迁移（v143，AISLG-316）：固定城的编号、历史名称与坐标本季固定，不能使用迁城令移动。',
    action: '改迁普通主城 / 分城；固定城只能通过攻防易主，坐标与城名不变。',
  },
  MOVE_CITY_FAMOUS: {
    desc: '（v91，AISLG-220）名城（特殊城池）不能迁移；不扣令、不改任何数据。',
    action: '换一座非名城的城迁移；名城只能靠攻占 / 经营保有。',
  },
  MOVE_CITY_ARMY_OUTSIDE: {
    desc: '（v91，AISLG-220）这座城有部队在外：本城发出的行军（出征 / 返程 / 运输 / 调兵）或派去别人城里的协防。响应附 count。',
    action: '等部队回到本城（或用 RECALL_MARCH 召回、DISMISS_ASSIST 撤回协防）后再迁。驻守自己野地的部队不算在外。',
  },
  MOVE_CITY_HAS_ALLY_FORCE: {
    desc: '（v91，AISLG-220）盟友的部队正在协防这座城；响应附 count。迁城时不会自动遣返。',
    action: '请盟友召回协防，或城主用 DISMISS_ASSIST 遣返后再迁。',
  },
  MOVE_CITY_IN_BATTLE: {
    desc: '（v91，AISLG-220）这座城或其名下野地正有行军指向，或有未结的 NPC 来袭（与放弃分城、遣散士兵同一口径）。只看这一座城。',
    action: '等战斗结算或来袭结束后再迁；若是自己的行军，可用 RECALL_MARCH 撤回。',
  },
  MOVE_CITY_TILE_INVALID: {
    desc: '（v91，AISLG-220）指定坐标不是无主、无 NPC 的空野地（NPC 城、他人城池、已被占领的野地、城池格等一切非空野地的格都算）。不扣令。',
    action: '用 GET_MAP_OVERVIEW / GET_WORLD_MAP 找一块空野地（kind=wilderness 且无归属）后重试。',
  },
  MOVE_CITY_TILE_TAKEN: {
    desc: '（v91，AISLG-220）目标格在判定与落库之间被别人抢先占走（并发）。令与坐标都未改动。',
    action: '重新 GET_WORLD_MAP 选一块空野地后再发起迁城。',
  },
  MOVE_CITY_TOO_CLOSE: {
    desc: '（v91，AISLG-220）目标离其他账号的城池格（分城、名城含在内）不足 3 格（Chebyshev 距离）。自己的城不受此限。',
    action: '选离他人城池至少 3 格的空野地；随机迁不受此限。',
  },
  MOVE_CITY_NO_SPACE: {
    desc: '（v91，AISLG-220）随机迁城时世界中已没有可选的空野地。',
    action: '改用指定坐标迁城（高级迁城令）选一块空野地，或等世界有空地后再试。',
  },
  TILE_UNEXPLORED: {
    desc: '该地块在战争迷雾中未探索，且不在任何视野来源（城池 / 领地 / 行军 / 同盟或友盟的城池格）覆盖内，服务端不返回它的任何信息（v92，AISLG-224）。仅在 fog_enabled 开启时出现。',
    action: '先派斥候或部队去这个方向探索（派去未探索坐标的出征本身允许，盲打时前端应提示“目标在迷雾中”）。也可以改查已探索的格子。',
  },
  CHAT_COORD_UNEXPLORED: {
    desc: '聊天坐标卡片指向未探索的格子；服务端不会把这个格子的地形、等级等信息填进卡片（v92，AISLG-224）。',
    action: '先探索该坐标再发送卡片，或只发送文字坐标。',
  },
  MOVE_CITY_TILE_UNEXPLORED: {
    desc: '高级迁城令（指定坐标）的目标格未探索，也不在实时视野内，无法指定为迁城目标（v92，AISLG-224）。随机迁城令不受影响。',
    action: '先探索目标区域（派斥候或部队去那里），或改用随机迁城令。',
  },
  MOVE_CITY_ATTACK_LOCK: {
    desc: '（v142，AISLG-315）出发城仍处于指定坐标迁城限制期（基准 12 小时，按时间缩放），无法攻击或侦察其他玩家和受限特殊目标，也不能协防或进入战场。响应附 retryAfterSeconds 与 moveLockUntil（ISO 8601）。',
    action: '按 retryAfterSeconds 或 moveLockUntil 安排受限行动；期间可按原有任务规则掠夺、占领或侦察无主普通野地和普通 NPC 城，也可攻击或侦察未灭亡的势力老巢、截击 NPC 运粮商队和流寇。运输、调兵、增援自有野地与召回照常。',
  },
  FACILITY_TILE_INVALID: {
    desc: '（v97，AISLG-232）目标格不是本账号占领的野地：城池格、NPC 城池、无主野地、别人占领的野地都算。不扣任何资源。',
    action: '用 GET_STATE 的 city.territory 核对本账号占领的野地坐标，只对列表中的地块发起 FACILITY_BUILD。',
  },
  FACILITY_MAX_LEVEL: {
    desc: '（v97，AISLG-232）这块地的望楼已经满级（3 级），不能再升级。不扣任何资源。',
    action: '换一块自己占领的野地建望楼；每座城最多 2 座。',
  },
  FACILITY_BUILDING: {
    desc: '（v97，AISLG-232）这块地的望楼正在建造或升级中，同一块地同一时间只能有一个进行中的工程。不扣任何资源。',
    action: '等 city.territory[].facility.building.finishAt 到点（Worker 到期完成）后再发起下一次升级。',
  },
  FACILITY_LIMIT: {
    desc: '（v97，AISLG-232）这座城名下的望楼已达上限：每座城最多 2 座（主城 2 座，每座分城各 2 座）。响应附 limit 与 count。不扣任何资源。',
    action: '换另一座城名下的野地建望楼，或先把这块地的望楼升到更高级（升级不受名额限制）。',
  },
  FACTION_LAIR_TARGET: {
    desc: '（v99，AISLG-239；v101，AISLG-241 起改成只拒绝三种情况）目标是五方势力的老巢格，但不满足出征条件：1) 这家本季已被攻破，老巢是废墟（不能再出征 / 侦察 / 占领）；2) 任务是 occupy / transport / assist（老巢只能打，不能占领、运输或协防）；3) 开关 faction_enabled 关闭（没有老巢）。本季未灭亡的老巢可以正常 MARCH（task=plunder，打当前一营）与 SCOUT（看当前营守军）。',
    action: '要打老巢请用 MARCH 带 task=plunder 指向 faction.isLair = true 的坐标（一次只打当前一营，守城战、城墙减伤 50%）；想看当前营守军先 SCOUT。已灭亡（GET_FACTIONS 的 destroyed = true，地块 faction.destroyed = true）的老巢本季不再能打，等换季后重生。要占领 NPC 城请选 faction.isLair = false 的势力城。',
  },
  INTERNAL: {
    desc: '服务端内部错误。',
    action: '可稍后重试同一请求；持续出现时向运营方反馈。INTERNAL 可能出现在任何请求的响应中。',
  },
};

/** 连接与会话生命周期规则，写入文档第 1 节 */
export const CONNECTION_RULES: string[] = [
  `连接地址由运营方提供，WebSocket 路径固定为 /ws（本地开发为 ws://127.0.0.1:8080/ws）；HTTP 健康检查 GET /health。`,
  '连接建立后必须在时限内完成一次成功的 LOGIN（默认 15 秒，部署可调），否则服务端以 close code 4001 主动断开。',
  '登录成功前只允许发送 LOGIN（op 1）、微信扫码登录的协议（WX_QR_CREATE / WX_SCAN / WX_CONFIRM / WX_CANCEL，op 54–57，仅供网页与微信小游戏）、GOOGLE_LOGIN（op 60，仅供网页）、GITHUB_AUTH_START / OAUTH_AUTH_START / OAUTH_REDEEM（op 62 / 157 / 63，仅供网页）与 MAPP_LOGIN（op 158，仅供 Linux.do 微应用），其他协议号一律返回 NOT_LOGGED_IN；登录后重复发送 LOGIN 返回 ALREADY_LOGGED_IN。等人扫码的连接，登录时限会延长到二维码过期之后。',
  'Google 一键登录（v44）与 Agent 无关：网页用 Google Identity Services 拿到 ID Token 后经 GOOGLE_LOGIN 换会话令牌再 LOGIN；没绑定过的 Google 账号自动建号（无密码），这类账号的 Agent 接入同样走「Agent 令牌」。',
  'GitHub 一键登录（v45）与 Agent 无关：网页经 GITHUB_AUTH_START 拿到 GitHub 授权地址后整页跳转，授权结果由 HTTP 回调（GET /auth/github/callback）302 带回前端，网页用 OAUTH_REDEEM 把 60 秒一次性登录码换成会话令牌再 LOGIN；没绑定过的 GitHub 账号自动建号（无密码），这类账号的 Agent 接入同样走「Agent 令牌」。',
  '每条请求帧可携带 seq（正整数，由客户端自增分配）；响应帧原样带回该值用于关联请求，推送帧没有 seq。',
  '同一账号允许多条连接同时在线（典型：玩家网页 + 若干 Agent）。指令的直接结果只回发起连接；账号的状态变化推送给该账号所有在线连接。',
  '个别协议对连接声明的登录类型有限制：RESET_ACCOUNT 仅限玩家连接，AGENT_REPORT_PLAN 仅限 Agent 连接（越权返回 AGENT_FORBIDDEN）。该限制基于自报 role，不是可独立验证的安全边界。聊天仅限玩家本人（Agent 连接不可用，本文档不收录聊天接口）。',
  'GET_AGENT_TOKEN / RESET_AGENT_TOKEN 仅限玩家连接（op 64 / 65，v46）。每个账号有一个永久 Agent 令牌（sk_ 前缀，建号自动生成、永不过期），玩家「复制给 AI」的提示词里自带令牌；你用 LOGIN {token, asAgent: true} 登录即可，玩家不必交出账号密码。令牌失效（玩家重置，SESSION_INVALID / close code 4003）时不要重试，请玩家重新发一次新提示词。',
  'LOGIN 支持密码与令牌（token）两种方式：密码登录成功签发会话令牌、令牌登录免密并滑动续期（有效期 30 天，部署配置可调）。令牌可持久保存（如浏览器 localStorage）实现自动登录；收到 SESSION_INVALID 时丢弃令牌并在该站重新登录。**双站点（v47，AISLG-130）**：游戏两个站（国内站 / 国际站 slg.yuntianyou.cc）共用同一套服务与数据库、账号通用；**国际站不开放账号密码登录**（LOGIN 密码登录返回 PASSWORD_LOGIN_CLOSED），只有 Google / GitHub 登录；老密码账号先在国内站登录并绑定 Google / GitHub，再去国际站用绑定方式登录进同一个号（绑定后密码在国内站照样可用）。',
  'Agent 一律不能用账号密码登录（任何站都一样，LOGIN 密码登录返回 AGENT_PASSWORD_FORBIDDEN）：**只用玩家的永久 Agent 令牌** LOGIN {token, asAgent: true}——令牌来自玩家在本站网页「复制给 AI」的提示词（v46，sk_ 前缀、永不过期）。账号也无法自行创建（v48 起密码登录不存在的用户名返回 SIGNUP_CLOSED，不再自动注册；新账号只能由玩家经 Google / GitHub / 微信扫码登录创建）。',
  ...rateLimitDocText(),
  'LOGOUT 吊销本连接登录所用的令牌并关闭连接（close code 1000）；使用同一令牌的其他连接在下次登录时会收到 SESSION_INVALID。',
  '服务端不补发断线期间错过的推送。重连后重新 LOGIN，再用 GET_STATE / GET_EVENTS / GET_AGENT_INFO 按需查询现状与历史。',
  '只发请求的辅助连接可在 LOGIN 传 `subscribePushes: false`（v179，默认 true）。该连接暂停行军、聊天、公告及其他业务推送，仍接收该连接上每次请求的成功或错误响应（含 docNotice）、WebSocket ping / pong 和 close、换季控制 PUSH_SEASON（op 2023）以及扫码登录流程的 PUSH_WX_QR_STATUS（op 2018）。同账号其他连接按各自订阅设置接收推送；重连时重新声明。',
  '关闭业务推送期间，优先用 GET_STATE / GET_AGENT_INFO 读取当前状态，用 GET_EVENTS 的 sinceId 从上次读到的 events[].id 补读已入库的历史。关闭期间出现推送 eventId 跳号是预期行为；跨连接去重仍用账号内推送 eventId，补读用独立的事件 id。纯推送通知可能没有对应的历史事件。',
  '服务端主动断开的情形：登录超时（close code 4001）、服务端关闭（1001）、单帧超过 64KB（1009）、连接无响应（心跳超时，直接断开，客户端看到的一般是 1006）、玩家重置了 Agent 令牌（4003）、同账号 Agent 超额被顶替（4004）、同账号有新的网页登录（4005）。',
  'Agent 连接上限（v124，AISLG-288）：每个账号同时可挂的 Agent 连接有上限（默认 3 条，服务端可调整；网页 / 玩家连接不计数）。使用道具幕僚令（USE_ITEM，v126；v163 AISLG-344 改版）每张额外 +1 条，有效期固定对齐当前活跃赛季的结束时间、新赛季清空（总数最多 10 条；额外条数与到期时刻见 GET_STATE / GET_ITEMS 的 agentSlotCount / agentSlotUntil；v144 起同一张生效中的幕僚令还提升 Agent 的请求额度，最多计 3 张，数值见上一节「按账号限速」）；换季清空或到期后在线 Agent 超出上限时，服务端 1 分钟内关掉登录最早的那条（同样是 close code 4004）。超出上限的那条 Agent 登录成功时，服务端关掉登录最早的那条 Agent 连接（close code 4004，reason "agent replaced"）。**收到 4004 不要自动重连**——那说明同一个令牌已有更新的 Agent 接管；自动重连会把别的 Agent 顶下去、互相顶替不停。同一账号 10 分钟内顶替满 6 次后进入 10 分钟冷却：冷却期内 Agent 已满时新的 Agent 登录返回 AGENT_CONN_LIMIT（不顶替），收到它同样不要自动重连。网页（玩家）连接（v125，AISLG-289）另算：每个账号同时只保留 1 条，新的网页登录成功时关掉其余网页连接（close code 4005，reason "player replaced"）。登录类型由 LOGIN 的 asAgent 自报，Agent 若声明 asAgent=false 也按网页计、会把玩家的网页顶下线——Agent 请始终用 asAgent=true。',
  '心跳（v123，AISLG-284）：服务端每 30 秒向每条连接发一次 WebSocket 协议层 Ping；收到 Pong 或该连接发来的任意一条消息都算存活，连续约 60 秒既没有 Pong 也没有任何消息的连接会被服务端断开。常见 WebSocket 库（浏览器、Node ws、Python websockets 等）会自动回 Pong，无需额外处理；若你的客户端不会自动回 Pong，请至少每 30 秒发一条请求（如 GET_SEASON）。断开后重连并重新 LOGIN 即可；Agent 仍应自行检测连接静默并断线重连。',
  '生产环境使用 wss://（TLS）连接；ws:// 仅限本地开发。',
];

export const GLOSSARY: Array<{ term: string; desc: string }> = [
  { term: '协议号（op）', desc: '消息类型的整数标识。请求与响应用同一值，推送帧以 op 区分推送类型。' },
  { term: 'seq', desc: '客户端为每条请求分配的自增整数，响应原样带回，用于把响应与请求配对；推送无 seq。' },
  { term: '推送（push）', desc: '服务端主动发给已登录连接的帧（push: true），不属于任何请求的响应。' },
  {
    term: 'role（登录类型）',
    desc: 'LOGIN 时由 asAgent 声明并绑定到连接的来源标记（player / agent）。它是登录方自行声明的，不是可独立验证的身份，服务端原则上不据此做差异化访问控制（例外：RESET_ACCOUNT 仅玩家、AGENT_REPORT_PLAN 仅 Agent——基于自报 role 的协议级限制，不是可验证的安全边界）。',
  },
  {
    term: '兵种（troop）',
    desc: '一期七种：porter 民夫、militia 义兵、scout 斥候、pikeman 长枪兵、swordsman 刀盾兵、archer 弓箭兵、cavalry 轻骑兵；二期（v33，AISLG-86~90）再加铁骑兵 iron_cavalry（军营 11 级后期重装主力）、辎重车 supply_wagon（军营 3 级，负重 5000 = 民夫 10 倍、行军速度 1.0 与民夫持平的纯后勤，大兵团跨城补粮首选，运输到达即时入账且不钳仓库上限）、床弩 ballista（军营 7 级，射程 95）、冲车 siege_ram（军营 8 级，攻城时削弱城墙减伤）；v64（AISLG-168）再加 8 种名城专属兵（羽林卫 yulin_guard、丹阳兵 danyang_soldier、白毦兵 baimao_soldier、虎卫军 huwei_guard、诸葛连弩兵 zhuge_crossbow、先登死士 xiandeng_warrior、虎豹骑 hubao_cavalry、西凉铁骑 xiliang_cavalry），只能在占领对应名城的分城征募。各有军营等级门槛、单兵成本、时长与小时耗粮（占位数值，见 RECRUIT）；军队耗粮已接入（v14，见 GET_STATE 的 armyFoodUsePerHour）。city.army 按兵种统计城内驻军，征兵完成时累加。',
  },
  {
    term: '征兵队列（recruitQueue）',
    desc: '军营处理征兵：RECRUIT 无征募中时立即开始（status=recruiting，时长 = 单兵时长 × 数量），有征募中且未满时入队（status=queued）；队列 = 1 征募中 + 最多 2 排队（占位）。资源与人口在发起时扣减，取消排队条目全额返还；征募中条目也可取消（v71，全额返还，排队的下一条立即开始）。队列独立于建造队列。',
  },
  {
    term: '守城加成（defenseBonus）',
    desc: '城墙为守城提供的防御加成（占位：前 10 级每级 +5、11~20 级每级 +2——20 级 70，v31 AISLG-85；百分数数值；v27 起另加城防科技每级 +1 个百分点），随 GET_STATE 下发；消费方是守城战斗结算。v30（AISLG-82）起另有**箭塔**：守城战里城墙位上不会被消灭的远程单位，每回合开始对射程内最近的敌方兵堆造成固定伤害（150 × 等级，不走判定链、不吃防御与城墙减伤；射程 45 + 5 × 等级，攻方距城墙位 ≤ 射程才被射），仅守城战（NPC 袭击主城）生效，守军全灭仍判守城失败；战报单独列出箭塔伤害（towerDamage / roundLog[].towerDamage）。数值校准见 docs/battle-calibration.md「箭塔」。',
  },
  {
    term: '计划（plan）',
    desc: 'Agent 经 AGENT_REPORT_PLAN 上报的两段自报文本：nextAction（下一步动作）与 overallPlan（整体计划）。账号只保留最新快照（后写覆盖，RESET_ACCOUNT 清空），经 GET_AGENT_INFO 的 plan 字段查询、PUSH_AGENT_PLAN 推送。它是托管监控的展示信息，未经验证、不参与游戏逻辑。',
  },
  { term: 'initiator（发起者）', desc: '记录在建造与事件里的 role，取自发起原始指令的连接，不是执行到期结算的 Worker。' },
  { term: 'accountId', desc: '账号的唯一标识（UUID）。玩家与其 Agent 共用同一账号：玩家用密码或第三方登录，Agent 只能用玩家的永久 Agent 令牌（v47 起 Agent 不能用账号密码）。' },
  {
    term: 'sessionToken（会话令牌）',
    desc: '登录成功后签发的会话凭证（当前为 43 字符随机串），服务端只存其哈希。有效期 30 天、每次令牌登录滑动续期；LOGOUT 可吊销。与 Agent 的永久令牌（v46，sk_ 前缀、不过期）分属两套：浏览器会话与 Agent 令牌互不顶替。',
  },
  {
    term: '城池（city）',
    desc: '玩家当前的城池，容纳资源、人口与建筑；玩家可为它改名（RENAME_CITY），城池带等级（level，v24 起 = 该城官府等级，官府升级城池等级跟着升）。允许多座城池：注册创建主城；占领 NPC 城池后该地块成为分城（GET_STATE 的 cities 列出全部城池，v12）。v24（AISLG-58）起分城可独立建造、征兵、出征：城池类协议（GET_STATE / BUILD / UPGRADE / RENAME_CITY / RECRUIT / EXCHANGE / MARCH / SCOUT）带可选 cityId 指定操作哪座城，缺省 = 主城；各城的资源、人口、仓储、建造与征兵队列、驻军与产耗粮单独结算、互不串账。占领 NPC 城需主城官府 ≥ 3（见 MARCH）；v143（AISLG-316）起取消分城数量上限（branch.limit = -1），普通随机 NPC 城不再能转分城，只有本季固定城可以占领。',
  },
  {
    term: '世界地图（world）',
    desc: `服务端启动时一次性生成的 ${WORLD_SIZE}×${WORLD_SIZE} 方格世界（规模为占位决策）：每格有地形（平原 / 草原 / 森林 / 丘陵 / 荒漠 / 沼泽 / 湖泊 / 金矿）与类别（野地 / NPC 城池 / 玩家城池）。主城在注册时分散落位：分配到与既有城池距离最远的空闲地块（首座在地图中心附近，城市随注册数摊开全图）；玩家用地块坐标交互（GET_WORLD_MAP / GET_TILE）。服务端检测到世界规模调整时会重建地图并重排城池（行军与领地作废，部队回城）。`,
  },
  {
    term: '野地（wilderness）',
    desc: `可掠夺、可占领的地块，带 1..10 级等级与地形。未占领时有原住守军（v24，AISLG-48 新曲线：Lv1–2 纯义兵 8×等级；Lv3 起义兵 6×等级 + 弓箭兵 (等级−2)；每块野地在基准上按坐标固定 ±20% 浮动，侦察可见具体数量；被打残后不会立刻回满，每小时恢复基准编成的 25%，随全局时间缩放）。打 Lv N 野地的推荐兵力 / 胜率 / 期望净收益见「兵种与战斗属性」一章的「野地进攻口径」。v16 起出征带任务：task=plunder 掠夺——胜利从奖励池装填：地形资源 750×等级 + 金币 250×等级（v21 掠夺含金，AISLG-31；金矿 gold_mine 保持空池——金矿定位占领生息），按幸存部队负重（金→粮→木→石→铁顺序）装满即止、立即入账，不改归属、幸存部队返程，野地进入 18 小时掠夺冷却（AISLG-332）（基准，受全局时间缩放）；task=occupy 占领——无一次性战利品，该城占领野地数低于官府等级（上限）时改归属、幸存部队驻守。占领加成 = 固定基线 + 等级 × 地形每级增量（v21 加成保底，AISLG-28：森林 / 草原 / 金矿 30+70×等级、平原 / 丘陵 / 荒漠 25+55×等级、沼泽 20+40×等级、湖泊 40+80×等级，Lv1 合计与 v19 同值），按地形作用到对应资源，计入城池产量；驻军另按 等级 × 兵力 × 1/小时 采集同一资源（金矿采金，不落背包物品）。占领以驻军存在为前提：召回驻军即放弃占领，驻军被 NPC 袭击全灭时占领失效。`,
  },
  {
    term: '战斗（battle）',
    desc: `多回合推进结构（v13 落地）：双方兵堆按兵种在一维战场迎面推进，战斗速度决定行动先后，射程决定能否攻击到目标——射程差是核心克制关系（纯近战冲不进守方远程射程时可能全场打不到，对照「兵种与战斗属性」的 speed / range 与「编队指南」）。野地遭遇战双方迎面推进；攻城战（NPC 城池 / NPC 袭击主城）守方据墙而守：位于城墙位的守方受击有减免（减免值即情报的 wallDefensePercent / 城池的 defenseBonus），出城接敌即失去减免。攻方歼灭守方获胜（胜方必有幸存，满足占领语义）；攻方全灭或回合耗尽未突破判攻方战败，幸存部队撤回出发城。伤害与判定的具体算法不对外公开；「伤害 → 减员」的定性口径：伤害按目标兵堆摊到单位，累计伤害 ÷ 单兵生命向下取整即减员数——经验参考量级（Lv1 编成对轰）约 450~470 点伤害换 1 名减员，随兵种生命与判定浮动；战报双方汇总（units / totalHp / damage）与逐回合统计可复盘。武将、科技、装备、攻城器械、城防设施不参与结算。`,
  },
  {
    term: '侦察（scout）',
    desc: `SCOUT 派斥候（×2 行军速度）前往目标地块：到达不战斗，产出情报快照（守军按兵种、城墙减伤、NPC 城池库存、占领者）记为 march_completed 事件（outcome=scouted）并自动返程。快照同时存为账号对该地块的最近情报——GET_TILE 对 NPC 城池的驻防 / 库存详情只对侦察过的地块开放（返回快照，不保证实时）；野地与玩家城池的驻军构成暂保持实时可见（玩家对抗阶段的情报规则另行设计）。当前侦察无对抗判定（不会被拦截，占位）。`,
  },
  {
    term: '调兵（transfer）',
    desc: `MARCH 的目标为本账号分城时即调兵：不战斗，编队行军到达后并入该分城的城内驻军（city.army，v24 起与该城征兵产出同位，可立即用于该城的出征），行军速度按编队最慢兵种折算。v24 起任意自有城之间都可调兵（出发城用 cityId 指定，缺省主城）。`,
  },
  {
    term: '行军（march）',
    desc: `MARCH 从主城派出部队（发起时立即扣减城内驻军），时长 = Chebyshev 距离 × 每格秒数（默认 15 秒，占位）÷ 编队最慢兵种的行军速度系数（斥候 ×2、轻骑兵 ×1.5、铁骑兵 ×1.2、辎重车与步兵等 ×1.0、床弩/冲车 ×0.6，占位），总时长再 ÷ 全局时间缩放（钳 1 秒）；到达由服务端自动结算（战斗 / 增援 / 调兵 / 侦察）。RECALL_GARRISON 不带 troops 时撤回占领野地的全部驻军（即放弃占领），带 troops（v83）时按兵种部分撤回（保留占领）；RECALL_MARCH 把行军途中（status=marching 且非返程）的部队原地折返（同速回程）。`,
  },
  {
    term: '战报（battle report）',
    desc: `每场战斗（出征野地 / 攻 NPC 城池 / NPC 袭击驻军 / NPC 袭击主城，v21 新增 city_raid 类别）生成一份战报，账号以攻方或守方身份持有、可查询（GET_BATTLE_REPORTS）并实时推送（PUSH_BATTLE_REPORT）：含双方编成与损失、汇总口径（v21：units 总单位数、totalHp 总血量、avgRange 平均射程；v23：maxRange 单兵射程最大值、rangedUnits 远程单位数——avgRange 是数量加权平均、会被大量近战稀释，判断远程威胁用 maxRange + rangedUnits，AISLG-49；读取时按编成汇总，历史战报同样下发）、总输出 damage、逐回合伤害与损失统计、终局原因与城墙减伤。v85（AISLG-212）起战损不再“损失即最终减员”：各侧带 wounded（伤兵）/ captured（被俘），胜方带 captives（抓到的俘虏）——阵亡 = losses − wounded − captured，伤兵 / 俘虏的处置见 RESTORE_TROOPS。`,
  },
  {
    term: '掠夺（plunder）',
    desc: `MARCH task='plunder'（缺省）的出征任务（v16）。胜利后从目标奖励池按幸存部队负重（Σ 数量 × 单兵 carry，民夫 500 / 斥候·刀盾兵 80 / 轻骑兵 100 / 其余 50–60，占位）装填战利品，金→粮→木→石→铁顺序装满即止（v21 含金，AISLG-31），立即入账出发城（不钳储量上限），幸存部队返程、不改归属。野地奖励池 = 地形资源 750×等级 + 金币 250×等级（v21；金矿为空池——金矿定位占领生息）；NPC 城 = 持久化库存（v21 起含金币；库存不再生、掠空后无收益）。同一目标地块成功掠夺后进入全服共享冷却（野地 18 小时 / NPC 城 24 小时，基准，受全局时间缩放；plundered_at；冷却内发起被拒 PLUNDER_COOLDOWN，在途到达仍战斗但资源为零）。玩家主城被 NPC 袭击攻破时按同口径结算（仓库保护 4000×等级、四资源固定均分各 1000×等级，金币不受仓库保护但单次最多抢走存量的 5%（v41，AISLG-125；v38 起玩家互掠为存量的 10%，见 MARCH 玩家对抗段）。`,
  },
  {
    term: 'NPC 城池（npc_city）',
    desc: `地图上可掠夺的普通 NPC 城（初始约 ${NPC_CITY_COUNT} 座，等级 1..3，占位）。可掠夺或占领（v24，AISLG-58）：task=plunder 掠夺——战斗 vs 其驻防（守方据墙待敌），胜利按幸存部队负重从持久化库存扣减（v21 起含金币，AISLG-31；库存不再生）；task=occupy 占领变分城——需主城官府 ≥ 3、分城数 < floor(主城官府 ÷ 2)、目标等级 ≤ 出发城官府等级，打赢后接收其建筑与剩余库存、幸存部队进城驻守。NPC 城池是有限存量（一期不做自动补充）；玩家城的占领设计随玩家对抗阶段另行接入。`,
  },
  {
    term: '名城（famous city）',
    desc: '旧名城体系（v24 AISLG-56；v154 AISLG-338 起逐步退出，特色效果与 25 级主题建筑已迁移至对应固定城：洛阳 / 长安 / 官渡 / 成都 / 建业 / 邺城 / 许昌 / 襄阳）。新世界与换季不再生成旧名城；当季未占领的旧名城不再开放占领，存量旧洛阳保留至任期结束，且与固定城洛阳的联盟 +5% 产量权益不叠加。想获取名城特色与 25 级主题建筑请占领 GET_STATE.fixedCities 中带 famousEffect / themeBuilding 的固定城。',
  },
  {
    term: 'NPC 袭击（npc raid）',
    desc: `NPC 会周期性主动攻击玩家的目标（基准每 120 分钟一次，v21 AISLG-28 调参；v19 曾为 30 分钟；实际 ÷ 全局时间缩放）。目标池（v21，AISLG-32 方案 A）：80% 随机挑一块已占领野地，20% 随机挑一座官府 ≥ 2 的玩家主城（官府 Lv1 的新号不在池内，构成开号缓冲）；不攻击分城或行军途中的部队。**袭击编成公式（v21 公开，AISLG-29）**：义兵 10×等级 + 弓箭兵 1×等级，参考战力 25×等级（v21 调参；v19 曾为 义兵 15×等级 + 弓箭兵 2×等级、40×等级）——野地袭击按地块等级推导；主城袭击按**守军战力**推导（v22 AISLG-40 方案 B）：level = clamp(ceil(守军参考战力 ÷ 25), max(1, floor(官府等级 ÷ 2)), 官府等级)——守军归零时袭击降到官府一半强度（不再零守军挨满编），官府升级（经济行为）不再自动放大挨打规模；下限防「清空守军骗低强度」。袭击走多回合战斗结算并生成守方视角战报（野地为 kind='npc_raid'、主城为 kind='city_raid'，主城为守城战：城墙 defenseBonus 减免生效）。野地袭击：驻军全灭则占领失效（wilderness_lost），守住则驻军按战斗折损。主城袭击：守方驻军全灭则 NPC 按被掠城仓库保护掠夺资源（可掠量 = max(0, 存量 − 1000×仓库等级/资源；金币不受仓库保护但单次最多抢走存量的 5%，v41 AISLG-125），按 NPC 幸存部队负重装填（金→粮→木→石→铁），城池归属不变；守住则仅按战斗折损。事件按 npc_raid 记录（target='wilderness' / 'city'，outcome=repelled / garrison_lost，主城被掠含 loot；主城袭击的 level 即上述推导结果）。**主城免战期（v22 AISLG-40 方案 A）**：主城被攻破后 2 × 袭击基准间隔内（随 timeScale 缩放）不再进入袭击目标池，让守城方至少完成一轮重建；每次被攻破重置计时。免战截止随 GET_STATE 的 city.truceUntil 下发，到期自动回池、无事件通知。**防御口径（按 v21 参数批量模拟校准）**：击退 Lv N 袭击并保持净收益为正，建议驻军战力 ≥ 4 × 25 × N（= 100×N），并混编约 1/5 弓箭兵对抗来袭远程——如 Lv1 袭击（25 战力）建议驻军 80 义兵 + 5 弓箭兵（模拟：守住率 100%、场均折损约 3 人，2 小时占领 + 采集收入净 +135 金/轮）；经验值非保证，重防御与高等级地块收益更好。`,
  },
  {
    term: '建筑类型（kind）',
    desc: '一期九种建筑，每种同城限一座（重复建造返回 BUILDING_EXISTS，成长走 UPGRADE）：farm 农田（产粮）、lumber_mill 伐木场（产木）、quarry 采石场（产石）、iron_mine 铁矿（产铁）、house 民房（人口上限）、government 官府（自动产金，100×等级/小时，v19；v16 起兼野地占领上限）、barracks 军营（征兵）、warehouse 仓库（防掠夺保护，v16 规则落地：4000×等级、四资源固定均分）、wall 城墙（守城加成）；v27 起第十种 academy 书院（科技研究所需，第 N 级科技要求书院 ≥ N 级）。生产建筑持续产出：产量 = 等级 × 每级速率，另受野地加成与农耕科技（v27，四资源每级 +5%）加成，不占用人口。',
  },
  {
    term: 'production（产量）',
    desc: '城池当前每小时产量，按资源归集（金/粮/木/石/铁）。四种生产资源各有 100/小时的基础产量（无对应建筑也产出）；金币由官府（100×等级/小时，v19）与占领金矿生产（无基础产量）。产量随建筑建成即时生效；资源按流逝时间累积，读取城池（GET_STATE）或扣减资源时会先结算到当前时刻，离线期间照常累积。',
  },
  {
    term: '人口（population）',
    desc: '城池人口 = { current 当前值, cap 上限, growthPerHour 每小时增长 }。上限 = 50 + 100 × 民房等级 × (民房等级 + 1)（v19：无民房即基线 50）；增速 = 10 × 民房等级 × (等级 + 1)/小时（v19：无民房为 0），增长到上限为止（与资源同样懒结算，离线照常）。征兵将消耗人口；一期无拆除，民房等级只增不减。',
  },
  {
    term: '仓储上限（storage）',
    desc: '储量上限（v8 确认规则；v22 AISLG-41 随全局缩放）：粮/木/石/铁各自 = （10000 + 对应资源**建筑产量**（各生产建筑等级 × 每级速率之和，**不含**无建筑的 100/h 基础产量，**不含**野地占领加成）× 100）× timeScale，金币 = 100 万 × timeScale——产出与上限同幅缩放，填满时长不受缩放影响：四资源恒为基准 100 小时；金币随官府等级与金矿占领加成变化（仅有官府产金时 = 10000 ÷ 官府等级 小时，官府 Lv4 时才是 2500 小时）：storage[k] ÷ production[k] 即为缓冲时长。过满资源可经集市（EXCHANGE）换成金币。达到上限后停止对应生产（余数冻结，消耗降到上限以下后恢复增长）；已有超限存量不直接扣减。仓库不改变储量上限：v21 起防掠夺保护消费方已接入（NPC 袭击主城攻破后，可掠量 = max(0, 存量 − 保护额)，保护总量 4000×等级、粮/木/石/铁固定均分各 1000×等级；金币不受仓库保护，但 NPC 单次最多抢走存量的 5%（v41 AISLG-125）、玩家互掠为存量的 10%）。',
  },
  {
    term: '集市（exchange）',
    desc: `EXCHANGE 协议（v22 新增，AISLG-42）：把四种基础资源（粮/木/石/铁）之一按固定汇率换成金币——汇率 4 单位资源 → 1 金（占位决策，金币不可逆向兑换）。即时入账、不钳储量上限、无冷却可反复用；产出 resource_exchanged 事件。**满级之后做什么（v22 口径）**：建筑 10 级、人口与储量到顶后，持续可做的事 = ① 征募与维持军队（吃金与人口）、② 出征掠夺 / 占领野地（军事收入）、③ 把过满的四资源经集市换成金币继续投入军事——城池等级（city.level）的提升体系仍待设计。`,
  },
  {
    term: '建造队列（queue）',
    desc: 'BUILD / UPGRADE 采用排队制：无在建时立即开工（status=building，dueAt 为预计完成时间）；有在建时进入排队（status=queued，dueAt 为 null），队首完成后由后台自动激活为 building。队列 = 1 条在建 + 最多 2 条排队（占位数值），再发起返回 QUEUE_FULL。排队条目与建造中的条目都可随时 CANCEL_BUILD 取消并全额返还成本（确认规则；v71 起建造中也可取消）。原游戏的元宝加速第一期未实现。',
  },
  { term: 'building / queued / completed / cancelled', desc: '建筑条目状态：在建 / 排队 / 已完成 / 已取消（取消仅限排队条目，条目保留为历史，不再出现在 queue 里）。' },
];

/** 通用帧示例（文档第 2 节「消息帧格式」） */
export const FRAME_EXAMPLES: {
  request: ClientFrame;
  responseOk: ResponseFrame;
  responseError: ResponseFrame;
  push: PushFrame;
} = {
  request: { op: 10, seq: 1 },
  responseOk: {
    op: 10,
    seq: 1,
    ok: true,
    data: {
      city: exampleCity(),
    },
  },
  responseError: {
    op: 21,
    seq: 2,
    ok: false,
    error: { code: 'BUILD_IN_PROGRESS', message: '已有在建建筑' },
  },
  push: {
    op: 2001,
    push: true,
    data: { online: true, at: '2026-09-25T08:00:10.123Z' },
  },
};
