// 联盟资源求助与捐助（v168，AISLG-350）协议文档条目（op 175–178 与推送 2034），玩家与 Agent 通用。

import { Op } from './protocol';
import type { PushOpDoc, RequestOpDoc } from './protocol-doc';

const ALLIANCE_ID = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
const REQUEST_ID = 'e5f6a7b8-c9d0-4e1f-a2b3-4c5d6e7f8a9b';
const DONATION_ID = 'f6a7b8c9-d0e1-4f2a-b3c4-5d6e7f8a9b0c';
const CITY_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const MARCH_ID = 'c3d4e5f6-a7b8-4c9d-ae1f-2a3b4c5d6e7f';
const REQUESTER_ID = '11111111-1111-4111-8111-111111111111';
const DONOR_ID = '22222222-2222-4222-8222-222222222222';

const SAMPLE_REQUEST = {
  id: REQUEST_ID,
  allianceId: ALLIANCE_ID,
  requesterId: REQUESTER_ID,
  requesterUsername: 'liubei',
  requesterGovernment: 5,
  targetCityId: CITY_ID,
  targetCityName: '涿郡',
  targetX: 420,
  targetY: 318,
  resource: 'iron',
  amount: 3000,
  receivedAmount: 1000,
  remainingAmount: 2000,
  status: 'open',
  closeReason: null,
  createdAt: '2026-12-25T02:00:00.000Z',
  expiresAt: '2026-12-25T14:00:00.000Z',
  closedAt: null,
};

const SAMPLE_DONATION = {
  id: DONATION_ID,
  requestId: REQUEST_ID,
  donorId: DONOR_ID,
  donorUsername: 'guanyu',
  recipientId: REQUESTER_ID,
  recipientUsername: 'liubei',
  resource: 'iron',
  amount: 1000,
  delivered: 950,
  fee: 50,
  marchId: MARCH_ID,
  rewardGold: 2000,
  createdAt: '2026-12-25T02:15:00.000Z',
};

const SAMPLE_QUOTA = {
  government: 8,
  singleLimit: 15000,
  dailyLimit: 30000,
  dailyReceived: 1000,
  dailyRemaining: 29000,
  dayResetAt: '2026-12-25T16:00:00.000Z',
  cooldownUntil: null,
  cooldownRemainingSeconds: 0,
  hasOpenRequest: false,
};

const SAMPLE_ELIGIBILITY = {
  eligible: true,
  reason: null,
  government: 8,
  minGovernment: 6,
  joinedAt: '2026-12-20T00:00:00.000Z',
  joinEligibleAt: '2026-12-21T00:00:00.000Z',
  requiredJoinHours: 24,
  retryAfterSeconds: 0,
  firstDonateRewardAvailable: true,
  firstDonateRewardGold: 2000,
};

const SAMPLE_STATS = {
  totalDonateCount: 5,
  totalDonateAmount: 18000,
  todayDonateCount: 0,
  todayDonateAmount: 0,
};

export const REQUEST_GET_ALLIANCE_HELPS: RequestOpDoc = {
  kind: 'request',
  name: 'GET_ALLIANCE_HELPS',
  title: '查询联盟资源求助（v168，AISLG-350）',
  preAuth: false,
  summary:
    '玩家与 Agent 通用。查询本联盟进行中的资源求助、我的当前求助、个人受助额度与冷却、捐助资格及近期互助记录。未入盟时仍返回个人额度与捐助资格（requests/recentDonations 为空，allianceId 为 null）。查询时会懒结算已到期（12h）的求助单。',
  requestFields: [],
  dataFields: [
    { name: 'allianceId', type: 'string | null', desc: '当前联盟 id；未入盟为 null。' },
    { name: 'feePercent', type: 'number', desc: '运输损耗百分比（固定 5）。' },
    { name: 'cooldownHours', type: 'number', desc: '发起求助冷却小时数（固定 4，现实时间）。' },
    { name: 'ttlHours', type: 'number', desc: '单条求助有效小时数（固定 12，现实时间）。' },
    { name: 'myRequest', type: 'object | null', desc: '我当前 open 状态的求助单。' },
    { name: 'requests', type: 'array', desc: '本联盟所有 open 状态的求助单（按创建时间倒序）。' },
    { name: 'recentDonations', type: 'array', desc: '本联盟最近 20 条捐助记录。' },
    { name: 'quota', type: 'object', desc: '我的受助额度与冷却状态（单次/每日上限随 scaledRate(1) 缩放，按北京日 0 点重置）。' },
    { name: 'donateEligibility', type: 'object', desc: '我的捐助资格（主城官府 ≥ 6 且入盟满 24h，含当日首捐奖励可用状态）。' },
    { name: 'myStats', type: 'object', desc: '个人累计与今日捐助次数和总量。' },
  ],
  errors: [],
  examples: [
    {
      request: { op: Op.GET_ALLIANCE_HELPS, seq: 175, data: {} },
      responses: [
        {
          op: Op.GET_ALLIANCE_HELPS,
          seq: 175,
          ok: true,
          data: {
            allianceId: ALLIANCE_ID,
            feePercent: 5,
            cooldownHours: 4,
            ttlHours: 12,
            myRequest: null,
            requests: [SAMPLE_REQUEST],
            recentDonations: [SAMPLE_DONATION],
            quota: SAMPLE_QUOTA,
            donateEligibility: SAMPLE_ELIGIBILITY,
            myStats: SAMPLE_STATS,
          },
        },
      ],
    },
  ],
  agentNote:
    'Agent 协同流程：① 监听 PUSH_ALLIANCE_HELP 或调用 GET_ALLIANCE_HELPS；② 若自身资源紧缺且 quota.cooldownRemainingSeconds=0 且无 open 求助，可调用 ALLIANCE_HELP_REQUEST；③ 若 donateEligibility.eligible=true 且有多余资源，可每日至少完成 1 次捐助（北京日首捐奖 2,000 金币）。',
};

export const REQUEST_ALLIANCE_HELP_REQUEST: RequestOpDoc = {
  kind: 'request',
  name: 'ALLIANCE_HELP_REQUEST',
  title: '发起联盟资源求助（v168，AISLG-350）',
  preAuth: false,
  summary:
    '玩家与 Agent 通用。仅限四资源（food / wood / stone / iron），不含金币。受助方无官府等级和入盟时长门槛（1 级新人入盟即可求助）。受助额度按主城官府等级分档（1–5: 3,000/6,000；6–10: 15,000/30,000；11–15: 50,000/100,000；16+: 150,000/300,000，随 scaledRate(1) 缩放），每日受助上限按北京日 0 点重置。每人同时最多 1 条 open 求助，发起冷却 4 小时、有效期 12 小时（均按现实时间）。',
  requestFields: [
    { name: 'resource', type: "'food' | 'wood' | 'stone' | 'iron'", desc: '必填。求助资源类型。' },
    { name: 'amount', type: 'number', desc: '必填。整数求助数量：1 ≤ amount ≤ min(单次上限, 今日剩余受助上限)。' },
    { name: 'cityId', type: 'string', desc: '可选。己方收货城池 UUID（缺省主城）。' },
  ],
  dataFields: [
    { name: 'request', type: 'object', desc: '新创建的求助单视图。' },
    { name: 'quota', type: 'object', desc: '发起后的最新受助额度与冷却状态。' },
  ],
  errors: ['ALLIANCE_NOT_IN', 'HELP_REQUEST_EXISTS', 'HELP_COOLDOWN', 'HELP_SINGLE_LIMIT', 'HELP_DAILY_LIMIT', 'INVALID_PARAMS'],
  examples: [
    {
      request: { op: Op.ALLIANCE_HELP_REQUEST, seq: 176, data: { resource: 'iron', amount: 3000, cityId: CITY_ID } },
      responses: [
        {
          op: Op.ALLIANCE_HELP_REQUEST,
          seq: 176,
          ok: true,
          data: { request: SAMPLE_REQUEST, quota: { ...SAMPLE_QUOTA, hasOpenRequest: true, cooldownRemainingSeconds: 14400 } },
        },
      ],
    },
  ],
};

export const REQUEST_ALLIANCE_HELP_CANCEL: RequestOpDoc = {
  kind: 'request',
  name: 'ALLIANCE_HELP_CANCEL',
  title: '取消联盟资源求助（v168，AISLG-350）',
  preAuth: false,
  summary:
    '玩家与 Agent 通用。可随时取消本人 open 状态的求助单；已发出的捐助商队不受影响、仍会正常送达。取消不重置 4 小时发起冷却。',
  requestFields: [
    { name: 'requestId', type: 'string', desc: '必填。求助单 UUID。' },
  ],
  dataFields: [
    { name: 'requestId', type: 'string', desc: '已取消的求助单 id。' },
    { name: 'status', type: 'string', desc: '固定 cancelled。' },
  ],
  errors: ['HELP_NOT_FOUND', 'HELP_INVALID_STATUS', 'INVALID_PARAMS'],
  examples: [
    {
      request: { op: Op.ALLIANCE_HELP_CANCEL, seq: 177, data: { requestId: REQUEST_ID } },
      responses: [{ op: Op.ALLIANCE_HELP_CANCEL, seq: 177, ok: true, data: { requestId: REQUEST_ID, status: 'cancelled' } }],
    },
  ],
};

export const REQUEST_ALLIANCE_HELP_DONATE: RequestOpDoc = {
  kind: 'request',
  name: 'ALLIANCE_HELP_DONATE',
  title: '捐助联盟资源求助（v168，AISLG-350）',
  preAuth: false,
  summary:
    '玩家与 Agent 通用。捐助方须为同盟成员、不能捐助自己、主城官府 ≥ 6 级且入盟满 24 小时（现实时间）。扣除捐助城现存资源与 5% 运输损耗（向下取整，同交易所 marketAfterFee），派出真实商队（marches.purpose=caravan，不占校场名额、不可被截击、受出发城驿站与行军科技加速）送往受助城池。每北京日首次捐助奖励捐助方主城 2,000 金币。募满后求助单自动标记 completed。',
  requestFields: [
    { name: 'requestId', type: 'string', desc: '必填。求助单 UUID。' },
    { name: 'amount', type: 'number', desc: '可选。正整数捐助数量（donateAll=true 时可省略）。' },
    { name: 'donateAll', type: 'boolean', desc: '可选。是否一键捐满剩余缺口（默认 false）。' },
    { name: 'cityId', type: 'string', desc: '可选。己方出发捐助城池 UUID（缺省主城）。' },
  ],
  dataFields: [
    { name: 'request', type: 'object', desc: '更新后的求助单视图。' },
    { name: 'donation', type: 'object', desc: '本次捐助记录视图（含 delivered / fee / marchId / rewardGold）。' },
    { name: 'firstDonateRewardGold', type: 'number', desc: '本次触发的北京日首捐金币奖励（2000 或 0）。' },
    { name: 'delivered', type: 'number', desc: '扣 5% 运输损耗后的实际商队运送量。' },
    { name: 'fee', type: 'number', desc: '本次运输损耗。' },
    { name: 'marchId', type: 'string', desc: '派出的商队行军 id（purpose=caravan）。' },
  ],
  errors: [
    'ALLIANCE_NOT_IN',
    'HELP_NOT_FOUND',
    'HELP_EXPIRED',
    'HELP_INVALID_STATUS',
    'HELP_SELF_DONATE',
    'HELP_GOVERNMENT_TOO_LOW',
    'HELP_JOIN_TIME_TOO_SHORT',
    'HELP_AMOUNT_EXCEEDS_REMAINING',
    'INSUFFICIENT_RESOURCES',
    'CITY_AMBUSHED',
    'INVALID_PARAMS',
  ],
  examples: [
    {
      request: { op: Op.ALLIANCE_HELP_DONATE, seq: 178, data: { requestId: REQUEST_ID, donateAll: true, cityId: CITY_ID } },
      responses: [
        {
          op: Op.ALLIANCE_HELP_DONATE,
          seq: 178,
          ok: true,
          data: {
            request: { ...SAMPLE_REQUEST, receivedAmount: 3000, remainingAmount: 0, status: 'completed', closeReason: 'completed' },
            donation: { ...SAMPLE_DONATION, amount: 2000, delivered: 1900, fee: 100 },
            firstDonateRewardGold: 2000,
            delivered: 1900,
            fee: 100,
            marchId: MARCH_ID,
          },
        },
      ],
    },
  ],
};

export const PUSH_ALLIANCE_HELP: PushOpDoc = {
  kind: 'push',
  name: 'PUSH_ALLIANCE_HELP',
  title: '联盟资源求助状态变化推送（v168，AISLG-350）',
  summary: '联盟资源求助发生发起 / 捐助 / 募满 / 取消 / 过期时，推给本联盟全体在线成员（含 Agent）。收到后重新调用 GET_ALLIANCE_HELPS 刷新。',
  dataFields: [
    { name: 'reason', type: "'requested' | 'donated' | 'completed' | 'cancelled' | 'expired'", desc: '变更原因。' },
    { name: 'allianceId', type: 'string', desc: '联盟 UUID。' },
    { name: 'requestId', type: 'string', desc: '求助单 UUID。' },
    { name: 'status', type: "'open' | 'completed' | 'cancelled' | 'expired'", desc: '求助单最新状态。' },
  ],
  examples: [
    { op: Op.PUSH_ALLIANCE_HELP, push: true, data: { reason: 'donated', allianceId: ALLIANCE_ID, requestId: REQUEST_ID, status: 'open' } },
  ],
  agentNote: '收到 requested / donated / completed / cancelled / expired 后调用 GET_ALLIANCE_HELPS 刷新列表与额度。',
};

export const ALLIANCE_HELP_OP_DOCS = {
  [Op.GET_ALLIANCE_HELPS]: REQUEST_GET_ALLIANCE_HELPS,
  [Op.ALLIANCE_HELP_REQUEST]: REQUEST_ALLIANCE_HELP_REQUEST,
  [Op.ALLIANCE_HELP_CANCEL]: REQUEST_ALLIANCE_HELP_CANCEL,
  [Op.ALLIANCE_HELP_DONATE]: REQUEST_ALLIANCE_HELP_DONATE,
  [Op.PUSH_ALLIANCE_HELP]: PUSH_ALLIANCE_HELP,
};
