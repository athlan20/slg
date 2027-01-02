// 联盟集结（v167，AISLG-348）的协议文档条目。
// 全部查询、创建、加入、退出、踢人、解散、发起总攻、整体撤回及推送均对玩家与 Agent 通用，
// 权限按联盟职位（leader / vice）校验。AI Agent 可据此协同盟友参团或指挥集结总攻。

import { Op } from './protocol';
import type { OpDoc, PushOpDoc, RequestOpDoc } from './protocol-doc';
import { RALLY_MAX_ACTIVE_PER_ALLIANCE, RALLY_MAX_MEMBERS } from './protocol-alliance-rally';

const RALLY_ID = 'e1f2a3b4-c5d6-47e8-90f1-a2b3c4d5e6f7';
const ALLIANCE_ID = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
const CITY_ID = '1a2b3c4d-0000-4000-8000-000000000001';
const MEMBER_ID = '9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d';

const SAMPLE_SUMMARY = {
  totalUnits: 120,
  totalPopulation: 160,
  totalTroops: { swordsman: 60, archer: 50, siege_ram: 10 },
  ramCount: 10,
  ramPopulation: 50,
  ramCountRatio: 10 / 120,
  ramPopRatio: 50 / 160,
  estimatedSiegeDamage: 52,
  estimatedRamBonus: 12,
  estimatedWavesFullWall: 2,
  estimatedWavesCurrent: 2,
  marchFromRallySeconds: 180,
  arrivedCount: 2,
  marchingToRallyCount: 0,
  inTransitUnits: 0,
  inTransitRamCount: 0,
  slowestTravelSeconds: 180,
};

const SAMPLE_RALLY = {
  id: RALLY_ID,
  allianceId: ALLIANCE_ID,
  allianceName: '卧龙盟',
  creatorId: MEMBER_ID,
  creatorUsername: 'example-leader',
  rallyCityId: CITY_ID,
  rallyCityName: '建业',
  rallyX: 490,
  rallyY: 495,
  x: 500,
  y: 500,
  targetKind: 'player_branch',
  targetCityId: CITY_ID,
  targetAccountId: '4f0c1a2e-8d3b-4c5e-9a7f-1b2c3d4e5f60',
  targetName: 'enemy · 许昌',
  targetDurability: 100,
  task: 'occupy',
  status: 'gathering',
  maxMembers: RALLY_MAX_MEMBERS,
  members: [],
  summary: SAMPLE_SUMMARY,
  createdAt: '2026-12-23T06:00:00.000Z',
  expiresAt: '2026-12-23T08:00:00.000Z',
  launchedAt: null,
  arriveAt: null,
  resolvedAt: null,
};

export const REQUEST_GET_ALLIANCE_RALLIES: RequestOpDoc = {
  kind: 'request',
  name: 'GET_ALLIANCE_RALLIES',
  title: '查询本联盟进行中的集结（v167，AISLG-348）',
  preAuth: false,
  summary:
    `玩家与 Agent 通用。返回本联盟所有进行中（gathering 待命中 / marching 行军中）的集结列表，含参战成员与兵力、总兵力、冲车占比、预计城防伤害与波数、以及若立刻发车最慢一队的行军秒数。每联盟最多同时进行 ${RALLY_MAX_ACTIVE_PER_ALLIANCE} 个集结，每场最多 ${RALLY_MAX_MEMBERS} 支队伍，待命最长 2 小时（现实时间，超时自动解散退兵）。`,
  requestFields: [],
  dataFields: [
    { name: 'allianceId', type: 'string | null', desc: '所在联盟 UUID；未入盟为 null。' },
    { name: 'myRole', type: "'leader' | 'vice' | 'member' | null", desc: '我在联盟中的职位。' },
    { name: 'rallies', type: 'array', desc: '进行中的集结列表（AllianceRallyView[]）。' },
    { name: 'limits', type: 'object', desc: '{ maxActivePerAlliance, maxMembersPerRally, gatherTtlMs }。' },
  ],
  errors: [],
  examples: [
    {
      request: { op: Op.GET_ALLIANCE_RALLIES, seq: 167, data: {} },
      responses: [
        {
          op: Op.GET_ALLIANCE_RALLIES,
          seq: 167,
          ok: true,
          data: {
            allianceId: ALLIANCE_ID,
            myRole: 'member',
            rallies: [SAMPLE_RALLY],
            limits: { maxActivePerAlliance: RALLY_MAX_ACTIVE_PER_ALLIANCE, maxMembersPerRally: RALLY_MAX_MEMBERS, gatherTtlMs: 7_200_000 },
          },
        },
      ],
    },
  ],
  agentNote:
    'Agent 协同流程：① 监听 PUSH_ALLIANCE_RALLY 或定期调用 GET_ALLIANCE_RALLIES；② 看到 status=gathering 的集结时检查 targetKind / task / summary.ramCountRatio / expiresAt；③ 未满 5 支且己方未参战时，评估自身驻军与冲车需求后调用 ALLIANCE_RALLY_JOIN（原地锁兵、占 1 个校场位、按野外口径 1 倍耗粮，城内的 2 倍，普通成员不可带将）；④ 盟主/副盟主确认兵力与冲车足够后调用 ALLIANCE_RALLY_LAUNCH 统一对齐 arriveAt 发车；⑤ 发车瞬间才会向守方推送带 rally 标记的 PUSH_ATTACK_WARNING。',
};

export const REQUEST_ALLIANCE_RALLY_CREATE: RequestOpDoc = {
  kind: 'request',
  name: 'ALLIANCE_RALLY_CREATE',
  title: '发起联盟集结（v167，AISLG-348）',
  preAuth: false,
  summary:
    `仅联盟盟主（leader）与副盟主（vice）可调用（玩家与 Agent 通用）。支持通过 fromCityId 指定集合点城池（须属于发起人，缺省主城）。开放目标：他人玩家分城（含固定城 / 洛阳，支持 plunder / occupy）、NPC 城（含固定 NPC 城，支持 plunder / occupy）、势力老巢（仅 plunder）。拒绝他人主城、自己城池与野地。occupy 任务接城人默认为发起人；占领资格与 MARCH 同口径（AISLG-369：玩家分城不比较官府等级、也不要求主城官府 ≥ 3；无主 NPC 城仍要求主城官府 ≥ 3 且出发城官府 ≥ 目标城等级）。可选同时传入 cityId + troops（及可选 heroId）在创建时参战锁兵（从集合点本城出兵则立即 arrived，否则进入第一段 marching_to_rally）。`,
  requestFields: [
    { name: 'x', type: 'number', desc: '必填。目标地块整数 X 坐标。' },
    { name: 'y', type: 'number', desc: '必填。目标地块整数 Y 坐标。' },
    { name: 'task', type: "'plunder' | 'occupy'", desc: '必填。集结任务。' },
    { name: 'fromCityId', type: 'string', desc: '可选。指定集合点城池 UUID（须属于发起人本账号，缺省主城）。' },
    { name: 'cityId', type: 'string', desc: '可选。发起人同步出兵的己方出发城 UUID。' },
    { name: 'troops', type: 'object', desc: '可选。发起人同步出兵的兵种数量映射；不传则暂不出兵。' },
    { name: 'heroId', type: 'string | null', desc: '可选。仅传入 troops 时允许附带发起人主将。' },
  ],
  dataFields: [{ name: 'rally', type: 'object', desc: '新建的集结详情视图。' }],
  errors: [
    'INVALID_PARAMS', 'ALLIANCE_NOT_IN', 'RALLY_FORBIDDEN', 'RALLY_LIMIT', 'RALLY_TARGET_INVALID',
    'ALLY_NOT_ATTACKABLE', 'NEWBIE_PROTECTED', 'TARGET_IN_TRUCE', 'SELF_TRUCE_ACTIVE', 'LUOYANG_CLOSED',
    'PLUNDER_COOLDOWN', 'NPC_CITY_NOT_OCCUPIABLE', 'GOVERNMENT_TOO_LOW', 'BRANCH_LIMIT', 'TERRITORY_TOTAL_LIMIT',
    'TARGET_LEVEL_TOO_HIGH', 'NOBILITY_TOO_LOW', 'FAMOUS_BANNED', 'DISCARD_COOLDOWN',
    'CITY_AMBUSHED', 'DEPLOY_LIMIT', 'INSUFFICIENT_TROOPS',
  ],
  examples: [
    {
      request: { op: Op.ALLIANCE_RALLY_CREATE, seq: 168, data: { x: 500, y: 500, task: 'occupy' } },
      responses: [{ op: Op.ALLIANCE_RALLY_CREATE, seq: 168, ok: true, data: { rally: SAMPLE_RALLY } }],
    },
  ],
};

export const REQUEST_ALLIANCE_RALLY_JOIN: RequestOpDoc = {
  kind: 'request',
  name: 'ALLIANCE_RALLY_JOIN',
  title: '加入集结并原地锁兵（v167，AISLG-348）',
  preAuth: false,
  summary:
    `联盟成员在集结待命期（status=gathering）从任意己方城池出兵加入。每场最多 ${RALLY_MAX_MEMBERS} 支、每人限出 1 支。入队即扣出发城驻军、占 1 个校场名额并按野外口径 1 倍耗粮（城内的 2 倍，v180 AISLG-412）；若出发城即集合点本城则立即 arrived，否则真实行军赶往集合点（status=marching_to_rally，在途暂不可被截击）。仅集结发起人可带随队武将。`,
  requestFields: [
    { name: 'rallyId', type: 'string', desc: '必填。集结 UUID。' },
    { name: 'cityId', type: 'string', desc: '可选。出发城 UUID（缺省主城）。' },
    { name: 'troops', type: 'object', desc: '必填。出战兵种数量映射（至少 1 兵）。' },
    { name: 'heroId', type: 'string | null', desc: '可选。仅集结发起人可传。' },
  ],
  dataFields: [{ name: 'rally', type: 'object', desc: '更新后的集结详情视图。' }],
  errors: [
    'INVALID_PARAMS', 'ALLIANCE_NOT_IN', 'RALLY_NOT_FOUND', 'RALLY_INVALID_STATUS',
    'RALLY_ALREADY_JOINED', 'RALLY_FULL', 'RALLY_FORBIDDEN', 'CITY_AMBUSHED', 'DEPLOY_LIMIT', 'INSUFFICIENT_TROOPS',
  ],
  examples: [
    {
      request: { op: Op.ALLIANCE_RALLY_JOIN, seq: 169, data: { rallyId: RALLY_ID, troops: { swordsman: 30, siege_ram: 5 } } },
      responses: [{ op: Op.ALLIANCE_RALLY_JOIN, seq: 169, ok: true, data: { rally: SAMPLE_RALLY } }],
    },
  ],
};

export const REQUEST_ALLIANCE_RALLY_LEAVE: RequestOpDoc = {
  kind: 'request',
  name: 'ALLIANCE_RALLY_LEAVE',
  title: '退出待命集结（v167，AISLG-348）',
  preAuth: false,
  summary: '仅待命期（gathering）可用：退出集结。集合点本城已到位队伍直接退兵入城；第一段在途队伍按已走时长原地折返；非集合点已到位队伍从集合点生成完整返程行军回出发城（含武将）。',
  requestFields: [{ name: 'rallyId', type: 'string', desc: '必填。集结 UUID。' }],
  dataFields: [{ name: 'rallyId', type: 'string', desc: '集结 UUID。' }],
  errors: ['INVALID_PARAMS', 'ALLIANCE_NOT_IN', 'RALLY_NOT_FOUND', 'RALLY_INVALID_STATUS', 'RALLY_NOT_JOINED'],
  examples: [
    {
      request: { op: Op.ALLIANCE_RALLY_LEAVE, seq: 170, data: { rallyId: RALLY_ID } },
      responses: [{ op: Op.ALLIANCE_RALLY_LEAVE, seq: 170, ok: true, data: { rallyId: RALLY_ID } }],
    },
  ],
};

export const REQUEST_ALLIANCE_RALLY_KICK: RequestOpDoc = {
  kind: 'request',
  name: 'ALLIANCE_RALLY_KICK',
  title: '踢出待命集结成员（v167，AISLG-348）',
  preAuth: false,
  summary: '仅盟主 / 副盟主在待命期（gathering）可踢出某名参战成员，其锁定的兵力与武将立即退回出发城。',
  requestFields: [
    { name: 'rallyId', type: 'string', desc: '必填。集结 UUID。' },
    { name: 'accountId', type: 'string', desc: '必填。被踢成员账号 UUID。' },
  ],
  dataFields: [
    { name: 'rallyId', type: 'string', desc: '集结 UUID。' },
    { name: 'accountId', type: 'string', desc: '被踢成员账号 UUID。' },
  ],
  errors: ['INVALID_PARAMS', 'ALLIANCE_NOT_IN', 'RALLY_FORBIDDEN', 'RALLY_NOT_FOUND', 'RALLY_INVALID_STATUS', 'RALLY_NOT_JOINED'],
  examples: [
    {
      request: { op: Op.ALLIANCE_RALLY_KICK, seq: 171, data: { rallyId: RALLY_ID, accountId: MEMBER_ID } },
      responses: [{ op: Op.ALLIANCE_RALLY_KICK, seq: 171, ok: true, data: { rallyId: RALLY_ID, accountId: MEMBER_ID } }],
    },
  ],
};

export const REQUEST_ALLIANCE_RALLY_DISBAND: RequestOpDoc = {
  kind: 'request',
  name: 'ALLIANCE_RALLY_DISBAND',
  title: '解散待命集结（v167，AISLG-348）',
  preAuth: false,
  summary: '仅盟主 / 副盟主在待命期（gathering）可解散集结，所有参战成员的锁定兵力与武将立即退回各自出发城。',
  requestFields: [{ name: 'rallyId', type: 'string', desc: '必填。集结 UUID。' }],
  dataFields: [
    { name: 'rallyId', type: 'string', desc: '集结 UUID。' },
    { name: 'status', type: "'disbanded'", desc: '最新状态。' },
  ],
  errors: ['INVALID_PARAMS', 'ALLIANCE_NOT_IN', 'RALLY_FORBIDDEN', 'RALLY_NOT_FOUND', 'RALLY_INVALID_STATUS'],
  examples: [
    {
      request: { op: Op.ALLIANCE_RALLY_DISBAND, seq: 172, data: { rallyId: RALLY_ID } },
      responses: [{ op: Op.ALLIANCE_RALLY_DISBAND, seq: 172, ok: true, data: { rallyId: RALLY_ID, status: 'disbanded' } }],
    },
  ],
};

export const REQUEST_ALLIANCE_RALLY_LAUNCH: RequestOpDoc = {
  kind: 'request',
  name: 'ALLIANCE_RALLY_LAUNCH',
  title: '确认发起同步总攻（v167，AISLG-348）',
  preAuth: false,
  summary:
    '仅盟主 / 副盟主可确认发车。要求至少有 1 支已到位（status=arrived）的队伍（若全在赶往集合点途中则返回 RALLY_NO_ARRIVED_MEMBERS）。允许提前发车：尚在 marching_to_rally 的队伍会自动移出并按已走时长原地折返。已到位队伍合并从集合点出发前往目标，按合并编队最慢兵种速度与发起人行军科技统一计算 arriveAt；发车与到达结算时对 task=occupy 复核发起人分城上限 60（BRANCH_LIMIT）与合计上限 500（TERRITORY_TOTAL_LIMIT，AISLG-370）。发车瞬间向守方与协防方推送带 rally 标记的 PUSH_ATTACK_WARNING（进攻方城池为集合点）。',
  requestFields: [{ name: 'rallyId', type: 'string', desc: '必填。集结 UUID。' }],
  dataFields: [
    { name: 'rally', type: 'object', desc: '状态变为 marching 并带 launchedAt / arriveAt 的集结视图。' },
    { name: 'returnedCount', type: 'number', desc: '因提前发车而自动折返的未到位队伍数量。' },
  ],
  errors: [
    'INVALID_PARAMS', 'ALLIANCE_NOT_IN', 'RALLY_FORBIDDEN', 'RALLY_NOT_FOUND', 'RALLY_INVALID_STATUS',
    'RALLY_EMPTY', 'RALLY_NO_ARRIVED_MEMBERS', 'RALLY_TARGET_INVALID', 'ALLY_NOT_ATTACKABLE', 'NEWBIE_PROTECTED',
    'TARGET_IN_TRUCE', 'SELF_TRUCE_ACTIVE', 'LUOYANG_CLOSED', 'PLUNDER_COOLDOWN',
    'NPC_CITY_NOT_OCCUPIABLE', 'GOVERNMENT_TOO_LOW', 'BRANCH_LIMIT', 'TERRITORY_TOTAL_LIMIT',
    'TARGET_LEVEL_TOO_HIGH', 'NOBILITY_TOO_LOW', 'FAMOUS_BANNED', 'DISCARD_COOLDOWN',
  ],
  examples: [
    {
      request: { op: Op.ALLIANCE_RALLY_LAUNCH, seq: 173, data: { rallyId: RALLY_ID } },
      responses: [{ op: Op.ALLIANCE_RALLY_LAUNCH, seq: 173, ok: true, data: { rally: { ...SAMPLE_RALLY, status: 'marching', launchedAt: '2026-12-23T06:10:00.000Z', arriveAt: '2026-12-23T06:13:00.000Z' } } }],
    },
  ],
};

export const REQUEST_ALLIANCE_RALLY_RECALL: RequestOpDoc = {
  kind: 'request',
  name: 'ALLIANCE_RALLY_RECALL',
  title: '整体撤回总攻（v167，AISLG-348）',
  preAuth: false,
  summary: '仅盟主 / 副盟主在集结行军中（marching）可整体撤回，所有参战部队原地折返各自出发城（生成 return 行军）。',
  requestFields: [{ name: 'rallyId', type: 'string', desc: '必填。集结 UUID。' }],
  dataFields: [
    { name: 'rallyId', type: 'string', desc: '集结 UUID。' },
    { name: 'status', type: "'recalled'", desc: '最新状态。' },
  ],
  errors: ['INVALID_PARAMS', 'ALLIANCE_NOT_IN', 'RALLY_FORBIDDEN', 'RALLY_NOT_FOUND', 'RALLY_INVALID_STATUS'],
  examples: [
    {
      request: { op: Op.ALLIANCE_RALLY_RECALL, seq: 174, data: { rallyId: RALLY_ID } },
      responses: [{ op: Op.ALLIANCE_RALLY_RECALL, seq: 174, ok: true, data: { rallyId: RALLY_ID, status: 'recalled' } }],
    },
  ],
};

export const PUSH_ALLIANCE_RALLY: PushOpDoc = {
  kind: 'push',
  name: 'PUSH_ALLIANCE_RALLY',
  title: '联盟集结状态变化推送（v167，AISLG-348）',
  summary: '联盟集结发生创建 / 加入 / 成员抵达集合点 / 退出 / 踢出 / 发车 / 撤回 / 解散 / 超时过期 / 落地结算时，推给本联盟全体在线成员（含 Agent）。收到后重新调用 GET_ALLIANCE_RALLIES 刷新。',
  dataFields: [
    { name: 'reason', type: "'created' | 'joined' | 'member_arrived' | 'left' | 'kicked' | 'launched' | 'recalled' | 'disbanded' | 'expired' | 'resolved'", desc: '变更原因。' },
    { name: 'allianceId', type: 'string', desc: '联盟 UUID。' },
    { name: 'rallyId', type: 'string', desc: '集结 UUID。' },
    { name: 'status', type: "'gathering' | 'marching' | 'resolved' | 'disbanded' | 'recalled' | 'expired'", desc: '最新状态。' },
  ],
  examples: [{ op: Op.PUSH_ALLIANCE_RALLY, push: true, data: { reason: 'created', allianceId: ALLIANCE_ID, rallyId: RALLY_ID, status: 'gathering' } }],
  agentNote: '只作提示；收到 created / joined 等变化时调用 GET_ALLIANCE_RALLIES 查看详情与冲车占比，决定是否参团。',
};

export const ALLIANCE_RALLY_OP_DOCS = {
  [Op.GET_ALLIANCE_RALLIES]: REQUEST_GET_ALLIANCE_RALLIES,
  [Op.ALLIANCE_RALLY_CREATE]: REQUEST_ALLIANCE_RALLY_CREATE,
  [Op.ALLIANCE_RALLY_JOIN]: REQUEST_ALLIANCE_RALLY_JOIN,
  [Op.ALLIANCE_RALLY_LEAVE]: REQUEST_ALLIANCE_RALLY_LEAVE,
  [Op.ALLIANCE_RALLY_KICK]: REQUEST_ALLIANCE_RALLY_KICK,
  [Op.ALLIANCE_RALLY_DISBAND]: REQUEST_ALLIANCE_RALLY_DISBAND,
  [Op.ALLIANCE_RALLY_LAUNCH]: REQUEST_ALLIANCE_RALLY_LAUNCH,
  [Op.ALLIANCE_RALLY_RECALL]: REQUEST_ALLIANCE_RALLY_RECALL,
  [Op.PUSH_ALLIANCE_RALLY]: PUSH_ALLIANCE_RALLY,
} satisfies Partial<Record<number, OpDoc>>;
