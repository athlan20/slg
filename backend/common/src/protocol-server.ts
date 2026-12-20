// 全服维度协议的载荷类型（v23）：全服战况播报（AISLG-60）与全服排行榜
// （AISLG-61）。从 protocol.ts 拆出以控制单文件行数；protocol.ts 原名再导出，
// 既有 import 路径不变。

import type { AllianceLeaderboardEntryView } from './protocol-alliance';

/**
 * 全服播报类型（v23，AISLG-60）：NPC 城被掠空 / 首个占领金矿 / 主城被 NPC 攻破 /
 * 1 小时内连胜 5 场（此后每再累计 5 场再播）。detail 的字段见各类型文档。
 */
export const SERVER_BROADCAST_TYPES = [
  'npc_city_emptied',
  'gold_mine_first',
  'city_broken',
  'win_streak',
  // v29（AISLG-76）黄巾之乱：起事 / 坐大 / 老巢出现 / 首杀 / 收场（不受每分钟限频，保证必达）
  'yt_started',
  'yt_grown',
  'yt_boss',
  'yt_boss_first_kill',
  'yt_finished',
  // v36（AISLG-115）名将获得：全服唯一的追求目标，必达（不受每分钟限频）
  'hero_granted',
  // v40（AISLG-124）玩家占领玩家分城：大事必达（不受每分钟限频）
  'city_conquered',
  // v53（AISLG-145）竞技场：有人登上第 1 名，必达（不受每分钟限频）
  'arena_champion',
  // v55（AISLG-146）将星塔：Boss 层（每 10 层）首通，全服必达
  'star_tower_cleared',
  // v60（AISLG-162）公告：运维发布公告时同步播报一句标题，点开跳到公告；运维主动发布，必达（不受每分钟限频）
  'announcement',
  // v75（AISLG-198）剧本战场：报名 / 开战 / 据点易手 / 收场，必达（不受每分钟限频）
  'battlefield_signup',
  'battlefield_started',
  'battlefield_stronghold',
  'battlefield_finished',
  // v76（AISLG-197）爵位：升到大夫及以上，必达（不受每分钟限频）
  'nobility_promoted',
  // v77（AISLG-195）联盟外交：结成友盟 / 宣布敌对，必达（不受每分钟限频）
  'alliance_diplomacy',
  // v79（AISLG-200）洛阳：窗口预告 / 开始 / 结束，必达
  'luoyang_window',
  // v93（AISLG-227）战争迷雾：名城首探 / 名将处所首探、传说遗迹被领取；必达，播报不带坐标
  'famous_first_explored',
  'hero_site_first_explored',
  'legendary_relic_claimed',
  // v94（AISLG-228）名将离开主人（下野 / 被俘超时）与被俘：走普通限频（不带坐标）
  'hero_left',
  'hero_captured',
  // v99（AISLG-239）五方势力：势力范围半径扩大（每周最多一次，必达）
  'faction_expanded',
  // v100（AISLG-240）势力出兵：围攻吞下玩家分城（大事，必达；owner 城名 + 势力名）
  'faction_city_swallowed',
  // v101（AISLG-241）攻破老巢：某家势力本季灭亡（大事，必达；带最后一击的玩家名）
  'faction_lair_destroyed',
  // v107（AISLG-249）压制档变化：老巢被打到跨档（升档）/ 营恢复导致降档，必达（一季每家最多几次）
  'faction_suppressed',
  // v111（AISLG-259）名城任期届满：某名城重归无主（玩家占着的名城到期回 NPC 城；周度事件，走普通限频）
  'famous_expired',
  // v112（AISLG-260）活动节点：原来发公告的四处改为播报，进聊天窗口的「活动」页签，必达（不受每分钟限频）
  'battlefield_start_soon',
  'battlefield_wind',
  'faction_season_started',
  'season_ending',
] as const;

export type ServerBroadcastType = (typeof SERVER_BROADCAST_TYPES)[number];

export function isServerBroadcastType(value: unknown): value is ServerBroadcastType {
  return typeof value === 'string' && (SERVER_BROADCAST_TYPES as readonly string[]).includes(value);
}

/**
 * 播报分类（v111，AISLG-260）：`event` = 活动 / 玩法节点（聊天「活动」页签），`war` = 战况与其余大事（「系统播报」页签）。
 * 分类的唯一出处就是本文件，前端镜像 frontend/src/api/protocol-server.ts 与本文件同构，不得各自改表。
 */
export const SERVER_BROADCAST_CATEGORIES = ['event', 'war'] as const;
export type ServerBroadcastCategory = (typeof SERVER_BROADCAST_CATEGORIES)[number];

export function isServerBroadcastCategory(value: unknown): value is ServerBroadcastCategory {
  return typeof value === 'string' && (SERVER_BROADCAST_CATEGORIES as readonly string[]).includes(value);
}

/**
 * 归到「活动」页签的播报类型：剧本战场（报名 / 即将开战 / 开战 / 据点易手 / 收场 / 风向预告）、
 * 洛阳窗口、黄巾之乱节点、五方势力（启用 / 扩张 / 吞城 / 老巢被破 / 压制）、赛季临近结束。
 * 其余（城被掠空、连胜、占领分城、名将获得、爵位晋升、竞技场第一、将星塔、公告类、迷雾类等）仍是 war。
 */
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

/**
 * 排行榜类别（v23，AISLG-61）：power 综合战力（全部兵力战力之和，城内 + 驻野地 +
 * 行军中）/ territory 领地数量（占领的野地数）/ plunder 累计掠夺量（四资源合计，
 * 记在账号上——玩家与 Agent 打出的成绩算同一账号）。
 * v50（AISLG-133）新增 model 模型榜：按 Agent 自报模型归类聚合（未声明 / 其他也是组），
 * 只统计最近 7 天 Agent 上线过的账号，排名 = 该模型实力前 10 名的平均战力。
 * v70（AISLG-185）新增 alliance 联盟榜：按联盟势力排名（成员不足 5 人不上榜），条目见 allianceEntries。
 * v135（AISLG-302）新增 pvp 战功榜：本赛季累计战功（攻破有守军的玩家城 / 夺下玩家分城），同分先达到者在前，0 不上榜。
 */
export const LEADERBOARD_KINDS = ['power', 'territory', 'plunder', 'pvp', 'model', 'alliance', 'nobility', 'exploration'] as const;

export type LeaderboardKind = (typeof LEADERBOARD_KINDS)[number];

export function isLeaderboardKind(value: unknown): value is LeaderboardKind {
  return typeof value === 'string' && (LEADERBOARD_KINDS as readonly string[]).includes(value);
}

/** 排行榜单行（前 50 名的条目；agentOnline 是查询时刻该账号是否有在线 Agent 连接） */
export interface LeaderboardEntryView {
  rank: number;
  accountId: string;
  username: string;
  cityName: string;
  value: number;
  agentOnline: boolean;
  /** Agent 自报的模型名原文（v50；null = 从未声明）。自报不验证，展示时标注「自报」 */
  agentModel: string | null;
  /** 爵位序号与名称（v76，AISLG-197；所有个人榜条目都带，便于在各榜展示身份） */
  nobility: number;
  nobilityName: string;
  /** 展示称号（v119，AISLG-271）：该账号自动挑选的 1 个称号原文，没有称号为 null */
  displayTitle: string | null;
  /** 有任意一个冠军称号（v119）：排行榜里名字显示为金色；亚军 / 季军不算 */
  champion: boolean;
}

/** 模型榜单行（v50，AISLG-133；GET_LEADERBOARD kind=model 时下发） */
export interface ModelLeaderboardEntryView {
  rank: number;
  /** 归类标识：undeclared 未声明 / other 其他 / 名单内模型 id（见 agent-models.ts） */
  modelId: string;
  /** 展示名（如 Claude Opus 5.5、未声明、其他） */
  label: string;
  /** 该模型最近 7 天 Agent 上线过、且进了战力统计的账号数 */
  players: number;
  /** 该模型实力前 10 名的平均战力（不足 10 名取全部平均）；排名依据 */
  value: number;
  /** 该模型战力第一的玩家（展示用；组内没有上榜账号为 null） */
  topPlayer: { username: string; value: number } | null;
}

/** GET_LEADERBOARD（op 43）响应载荷 */
export interface GetLeaderboardResponseData {
  kind: LeaderboardKind;
  /** 快照计算时间（ISO 8601；Worker 每 10 分钟重算一次，页面展示用） */
  updatedAt: string;
  /** 前 50 名（玩家三榜）；kind=model / alliance 为空数组 */
  entries: LeaderboardEntryView[];
  /** 我的名次与数值；快照里没有本账号（新号未上榜）为 null；kind=model 恒为 null；kind=alliance 为我所在联盟的名次与势力（未上榜为 null） */
  me: { rank: number; value: number } | null;
  /** 模型榜条目（仅 kind=model 返回），按 rank 升序 */
  modelEntries?: ModelLeaderboardEntryView[];
  /** 联盟榜条目（仅 kind=alliance 返回，v70），前 50 名，按 rank 升序 */
  allianceEntries?: AllianceLeaderboardEntryView[];
  /** 仅联盟榜，未入盟为 null，未上榜仍返回当前联盟（v157） */
  myAlliance?: { id: string; name: string; memberCount: number } | null;
}

/** 全服播报视图（GET_SERVER_BROADCASTS / PUSH_SERVER_BROADCAST 共用） */
export interface ServerBroadcastView {
  id: number;
  type: ServerBroadcastType;
  /** 按类型解释：npc_city_emptied = { username, cityName, x, y, level }；
   *  gold_mine_first = { username, cityName, x, y }；city_broken = { username, cityName, x, y }；
   *  win_streak = { username, cityName, streak }；
   *  v29 黄巾之乱：yt_started = { totalCamps, endsAt }；yt_grown = { count, tier }（count 个营地升到 tier 档）；
   *  yt_boss = { x, y }；yt_boss_first_kill = { username, cityName }；
   *  yt_finished = { reason: boss_cleared|timeout, clearedCamps, totalCamps, scatteredCamps }；
   *  arena_champion = { username, previous }（v53，登上第 1 名，previous 为被取代的原第 1 名）；
   *  star_tower_cleared = { username, floor }（v55，将星塔 Boss 层首通）；
   *  announcement = { announcementId, title }（v60，公告标题，标题为中文）；
   *  v111 famous_expired = { name, x, y, username, cityName }（某名城任期届满、重归无主）；
   *  v112（AISLG-260）活动节点：battlefield_signup = { eventId, script?, signupStartAt, startAt, endAt }；
   *  battlefield_started = { eventId, script?, startAt, endAt }；battlefield_start_soon = { eventId, script, startAt }；
   *  battlefield_wind = { eventId, script, switchAt, nextWind: se|nw }；
   *  faction_season_started = { placed, skipped: [{ key, name, nameEn }] }；
   *  season_ending = { seasonId, seasonName, endAt, stage: T-3d|T-1d|T-1h|T-10m }
   *  （旧记录的 battlefield_signup / battlefield_started 没有 script，前端按缺省不显示剧本名） */
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface GetServerBroadcastsRequestData {
  /** 返回条数上限，1..50，默认 20 */
  limit?: number;
  /** v111（AISLG-260）：只要某一类（event 活动节点 / war 战况）；缺省两类都要 */
  category?: ServerBroadcastCategory;
}

export interface GetServerBroadcastsResponseData {
  broadcasts: ServerBroadcastView[];
}

/** PUSH_SERVER_BROADCAST（op 2011）推送载荷 */
export interface ServerBroadcastPushData {
  broadcast: ServerBroadcastView;
}
