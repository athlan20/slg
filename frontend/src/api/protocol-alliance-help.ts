// 联盟资源求助与捐助协议镜像（v168，AISLG-350），与 backend/common/src/protocol-alliance-help.ts 保持一致。

export const HELP_RESOURCES = ['food', 'wood', 'stone', 'iron'] as const;
export type HelpResource = (typeof HELP_RESOURCES)[number];

export const HELP_FEE_PERCENT = 5;
export const HELP_COOLDOWN_MS = 4 * 3600 * 1000;
export const HELP_TTL_MS = 12 * 3600 * 1000;
export const HELP_DONATE_MIN_GOVERNMENT = 6;
export const HELP_DONATE_MIN_JOIN_MS = 24 * 3600 * 1000;
export const HELP_FIRST_DONATE_REWARD_GOLD = 2000;

export type HelpStatus = 'open' | 'completed' | 'cancelled' | 'expired';

export type HelpCloseReason =
  | 'completed'
  | 'cancelled_by_user'
  | 'expired'
  | 'member_left'
  | 'member_kicked'
  | 'alliance_disbanded'
  | 'city_lost'
  | 'city_discarded';

export type HelpPushReason = 'requested' | 'donated' | 'completed' | 'cancelled' | 'expired';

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

export interface AllianceHelpStatsView {
  totalDonateCount: number;
  totalDonateAmount: number;
  todayDonateCount: number;
  todayDonateAmount: number;
}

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

export interface PushAllianceHelpData {
  reason: HelpPushReason;
  allianceId: string;
  requestId: string;
  status: HelpStatus;
}
