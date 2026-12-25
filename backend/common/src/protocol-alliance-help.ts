// 联盟资源求助与捐助（v168，AISLG-350）的常量与载荷类型。
// 仅限四资源（food / wood / stone / iron），不含金币。
// 受助额度按主城官府等级分档并随 scaledRate(1) 全局时间缩放；每日按北京日 0 点重置。
// 发起冷却（4h）、单条有效期（12h）、捐助入盟时长门槛（24h）均按现实时间计算，不随 time_scale 缩放。
// 捐助复用交易所商队（marches.purpose = 'caravan'）运送，扣除 5% 运输损耗（向下取整，同 marketAfterFee）。
// 前端镜像：frontend/src/api/protocol-alliance-help.ts。

import { MARKET_FEE_PERCENT, MARKET_RESOURCES, type MarketResource } from './market';

export const HELP_RESOURCES = MARKET_RESOURCES;
export type HelpResource = MarketResource;

/** 最小求助 / 捐助数量 */
export const HELP_MIN_AMOUNT = 1;
/** 运输损耗比例（与交易所手续费同口径：5%） */
export const HELP_FEE_PERCENT = MARKET_FEE_PERCENT;
/** 发起求助冷却（现实时间 4 小时） */
export const HELP_COOLDOWN_MS = 4 * 3600 * 1000;
/** 单条求助有效期（现实时间 12 小时） */
export const HELP_TTL_MS = 12 * 3600 * 1000;
/** 捐助方主城官府等级门槛 */
export const HELP_DONATE_MIN_GOVERNMENT = 6;
/** 捐助方入盟时长门槛（现实时间 24 小时） */
export const HELP_DONATE_MIN_JOIN_MS = 24 * 3600 * 1000;
/** 每北京日首次捐助奖励金币（发往捐助方主城） */
export const HELP_FIRST_DONATE_REWARD_GOLD = 2000;
/** 近期捐助记录返回条数上限 */
export const HELP_RECENT_DONATIONS_LIMIT = 20;

/** 按受助者主城官府等级分档的基础额度（实际值需 × scaledRate(1)） */
export interface HelpTierBase {
  minGovernment: number;
  maxGovernment: number | null;
  singleLimit: number;
  dailyLimit: number;
}

export const HELP_TIER_LIMITS: readonly HelpTierBase[] = [
  { minGovernment: 1, maxGovernment: 5, singleLimit: 3_000, dailyLimit: 6_000 },
  { minGovernment: 6, maxGovernment: 10, singleLimit: 15_000, dailyLimit: 30_000 },
  { minGovernment: 11, maxGovernment: 15, singleLimit: 50_000, dailyLimit: 100_000 },
  { minGovernment: 16, maxGovernment: null, singleLimit: 150_000, dailyLimit: 300_000 },
];

export const HELP_STATUSES = ['open', 'completed', 'cancelled', 'expired'] as const;
export type HelpStatus = (typeof HELP_STATUSES)[number];

export const HELP_CLOSE_REASONS = [
  'completed',
  'cancelled_by_user',
  'expired',
  'member_left',
  'member_kicked',
  'alliance_disbanded',
  'city_lost',
  'city_discarded',
] as const;
export type HelpCloseReason = (typeof HELP_CLOSE_REASONS)[number];

export const HELP_PUSH_REASONS = [
  'requested',
  'donated',
  'completed',
  'cancelled',
  'expired',
] as const;
export type HelpPushReason = (typeof HELP_PUSH_REASONS)[number];

/** 单条求助视图 */
export interface AllianceHelpRequestView {
  id: string;
  allianceId: string;
  requesterId: string;
  requesterUsername: string;
  requesterGovernment: number;
  targetCityId: string;
  targetCityName: string;
  targetX: number;
  targetY: number;
  resource: HelpResource;
  amount: number;
  receivedAmount: number;
  remainingAmount: number;
  status: HelpStatus;
  closeReason: HelpCloseReason | null;
  createdAt: string;
  expiresAt: string;
  closedAt: string | null;
}

/** 单条捐助记录视图 */
export interface AllianceHelpDonationView {
  id: string;
  requestId: string;
  donorId: string;
  donorUsername: string;
  recipientId: string;
  recipientUsername: string;
  resource: HelpResource;
  amount: number;
  delivered: number;
  fee: number;
  marchId: string | null;
  rewardGold: number;
  createdAt: string;
}

/** 当前账号的求助额度与冷却状态 */
export interface AllianceHelpQuotaView {
  government: number;
  singleLimit: number;
  dailyLimit: number;
  dailyReceived: number;
  dailyRemaining: number;
  dayResetAt: string;
  cooldownUntil: string | null;
  cooldownRemainingSeconds: number;
  hasOpenRequest: boolean;
}

/** 当前账号的捐助资格状态 */
export interface AllianceHelpDonateEligibilityView {
  eligible: boolean;
  reason: 'government' | 'join_time' | null;
  government: number;
  minGovernment: number;
  joinedAt: string | null;
  joinEligibleAt: string | null;
  requiredJoinHours: number;
  retryAfterSeconds: number;
  firstDonateRewardAvailable: boolean;
  firstDonateRewardGold: number;
}

/** 当前账号的互助统计 */
export interface AllianceHelpStatsView {
  totalDonateCount: number;
  totalDonateAmount: number;
  todayDonateCount: number;
  todayDonateAmount: number;
}

/** GET_ALLIANCE_HELPS 响应数据 */
export interface GetAllianceHelpsResponseData {
  allianceId: string | null;
  feePercent: number;
  cooldownHours: number;
  ttlHours: number;
  myRequest: AllianceHelpRequestView | null;
  requests: AllianceHelpRequestView[];
  recentDonations: AllianceHelpDonationView[];
  quota: AllianceHelpQuotaView;
  donateEligibility: AllianceHelpDonateEligibilityView;
  myStats: AllianceHelpStatsView;
}

/** PUSH_ALLIANCE_HELP 推送载荷 */
export interface PushAllianceHelpData {
  reason: HelpPushReason;
  allianceId: string;
  requestId: string;
  status: HelpStatus;
}
