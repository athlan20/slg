// 联盟集结协议镜像（v167，AISLG-348）：二段行军版，与 backend/common/src/protocol-alliance-rally.ts 保持一致。

import type { ArmyCounts, InitiatorRole, TroopKind } from './protocol';

export const RALLY_MAX_MEMBERS = 5;
export const RALLY_MAX_ACTIVE_PER_ALLIANCE = 2;
export const RALLY_GATHER_TTL_MS = 2 * 3600 * 1000;

export type RallyStatus =
  | 'gathering'
  | 'marching'
  | 'resolved'
  | 'disbanded'
  | 'recalled'
  | 'expired';

export type RallyMemberStatus = 'marching_to_rally' | 'arrived';

export type RallyTask = 'plunder' | 'occupy';
export type RallyTargetKind = 'player_branch' | 'npc_city' | 'faction_lair';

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
  heroId: string | null;
  heroName: string | null;
  status: RallyMemberStatus;
  gatherStartedAt: string | null;
  gatherArriveAt: string | null;
  gatherTravelSeconds: number;
  travelSeconds: number;
  initiator: InitiatorRole;
  joinedAt: string;
}

export interface AllianceRallySummaryView {
  totalUnits: number;
  totalPopulation: number;
  totalTroops: ArmyCounts;
  ramCount: number;
  ramPopulation: number;
  ramCountRatio: number;
  ramPopRatio: number;
  estimatedSiegeDamage: number;
  estimatedRamBonus: number;
  estimatedWavesFullWall: number;
  estimatedWavesCurrent: number | null;
  marchFromRallySeconds: number | null;
  arrivedCount: number;
  marchingToRallyCount: number;
  inTransitUnits: number;
  inTransitRamCount: number;
  slowestTravelSeconds: number | null;
}

export interface AllianceRallyView {
  id: string;
  allianceId: string;
  allianceName: string;
  creatorId: string;
  creatorUsername: string;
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

export type AllianceRallyPushReason =
  | 'created'
  | 'joined'
  | 'member_arrived'
  | 'left'
  | 'kicked'
  | 'launched'
  | 'recalled'
  | 'disbanded'
  | 'expired'
  | 'resolved';

export interface PushAllianceRallyData {
  reason: AllianceRallyPushReason;
  allianceId: string;
  rallyId: string;
  status: RallyStatus;
}

export interface AttackWarningRallyInfo {
  allianceId: string;
  allianceName: string;
  memberCount: number;
}

export interface AllianceRallyCreatePayload {
  x: number;
  y: number;
  task: RallyTask;
  fromCityId?: string;
  cityId?: string;
  troops?: Partial<Record<TroopKind, number>>;
  heroId?: string | null;
}
