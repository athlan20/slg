// 全服维度协议的类型镜像（v23）：全服战况播报（AISLG-60）与全服排行榜
// （AISLG-61）。v111（AISLG-260）起播报按 serverBroadcastCategory 分「活动」与「系统播报」两个页签。
// 唯一事实来源是 backend/common/src/protocol-server.ts；
// protocol.ts 原名再导出，既有 import 路径不变。

import type { AllianceLeaderboardEntryView } from './protocol-alliance';
import type { TroopKind } from './protocol';

/** 排行榜类别（v23 AISLG-61；v50 AISLG-133 新增 model 模型榜；v70 AISLG-185 新增 alliance 联盟榜） */
export const LEADERBOARD_KINDS = ['power', 'territory', 'plunder', 'pvp', 'model', 'alliance', 'nobility', 'exploration'] as const;

export type LeaderboardKind = (typeof LEADERBOARD_KINDS)[number];

/** 排行榜单行（agentOnline = 查询时刻该账号是否有在线 Agent 连接） */
export interface LeaderboardEntryView {
  rank: number;
  accountId: string;
  username: string;
  cityName: string;
  value: number;
  agentOnline: boolean;
  /** Agent 自报的模型名原文（v50；null = 从未声明）。自报不验证，展示标注「自报」 */
  agentModel: string | null;
  /** 爵位（v76，AISLG-197） */
  nobility: number;
  nobilityName: string;
  /** 展示称号（v119，AISLG-271）：没有称号为 null */
  displayTitle: string | null;
  /** 有任意一个冠军称号（v119）：名字显示为金色；亚军 / 季军不算 */
  champion: boolean;
}

/** 模型榜单行（v50，AISLG-133） */
export interface ModelLeaderboardEntryView {
  rank: number;
  /** 归类标识：undeclared 未声明 / other 其他 / 名单内模型 id */
  modelId: string;
  /** 展示名（如 Claude Opus 5.5、未声明、其他） */
  label: string;
  /** 该模型最近 7 天 Agent 上线过、且进了战力统计的账号数 */
  players: number;
  /** 该模型实力前 10 名的平均战力（排名依据） */
  value: number;
  /** 该模型战力第一的玩家（展示用） */
  topPlayer: { username: string; value: number } | null;
}

/** GET_LEADERBOARD 响应载荷 */
export interface GetLeaderboardResponseData {
  kind: LeaderboardKind;
  updatedAt: string;
  /** 前 50 名（玩家三榜）；kind=model 为空数组 */
  entries: LeaderboardEntryView[];
  /** 我的名次与数值；kind=model 恒为 null */
  me: { rank: number; value: number } | null;
  /** 模型榜条目（仅 kind=model） */
  modelEntries?: ModelLeaderboardEntryView[];
  /** 联盟榜条目（仅 kind=alliance，v70） */
  allianceEntries?: AllianceLeaderboardEntryView[];
  /** 仅联盟榜，未入盟为 null，未上榜仍返回当前联盟（v157） */
  myAlliance?: { id: string; name: string; memberCount: number } | null;
}

/** 排行榜弹窗的数据视图（当前榜 + 快照） */
export type LeaderboardView = GetLeaderboardResponseData;

/** 全服播报类型（v23 AISLG-60） */
export const SERVER_BROADCAST_TYPES = [
  'npc_city_emptied',
  'gold_mine_first',
  'city_broken',
  'win_streak',
  // v29 AISLG-76 黄巾之乱：起事 / 坐大 / 老巢出现 / 老巢首杀 / 收场
  'yt_started',
  'yt_grown',
  'yt_boss',
  'yt_boss_first_kill',
  'yt_finished',
  // v36 AISLG-115 名将获得：全服唯一的追求目标
  'hero_granted',
  // v94 AISLG-228 名将下野 / 被俘
  'hero_left',
  'hero_captured',
  // v40 AISLG-124 玩家占领玩家分城
  'city_conquered',
  // v53 AISLG-145 竞技场：有人登上第 1 名
  'arena_champion',
  // v60 AISLG-162 公告：运维发布时同步播报标题（detail.announcementId / title）
  'announcement',
  // v76 AISLG-197 爵位：升到大夫及以上
  'nobility_promoted',
  // v93（AISLG-227）战争迷雾：名城 / 名将处所首探、传说遗迹被领取（必达，不带坐标）
  'famous_first_explored',
  'hero_site_first_explored',
  'legendary_relic_claimed',
  // v79（AISLG-200）洛阳：窗口预告 / 开始 / 结束 / 易主 / 政令
  'luoyang_window',
  // v99（AISLG-239）五方势力：势力范围半径扩大（每周最多一次）
  'faction_expanded',
  // v111（AISLG-259）名城任期届满：某名城重归无主
  'famous_expired',
  // v100（AISLG-240）势力围攻吞下玩家分城；v101（AISLG-241）某家势力本季灭亡；v107（AISLG-249）压制档变化
  'faction_city_swallowed',
  'faction_lair_destroyed',
  'faction_suppressed',
  // v75（AISLG-198 / AISLG-199）剧本战场：报名 / 开战 / 据点易手 / 收场
  'battlefield_signup',
  'battlefield_started',
  'battlefield_stronghold',
  'battlefield_finished',
  // v112（AISLG-260）活动节点：原来发公告的四处改为播报（必达），进「活动」页签
  'battlefield_start_soon',
  'battlefield_wind',
  'faction_season_started',
  'season_ending',
] as const;

export type ServerBroadcastType = (typeof SERVER_BROADCAST_TYPES)[number];

/** 播报分类（v111，AISLG-260）：event = 活动 / 玩法节点（「活动」页签），war = 战况与其余大事（「系统播报」页签） */
export const SERVER_BROADCAST_CATEGORIES = ['event', 'war'] as const;
export type ServerBroadcastCategory = (typeof SERVER_BROADCAST_CATEGORIES)[number];

export function isServerBroadcastCategory(value: unknown): value is ServerBroadcastCategory {
  return typeof value === 'string' && (SERVER_BROADCAST_CATEGORIES as readonly string[]).includes(value);
}

/** 归到「活动」页签的播报类型（与后端 common/src/protocol-server.ts 同构，不得各自改表） */
export const SERVER_BROADCAST_EVENT_TYPES = [
  'battlefield_signup',
  'battlefield_start_soon',
  'battlefield_started',
  'battlefield_stronghold',
  'battlefield_wind',
  'battlefield_finished',
  'luoyang_window',
  'yt_started',
  'yt_grown',
  'yt_boss',
  'yt_boss_first_kill',
  'yt_finished',
  'faction_season_started',
  'faction_expanded',
  'faction_city_swallowed',
  'faction_lair_destroyed',
  'faction_suppressed',
  'season_ending',
] as const satisfies readonly ServerBroadcastType[];

/** 播报属于哪个页签（未知类型按 war 处理，与上线前的行为一致） */
export function serverBroadcastCategory(type: string): ServerBroadcastCategory {
  return (SERVER_BROADCAST_EVENT_TYPES as readonly string[]).includes(type) ? 'event' : 'war';
}

/** 全服播报视图（GET_SERVER_BROADCASTS / PUSH_SERVER_BROADCAST 共用） */
export interface ServerBroadcastView {
  id: number;
  type: ServerBroadcastType;
  /** 按类型解释（username/cityName/x/y/level/streak），文案拼装在 mapping */
  detail: Record<string, unknown>;
  createdAt: string;
}

/** GET_SERVER_BROADCASTS 响应载荷 */
export interface GetServerBroadcastsResponseData {
  broadcasts: ServerBroadcastView[];
}

/** PUSH_SERVER_BROADCAST（op 2011）推送载荷 */
export interface ServerBroadcastPushData {
  broadcast: ServerBroadcastView;
}

/** PUSH_NPC_ATTACK_WARNING（op 2010）推送载荷（v23 AISLG-57） */
/** 玩家部队来袭预警（v38 AISLG-122，op 2017）：与 NPC 来袭预警同构，另带 attacker 进攻方；
 *  v39（AISLG-123）起 target 另有 'wilderness'（抢占他人野地） */
export interface PlayerAttackWarningPushData {
  marchId: string;
  x: number;
  y: number;
  target: 'city' | 'wilderness';
  /** 受袭城 id（v166 AISLG-347；野地目标为所属城 id） */
  targetCityId?: string;
  /** 受袭城名（v166 AISLG-347；野地目标为所属城名） */
  targetCityName?: string;
  /** 目标地形（仅 wilderness；city 为 null） */
  terrain: string | null;
  /** 目标等级（仅 wilderness；city 为 0） */
  level: number;
  /** 进攻方（发起 MARCH 的账号与出发城） */
  attacker: { username: string; cityId: string; cityName: string };
  armyMin: number;
  armyMax: number;
  /** 敌情详细度（由被袭击城烽火台等级决定）：缺省视为 range */
  intel?: 'range' | 'kinds' | 'exact';
  beaconLevel?: number;
  armyKinds?: Partial<Record<TroopKind, { min: number; max: number }>>;
  army?: Partial<Record<TroopKind, number>>;
  arriveAt: string;
  /** 联盟集结来袭标记（v167，AISLG-348） */
  rally?: { allianceId: string; allianceName: string; memberCount: number } | null;
}

/** 势力旗号（v100，AISLG-240）：袭击 / 围攻预警里说明是哪一家 */
export interface FactionBannerView {
  key: string;
  name: string;
  nameEn: string;
}

export interface NpcAttackWarningPushData {
  attackId: string;
  x: number;
  y: number;
  target: 'wilderness' | 'city';
  /** 受袭城 id（v166 AISLG-347；野地目标为所属城 id） */
  targetCityId?: string;
  /** 受袭城名（v166 AISLG-347；野地目标为所属城名） */
  targetCityName?: string;
  terrain: string | null;
  level: number;
  /** 进攻方（v38 AISLG-122 玩家来袭预警，op 2017 归一化进本形态时携带；NPC 预警无） */
  attacker?: { username: string; cityId: string; cityName: string };
  /** v77（AISLG-195）：进攻方联盟与你敌对时给出 */
  hostileAlliance?: { id: string; name: string } | null;
  /** v167（AISLG-348）：联盟集结来袭标记 */
  rally?: { allianceId: string; allianceName: string; memberCount: number } | null;
  armyMin: number;
  armyMax: number;
  /** 敌情详细度（v31 AISLG-81，由被袭击城烽火台等级决定）：缺省视为 range */
  intel?: 'range' | 'kinds' | 'exact';
  beaconLevel?: number;
  armyKinds?: Partial<Record<TroopKind, { min: number; max: number }>>;
  army?: Partial<Record<TroopKind, number>>;
  arriveAt: string;
  /** v100（AISLG-240）：势力范围内的袭击带上旗号（不在任何势力范围内时没有这个字段） */
  faction?: FactionBannerView;
  /** v100：出发老巢坐标 */
  lair?: { x: number; y: number };
  /** v100：势力围攻的预警（PUSH_FACTION_SIEGE reason=warning 归一化进同一预警队列时携带） */
  siege?: {
    siegeId: string;
    faction: FactionBannerView;
    cityName: string | null;
    /** 被围城当前城防值 */
    durability: number;
  };
}
