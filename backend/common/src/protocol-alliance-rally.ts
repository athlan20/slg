// 联盟集结（v167，AISLG-348）的常量与载荷类型。
// 二段行军集结：
// ① 第一段：盟友从各自出发城真实行军赶往集合点（发起人选定的发起城）；发起人从集合点本城出兵则立即到位。
// ② 第二段：管理者确认发起总攻时，所有已到位（arrived）队伍合并从集合点统一发车前往目标，
//    尚未到位（marching_to_rally）的队伍自动移出集结并按已走时长原地折返各自出发城。
// 待命超时（2 小时）按现实时间计算，不受 time_scale 影响。
// 前端镜像：frontend/src/api/protocol-alliance-rally.ts。

import type { InitiatorRole } from './protocol';
import type { ArmyCounts, TroopKind } from './protocol-army';

/** 每场集结最多参战队伍数 */
export const RALLY_MAX_MEMBERS = 5;
/** 每个联盟同时进行中（gathering + marching）的集结上限 */
export const RALLY_MAX_ACTIVE_PER_ALLIANCE = 2;
/** 待命最长时长（现实时间 2 小时，不随 time_scale 缩放） */
export const RALLY_GATHER_TTL_MS = 2 * 3600 * 1000;

export const RALLY_STATUSES = [
  'gathering',
  'marching',
  'resolved',
  'disbanded',
  'recalled',
  'expired',
] as const;
export type RallyStatus = (typeof RALLY_STATUSES)[number];

export const RALLY_MEMBER_STATUSES = ['marching_to_rally', 'arrived'] as const;
export type RallyMemberStatus = (typeof RALLY_MEMBER_STATUSES)[number];

export const RALLY_TASKS = ['plunder', 'occupy'] as const;
export type RallyTask = (typeof RALLY_TASKS)[number];

export const RALLY_TARGET_KINDS = ['player_branch', 'npc_city', 'faction_lair'] as const;
export type RallyTargetKind = (typeof RALLY_TARGET_KINDS)[number];

/** 单支参战队伍视图 */
export interface AllianceRallyMemberView {
  id: string;
  accountId: string;
  username: string;
  fromCityId: string;
  fromCityName: string;
  fromX: number;
  fromY: number;
  troops: ArmyCounts;
  units: number;
  population: number;
  ramCount: number;
  ramPop: number;
  /** 仅发起人参战且带将时有值 */
  heroId: string | null;
  heroName: string | null;
  /** 第一段集结状态：marching_to_rally=正在赶往集合点 / arrived=已到位待命 */
  status: RallyMemberStatus;
  /** 第一段出发时刻（ISO 8601；发起人本城即时到位可为空或等于 joinedAt） */
  gatherStartedAt: string | null;
  /** 第一段到达集合点时刻（ISO 8601） */
  gatherArriveAt: string | null;
  /** 第一段行军时长（出发城 → 集合点，秒） */
  gatherTravelSeconds: number;
  /** 第二段参考行军时长（集合点 → 目标，秒） */
  travelSeconds: number;
  initiator: InitiatorRole;
  joinedAt: string;
}

/** 攻方合并后的兵力与冲车预估（主数值基于「已到位」队伍，另附在途统计） */
export interface AllianceRallySummaryView {
  totalUnits: number;
  totalPopulation: number;
  totalTroops: ArmyCounts;
  ramCount: number;
  ramPopulation: number;
  /** 冲车数量占比（0..1，用于城防值伤害加成预览） */
  ramCountRatio: number;
  /** 冲车人口占比（0..1，用于城墙破墙预览） */
  ramPopRatio: number;
  /** 预计攻城城防伤害（基础 40 + 冲车加成上限 +15） */
  estimatedSiegeDamage: number;
  /** 预计冲车额外城防伤害（0..15） */
  estimatedRamBonus: number;
  /** 按满城防 100 估算需要波数 */
  estimatedWavesFullWall: number;
  /** 按当前目标城防估算需要波数（无城防值时为 null） */
  estimatedWavesCurrent: number | null;
  /** 从集合点出发到目标的统一行军秒数（无已到位队伍为 null） */
  marchFromRallySeconds: number | null;
  /** 已到位队伍数 */
  arrivedCount: number;
  /** 正在赶往集合点的队伍数 */
  marchingToRallyCount: number;
  /** 尚在赶往集合点的兵力总数 */
  inTransitUnits: number;
  /** 尚在赶往集合点的冲车总数 */
  inTransitRamCount: number;
  /** 兼容旧字段：同 marchFromRallySeconds */
  slowestTravelSeconds: number | null;
}

/** 一场集结的完整视图 */
export interface AllianceRallyView {
  id: string;
  allianceId: string;
  allianceName: string;
  creatorId: string;
  creatorUsername: string;
  /** 集合点（发起人选定的发起城） */
  rallyCityId: string | null;
  rallyCityName: string;
  rallyX: number;
  rallyY: number;
  x: number;
  y: number;
  targetKind: RallyTargetKind;
  targetCityId: string | null;
  targetAccountId: string | null;
  targetName: string;
  /** 目标当前城防值（仅分城目标有值，其余 null） */
  targetDurability: number | null;
  task: RallyTask;
  status: RallyStatus;
  maxMembers: number;
  members: AllianceRallyMemberView[];
  summary: AllianceRallySummaryView;
  createdAt: string;
  expiresAt: string;
  launchedAt: string | null;
  arriveAt: string | null;
  resolvedAt: string | null;
}

export interface GetAllianceRalliesResponseData {
  allianceId: string | null;
  myRole: 'leader' | 'vice' | 'member' | null;
  rallies: AllianceRallyView[];
  limits: {
    maxActivePerAlliance: number;
    maxMembersPerRally: number;
    gatherTtlMs: number;
  };
}

export interface AllianceRallyCreateRequestData {
  x: number;
  y: number;
  task: RallyTask;
  /** 可选：指定集合点城池（须属于发起人本账号，缺省主城） */
  fromCityId?: string;
  /** 可选：发起人创建时同步出兵的出发城（不传则只当指挥官不出兵） */
  cityId?: string;
  /** 可选：发起人创建时同步出兵的编队 */
  troops?: Partial<Record<TroopKind, number>>;
  /** 可选：发起人创建时随队武将 */
  heroId?: string | null;
}

export interface AllianceRallyJoinRequestData {
  rallyId: string;
  cityId?: string;
  troops: Partial<Record<TroopKind, number>>;
  /** 仅发起人参战时可带武将；普通成员传入会被拒绝 */
  heroId?: string | null;
}

export interface AllianceRallyIdRequestData {
  rallyId: string;
}

export interface AllianceRallyKickRequestData {
  rallyId: string;
  accountId: string;
}

export const ALLIANCE_RALLY_PUSH_REASONS = [
  'created',
  'joined',
  'member_arrived',
  'left',
  'kicked',
  'launched',
  'recalled',
  'disbanded',
  'expired',
  'resolved',
] as const;
export type AllianceRallyPushReason = (typeof ALLIANCE_RALLY_PUSH_REASONS)[number];

export interface PushAllianceRallyData {
  reason: AllianceRallyPushReason;
  allianceId: string;
  rallyId: string;
  status: RallyStatus;
}

/** PUSH_ATTACK_WARNING 中的联盟集结来袭标记（发车瞬间推送给守方与协防方） */
export interface AttackWarningRallyInfo {
  allianceId: string;
  allianceName: string;
  memberCount: number;
}
