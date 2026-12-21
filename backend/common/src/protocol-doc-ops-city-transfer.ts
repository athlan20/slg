// 固定城联盟转让（v162，AISLG-343）的协议文档条目。
// GET_CITY_TRANSFERS 与 PUSH_CITY_TRANSFER 对 Agent 可见；创建 / 撤回 / 答复仅限玩家连接，
// 列入 CITY_TRANSFER_AGENT_HIDDEN_OPS 与 CITY_TRANSFER_AGENT_HIDDEN_ERROR_CODES。

import { Op, type ErrorCode } from './protocol';
import type { OpDoc, PushOpDoc, RequestOpDoc } from './protocol-doc';

const PLAYER_ONLY = '**仅限玩家连接**：Agent 连接调用返回 AGENT_FORBIDDEN。';
const TRANSFER_ID = 'd1e2f3a4-b5c6-47d8-89e0-f1a2b3c4d5e6';
const CITY_ID = '1a2b3c4d-0000-4000-8000-000000000001';
const ALLIANCE_ID = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
const FROM_ID = '4f0c1a2e-8d3b-4c5e-9a7f-1b2c3d4e5f60';
const TO_ID = '9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d';

const SAMPLE_TRANSFER = {
  id: TRANSFER_ID,
  cityId: CITY_ID,
  cityName: '洛阳',
  fixedCityId: 11,
  x: 500,
  y: 500,
  allianceId: ALLIANCE_ID,
  fromAccountId: FROM_ID,
  fromUsername: 'example-from',
  toAccountId: TO_ID,
  toUsername: 'example-to',
  status: 'pending',
  createdAt: '2026-12-21T06:00:00.000Z',
  expiresAt: '2026-12-22T06:00:00.000Z',
  resolvedAt: null,
} as const;

export const REQUEST_GET_CITY_TRANSFERS: RequestOpDoc = {
  kind: 'request',
  name: 'GET_CITY_TRANSFERS',
  title: '查询固定城联盟转让列表（v162，AISLG-343）',
  preAuth: false,
  summary:
    '玩家与 Agent 通用。查询与当前账号相关的固定城联盟转让申请（待接收 incoming / 已发出 sent / 历史 history 最近 20 条）；查询前会惰性过期超时申请。' +
    '仅开放本季 51 座固定城（主城、普通分城、旧名城不可转让）；洛阳休战窗口外允许同盟内转让（不改变洛阳归属联盟与政令）。' +
    '时间口径：申请有效期 24 小时、单城冷却 48 小时随 time_scale 缩放；同盟满 24 小时按现实时间计算（与联盟协议一致）。',
  requestFields: [],
  dataFields: [
    { name: 'incoming', type: 'array', desc: '待我确认或拒绝的转让申请列表。' },
    { name: 'sent', type: 'array', desc: '我发起的待处理转让申请列表。' },
    { name: 'history', type: 'array', desc: '已完结 / 拒绝 / 撤回 / 过期的最近 20 条记录。' },
  ],
  errors: [],
  examples: [
    {
      request: { op: Op.GET_CITY_TRANSFERS, seq: 163, data: {} },
      responses: [{ op: Op.GET_CITY_TRANSFERS, seq: 163, ok: true, data: { incoming: [], sent: [SAMPLE_TRANSFER], history: [] } }],
    },
  ],
  agentNote: '仅用于查看固定城转让申请状态；发起、撤回、确认与拒绝仅限玩家本人操作。',
};

export const REQUEST_CITY_TRANSFER_CREATE: RequestOpDoc = {
  kind: 'request',
  name: 'CITY_TRANSFER_CREATE',
  title: '发起固定城联盟转让（v162，AISLG-343）',
  preAuth: false,
  summary: `${PLAYER_ONLY}选择名下一座固定城与同盟内一名成员发起转让申请（有效期 24 小时，随 time_scale 缩放）。同一座城同时最多一条待处理申请；发起与接收确认时双重校验全部前置条件。`,
  requestFields: [
    { name: 'cityId', type: 'string', desc: '必填。待转让的固定城 UUID。' },
    { name: 'toAccountId', type: 'string', desc: '必填。接收方账号 UUID（须与发起方同盟满 24 小时，主城官府 ≥ 3 级）。' },
  ],
  dataFields: [{ name: 'transfer', type: 'object', desc: '新建的转让申请对象。' }],
  errors: [
    'INVALID_PARAMS', 'AGENT_FORBIDDEN', 'TRANSFER_NOT_FIXED_CITY', 'TRANSFER_NOT_SAME_ALLIANCE',
    'TRANSFER_ALLY_TOO_SHORT', 'TRANSFER_COOLDOWN', 'TRANSFER_EXISTS', 'TRANSFER_TARGET_GOV_LOW',
    'TRANSFER_DURABILITY_LOW', 'TRANSFER_UNDER_ATTACK', 'TRANSFER_IN_TRUCE',
  ],
  examples: [
    {
      request: { op: Op.CITY_TRANSFER_CREATE, seq: 164, data: { cityId: CITY_ID, toAccountId: TO_ID } },
      responses: [{ op: Op.CITY_TRANSFER_CREATE, seq: 164, ok: true, data: { transfer: SAMPLE_TRANSFER } }],
    },
  ],
};

export const REQUEST_CITY_TRANSFER_CANCEL: RequestOpDoc = {
  kind: 'request',
  name: 'CITY_TRANSFER_CANCEL',
  title: '撤回固定城联盟转让（v162，AISLG-343）',
  preAuth: false,
  summary: `${PLAYER_ONLY}仅发起方可撤回待处理的转让申请；撤回不触发冷却。`,
  requestFields: [{ name: 'transferId', type: 'string', desc: '必填。转让申请 UUID。' }],
  dataFields: [
    { name: 'transferId', type: 'string', desc: '转让申请 UUID。' },
    { name: 'status', type: "'cancelled'", desc: '最新状态。' },
  ],
  errors: ['INVALID_PARAMS', 'AGENT_FORBIDDEN', 'TRANSFER_NOT_FOUND', 'TRANSFER_FORBIDDEN'],
  examples: [
    {
      request: { op: Op.CITY_TRANSFER_CANCEL, seq: 165, data: { transferId: TRANSFER_ID } },
      responses: [{ op: Op.CITY_TRANSFER_CANCEL, seq: 165, ok: true, data: { transferId: TRANSFER_ID, status: 'cancelled' } }],
    },
  ],
};

export const REQUEST_CITY_TRANSFER_RESPOND: RequestOpDoc = {
  kind: 'request',
  name: 'CITY_TRANSFER_RESPOND',
  title: '确认或拒绝固定城联盟转让（v162，AISLG-343）',
  preAuth: false,
  summary: `${PLAYER_ONLY}仅接收方可确认（accept=true）或拒绝（accept=false）。拒绝不触发冷却；确认时在事务内按锁序重新复核全部条件，通过后立即过户（资源与建筑保留、无 6 小时保护、写入 48 小时单城冷却、刷新 created_at 防变主城、驻军与野地驻军回原主主城、盟友协防遣返、原主在途增援/调兵/运输改道返程、洛阳刷新缓存、联盟频道发送系统通知）。`,
  requestFields: [
    { name: 'transferId', type: 'string', desc: '必填。转让申请 UUID。' },
    { name: 'accept', type: 'boolean', desc: '必填。true 确认接收，false 拒绝。' },
  ],
  dataFields: [
    { name: 'transferId', type: 'string', desc: '转让申请 UUID。' },
    { name: 'status', type: "'completed' | 'rejected'", desc: '最新状态。' },
    { name: 'cityId', type: 'string', desc: '确认成功时返回目标城池 UUID。' },
    { name: 'cooldownUntil', type: 'string', desc: '确认成功时返回单城冷却截止时刻（ISO 8601）。' },
  ],
  errors: [
    'INVALID_PARAMS', 'AGENT_FORBIDDEN', 'TRANSFER_NOT_FOUND', 'TRANSFER_EXPIRED', 'TRANSFER_FORBIDDEN',
    'TRANSFER_NOT_FIXED_CITY', 'TRANSFER_NOT_SAME_ALLIANCE', 'TRANSFER_ALLY_TOO_SHORT', 'TRANSFER_COOLDOWN',
    'TRANSFER_TARGET_GOV_LOW', 'TRANSFER_DURABILITY_LOW', 'TRANSFER_UNDER_ATTACK', 'TRANSFER_IN_TRUCE',
  ],
  examples: [
    {
      request: { op: Op.CITY_TRANSFER_RESPOND, seq: 166, data: { transferId: TRANSFER_ID, accept: true } },
      responses: [{ op: Op.CITY_TRANSFER_RESPOND, seq: 166, ok: true, data: { transferId: TRANSFER_ID, status: 'completed', cityId: CITY_ID, cooldownUntil: '2026-12-23T06:00:00.000Z' } }],
    },
  ],
};

export const PUSH_CITY_TRANSFER: PushOpDoc = {
  kind: 'push',
  name: 'PUSH_CITY_TRANSFER',
  title: '固定城联盟转让状态推送（v162，AISLG-343）',
  summary: '固定城转让申请发生新建 / 撤回 / 拒绝 / 完成 / 过期时推给发起方与接收方全部在线连接。收到后可重新调用 GET_CITY_TRANSFERS 刷新。',
  dataFields: [
    { name: 'reason', type: "'created' | 'cancelled' | 'rejected' | 'completed' | 'expired'", desc: '变更原因。' },
    { name: 'transferId', type: 'string', desc: '转让申请 UUID。' },
    { name: 'cityId', type: 'string', desc: '固定城 UUID。' },
    { name: 'status', type: "'pending' | 'completed' | 'rejected' | 'cancelled' | 'expired'", desc: '最新状态。' },
  ],
  examples: [{ op: Op.PUSH_CITY_TRANSFER, push: true, data: { reason: 'created', transferId: TRANSFER_ID, cityId: CITY_ID, status: 'pending' } }],
  agentNote: '只作提示；需要了解转让列表时调用 GET_CITY_TRANSFERS。',
};

export const CITY_TRANSFER_OP_DOCS = {
  [Op.GET_CITY_TRANSFERS]: REQUEST_GET_CITY_TRANSFERS,
  [Op.CITY_TRANSFER_CREATE]: REQUEST_CITY_TRANSFER_CREATE,
  [Op.CITY_TRANSFER_CANCEL]: REQUEST_CITY_TRANSFER_CANCEL,
  [Op.CITY_TRANSFER_RESPOND]: REQUEST_CITY_TRANSFER_RESPOND,
  [Op.PUSH_CITY_TRANSFER]: PUSH_CITY_TRANSFER,
} satisfies Partial<Record<number, OpDoc>>;

export const CITY_TRANSFER_AGENT_HIDDEN_OPS: ReadonlySet<number> = new Set<number>([
  Op.CITY_TRANSFER_CREATE,
  Op.CITY_TRANSFER_CANCEL,
  Op.CITY_TRANSFER_RESPOND,
]);

export const CITY_TRANSFER_AGENT_HIDDEN_ERROR_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'TRANSFER_NOT_FIXED_CITY',
  'TRANSFER_NOT_SAME_ALLIANCE',
  'TRANSFER_ALLY_TOO_SHORT',
  'TRANSFER_COOLDOWN',
  'TRANSFER_EXISTS',
  'TRANSFER_NOT_FOUND',
  'TRANSFER_EXPIRED',
  'TRANSFER_TARGET_GOV_LOW',
  'TRANSFER_DURABILITY_LOW',
  'TRANSFER_UNDER_ATTACK',
  'TRANSFER_IN_TRUCE',
  'TRANSFER_FORBIDDEN',
]);
