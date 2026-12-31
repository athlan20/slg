// 真实游戏会话：密码/令牌登录、令牌持久化与自动登录、断线自动重连、
// 按需查询与服务端推送同步。协议语义见 docs/agent-api.md（协议版本 11）。
// 网页端固定以玩家（player）身份登录；Agent 由玩家另行用协议接入，不经本界面。

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ApiClient, ConnectionError } from '../api/client';
import {
  Op,
  type AccountStatePushData,
  type ItemsStatePushData,
  type IngotStatePushData,
  type AgentInfoView,
  type AgentPlanPushData,
  type BattleReportCommentPushData,
  type BattleReportView,
  type GetOfflineReportResponseData,
  type PushAnnouncementData,
  type ServerBroadcastPushData,
  type ServerBroadcastView,
  type LeaderboardKind,
  type LeaderboardView,
  type BuildStatePushData,
  type BuildView,
  type BuildingKind,
  type CityStatePushData,
  type CityView,
  type EventView,
  type LoginResultData,
  type MarchStatePushData,
  type NpcAttackWarningPushData,
  type PlayerAttackWarningPushData,
  type PushFrame,
  type RecruitStatePushData,
  type RenameCityResponseData,
  type MovingTargetPushData,
  type TechStatePushData,
  type ArenaStatePushData,
  type HeroStatePushData,
  type TileStatePushData,
  type TroopKind,
  type SeasonPushData,
  type PushAllianceStateData,
  type PushAllianceMarkData,
  type PushCityTransferData,
  type PushAllianceRallyData,
  type PushAllianceHelpData,
  PLAYER_REPLACED_CLOSE_CODE,
} from '../api/protocol';
import { buildErrorText, formatClock, loginErrorText, renameErrorText, toSessionEvent } from '../api/mapping';
import { useAccountSecurity, type AccountSecurity } from './useAccountSecurity';
import { getCopy } from '../i18n/bundle';
import { githubErrorText, linuxdoErrorText } from '../api/errorText';
import { takeOauthReturn } from './oauthReturn';
import {
  clearStoredToken,
  readLastUsername,
  readStoredToken,
  saveLastUsername,
  saveStoredToken,
} from '../api/session-storage';
import type { Actor, SessionEvent } from '../types';
import { applyBuildPush, applyBuildResult, applyCancelResult, applyMarchPush, applyRecruitPush } from './cityUpdates';
import { createRecruitActions } from './recruitActions';
import { createDisbandActions } from './disbandActions';
import { createTroopPoolsActions } from './troopPoolsActions';
import { createDefenseActions } from './defenseActions';
import { createExchangeAction, type ExchangeResource } from './exchangeAction';
import { createTruceAction } from './truceAction';
import { useWorldSession, type WorldSession } from './worldSession';
import { useTechSession, type TechSession } from './techSession';
import { useArenaSession, type ArenaSession } from './arenaSession';
import { useStarTowerSession, type StarTowerSession } from './starTowerSession';
import { useHeroSession, type HeroSession } from './heroSession';
import { useQuestSession, type QuestSession } from './questSession';
import { useMovingTargets, type MovingTargetsSession } from './movingTargets';
import { useMapOverview, type MapOverviewSession } from './mapOverview';
import { useTroopPoolsAllCities, type TroopPoolsAllCitiesSession } from './troopPoolsAllCities';
import { useYellowTurban, type YellowTurbanSession } from './yellowTurban';
import { useFactionSession, type FactionSession } from './factionSession';
import { useBattlefieldSession, type BattlefieldSession } from './battlefield';
import { useNobilitySession, type NobilitySession } from './nobilitySession';
import { useMarketSession, type MarketSession } from './marketSession';
import { useLuoyangSession, type LuoyangSession } from './luoyangSession';
import { useSessionExtras } from './session-extras';
import { useChat, type ChatState } from './useChat';
import { useAnnouncements, type AnnouncementSlice } from './announcements';
import { emitBattleCommentPatched } from './battleReportModal';
import { useCityList, type CityList } from './useCityList';
import { useSeasonSession, type SeasonSession } from './seasonSession';
import { useAllianceSession, type AllianceSession } from './allianceSession';
import { useAllianceMarks, type AllianceMarksSession } from './allianceMarks';
import { useCityTransferSession, type CityTransferSession } from './cityTransferSession';
import { useAllianceRallySession, type AllianceRallySession } from './allianceRallySession';
import { useAllianceHelpSession, type AllianceHelpSession } from './allianceHelpSession';
import { useHallOfFame, type HallOfFameSession } from './hallOfFame';
import { useStratagemSession, type StratagemSession } from './stratagemSession';
import { useItemsSession, type ItemsSession } from './itemsSession';
import { useTopupSession, type TopupSession } from './topupSession';
import { useThemeSession, type ThemeSession } from './themeSession';
import { useRedeemSession, type RedeemSession } from './redeemSession';
import { takeTopupReturn } from './topupReturn';
import { useMoveCitySession, type MoveCitySession } from './moveCitySession';
import { clearExplorationReports, pushExplorationReport, type ExplorationReport } from './explorationReport';
import { track, trackOncePerAccount } from '../analytics';
import { hasEverConnectedAgent } from './newcomerGuide';
import { ReconnectBackoff } from './reconnectBackoff';

/** 推送触发按需查询的防抖间隔（毫秒） */
const SYNC_DEBOUNCE_MS = 300;
/** 在线时的定期状态刷新（毫秒）：资源随产量持续增长，服务端不推送产量变化 */
const AUTO_REFRESH_MS = 10_000;
/** 事件分页大小：首屏条数，也是「加载更早」每页条数 */
const EVENTS_PAGE_SIZE = 10;
/** 注册判定的新号窗口（AISLG-278）：账号创建时间距今 ≤ 10 分钟，才算「本次登录就是注册」 */
const SIGNUP_WINDOW_MS = 10 * 60 * 1000;
  /** 本地事件窗口上限（服务端 + 本地合计）：超出丢弃最早条目，更早历史仍可按需翻页重拉 */
  const MAX_EVENTS = 200;

/** 登录方式（AISLG-278 的 method 数据键）：只上报方法名，不带账号信息 */
type LoginMethod = 'google' | 'github' | 'linuxdo' | 'wechat' | 'password';

export type ConnectionStatus = 'idle' | 'connecting' | 'online' | 'reconnecting';

export interface AccountInfo {
  accountId: string;
  username: string;
}

export interface GameSession {
  /** 令牌自动登录进行中（此时不显示登录表单） */
  booting: boolean;
  account: AccountInfo | null;
  connection: ConnectionStatus;
  loginBusy: boolean;
  /** 自动重连连续失败达上限后为 true（AISLG-283）：界面提示「连接失败」并给「重试」按钮 */
  reconnectGaveUp: boolean;
  /** v125（AISLG-289）：本页的连接被同账号新的网页登录顶替（close 4005），已停止自动重连 */
  replacedElsewhere: boolean;
  /** 用户点「重试」：重新计数并立即重连 */
  retryReconnect: () => void;
  loginError: string | null;
  loginErrorCode?: string | null;
  loginWithMapp?: () => Promise<void>;
  buildError: string | null;
  /** 征兵 / 取消征兵失败的人读提示（v11，征兵面板内展示） */
  recruitError: string | null;
  defenseError: string | null;
  city: CityView | null;
  agent: AgentInfoView | null;
  events: SessionEvent[];
  /** 更早的事件是否已加载完（服务端没有更多历史） */
  eventsExhausted: boolean;
  /** 「加载更早」分页进行中 */
  eventsLoadingOlder: boolean;
  lastUsername: string;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  /** 按建筑类型发起建造（一期九种建筑） */
  startBuild: (kind: BuildingKind) => Promise<void>;
  /** 按建筑类型发起升级：缺省升到下一等级；toLevel（当前+2..10，v22）连续升到目标等级 */
  startUpgrade: (kind: BuildingKind, toLevel?: number) => Promise<void>;
  /** 取消建造条目（排队中 / 建造中，全额返还成本） */
  cancelBuild: (buildId: string) => Promise<void>;
  /** 发起征兵（v11）：军营等级解锁兵种，发起时扣减资源与人口 */
  startRecruit: (troop: TroopKind, count: number) => Promise<void>;
  /** 取消征兵条目（v11 排队可取消，v71 起征募中也可取消；全额返还资源与人口） */
  cancelRecruit: (recruitId: string) => Promise<void>;
  /** 遣散城内驻军（v84，AISLG-209）：返还征兵成本的 50%、不退人口；成功返回 null，失败返回人读错误 */
  disbandTroops: (troops: Partial<Record<TroopKind, number>>) => Promise<string | null>;
  /** 治疗 / 招降 / 劝回（v85，AISLG-212）：成功返回 null，失败返回人读错误；cityId 缺省 = 当前城（v88 全城一键处理按城传） */
  restoreTroops: (pool: import('../api/protocol').TroopPoolKind, troops: Partial<Record<TroopKind, number>>, cityId?: string) => Promise<string | null>;
  /** 放弃治疗 / 释放俘虏（v85）：免费不返还；成功返回 null，失败返回人读错误；cityId 缺省 = 当前城 */
  releaseTroops: (pool: import('../api/protocol').TroopPoolKind, troops: Partial<Record<TroopKind, number>>, cityId?: string) => Promise<string | null>;
  /** 全账号伤兵营（v88，AISLG-218）：全城池子 / 伤兵营可见时 30 秒刷新 / 立即重拉 */
  troopPoolsAll: TroopPoolsAllCitiesSession;
  /** 计谋（v86，AISLG-211）：定义 / 令 / 武将预览 / 施计 / 被施计警报 */
  stratagem: StratagemSession;
  /** 背包与商店（v90，AISLG-222）：弹窗、目录、礼金购买 */
  items: ItemsSession;
  /** 充值（v108，AISLG-251）：道具弹窗里的充值面板、结账页与到账提示 */
  topup: TopupSession;
  theme: ThemeSession;
  /** 兑换码（v109 AISLG-253；AISLG-255 并入充值面板）：区块输入、提交与结果 */
  redeem: RedeemSession;
  /** 城池迁移（v91，AISLG-220）：指定坐标迁的选点、预览与执行 */
  moveCity: MoveCitySession;
  /** 打造城防器械（v73）：count 件，成本 = 单件 × 件数；库存上限 = 城墙等级 × 60 */
  craftDefense: (kind: import('../api/protocol').DefenseKind, count: number) => Promise<void>;
  /** 取消打造（v73）：排队中 / 打造中都可取消，成本全额返还 */
  cancelDefenseCraft: (craftId: string) => Promise<void>;
  /** 召回 / 遣返协防部队（v74）：派出方召回、城主遣返；成功返回 null，失败返回人读错误 */
  dismissAssist: (assistId: string) => Promise<string | null>;
  /** 集市兑换（v22，AISLG-67 前端入口）：基础资源按 4:1 换金币；成功返回 null，失败返回人读错误 */
  exchangeGold: (resource: ExchangeResource, amount: number) => Promise<string | null>;
  /** 开启主动免战（v38 AISLG-122）：每周一次免费、12 小时；成功返回 null，失败返回人读错误 */
  startTruce: () => Promise<string | null>;
  /** 提前解除主动免战（v71，AISLG-190）：本周次数不返还；成功返回 null，失败返回人读错误 */
  cancelTruce: () => Promise<string | null>;
  /** 提前解除指定城池的道具免战（v158，AISLG-342）：道具与账号共享冷却不返还 */
  cancelCityTruce: (cityId: string) => Promise<string | null>;
  /** 城池改名；成功返回 null，失败返回人读错误（弹窗内展示） */
  renameCity: (name: string) => Promise<string | null>;
  /** 放弃分城（v57，AISLG-153）：成功后当前城回到主城 */
  discardCity: (cityId: string) => Promise<string | null>;
  /** 设为主城（v82，AISLG-205）：选中的分城与主城对调身份，换完 24 小时内不能再换；成功返回 null，失败返回人读错误 */
  setCapital: (cityId: string) => Promise<string | null>;
  /** 一键重置账号数据（v9，不可逆）；成功返回 null，失败返回人读错误（弹窗内展示） */
  resetAccount: () => Promise<string | null>;
  /** 离线日报（v23 AISLG-54）：非 null 时弹窗展示（上线自动弹出 / 手动打开） */
  offlineReport: GetOfflineReportResponseData | null;
  /** 拉取离线日报并弹窗（Agent 面板「离线日报」按钮） */
  openOfflineReport: () => Promise<void>;
  /** 关闭离线日报弹窗 */
  closeOfflineReport: () => void;
  /** 离线日报拉取失败的人读提示 */
  offlineReportError: string | null;
  /** 最近一次拉到的离线日报（Agent 页摘要用；不弹窗）与拉取动作 */
  offlineSummary: GetOfflineReportResponseData | null;
  loadOfflineSummary: () => Promise<void>;
  /** 全服播报（v23 AISLG-60）：最近 20 条（新→旧）；登录后拉取 + 推送置顶。
   *  v112（AISLG-260）拆两份：broadcasts 只含 war（系统播报页签 / 底栏），eventBroadcasts 只含 event（活动页签） */
  broadcasts: ServerBroadcastView[];
  /** 活动 / 玩法节点播报（v112）：最近 20 条（新→旧），给聊天「活动」页签 */
  eventBroadcasts: ServerBroadcastView[];
  /** 两类播报合并（新→旧）：底栏「全服播报」用（各留 20 条） */
  allBroadcasts: ServerBroadcastView[];
  /** 打开播报列表（当前条目点击时也会刷新一次） */
  fetchServerBroadcasts: () => Promise<void>;
  /** 排行榜（v23 AISLG-61）：当前榜快照；null = 尚未拉取 */
  leaderboard: LeaderboardView | null;
  /** 拉取指定榜单（打开弹窗 / 切换榜 / 手动刷新） */
  fetchLeaderboard: (kind: LeaderboardKind) => Promise<void>;
  leaderboardLoading: boolean;
  leaderboardError: string | null;
  closeLeaderboard: () => void;
  /** NPC 来袭预警（AISLG-66）：待确认列表逐条弹窗，确认一条关一条 */
  npcWarnings: NpcAttackWarningPushData[];
  dismissNpcWarning: (attackId: string) => void;
  /** 多城（v24 AISLG-58）：全部城池 / 分城名额 / 当前操作的城池，及切换动作 */
  cityList: CityList;
  switchCity: (cityId: string) => Promise<void>;
  /** 世界地图会话（v12）：窗口 / 地块详情 / 出征与召回 */
  world: WorldSession;
  /** 世界小地图（v58 AISLG-160）：全图城池点位 / 展开状态 */
  mapOverview: MapOverviewSession;
  /** 科技研究会话（v27 AISLG-77）：科技表 / 进行中研究 / 发起与取消 */
  techSession: TechSession;
  /** 竞技场会话（v53 AISLG-145）：名次 / 阵容 / 挑战 / 战报 */
  arenaSession: ArenaSession;
  /** 将星塔会话（v55 AISLG-146）：进度 / 挑战 / 阵容 / 战报 */
  starTowerSession: StarTowerSession;
  /** 武将会话（v36 AISLG-114）：武将 / 酒馆候选 / 招募 / 解雇 / 城守 / 出征带将选择 */
  heroSession: HeroSession;
  /** 任务与签到会话（v53 AISLG-200）：日常任务 / 签到状态、领奖与签到 */
  questSession: QuestSession;
  /** 聊天（v51 AISLG-138）：浮窗开合 / 世界与私聊消息 / 未读 / 屏蔽 / 发送 / 分享草稿 */
  chat: ChatState;
  /** 公告（v60 AISLG-162）：红点、列表 / 往期 / 正文、强提醒弹窗队列 */
  announcements: AnnouncementSlice;
  /** 联盟（v66 起，AISLG-186 F1）：我的联盟 / 列表 / 管理操作 / 面板开合与红点 */
  alliance: AllianceSession;
  allianceMarks: AllianceMarksSession;
  cityTransfers: CityTransferSession;
  allianceRallies: AllianceRallySession;
  allianceHelps: AllianceHelpSession;
  /** 赛季（v65 AISLG-134）：当前赛季 / 荣誉 / 预告弹窗 / 换季遮罩与新赛季提示 */
  season: SeasonSession;
  /** 名人堂（v65 AISLG-134）：赛季列表 / 榜种 / 分页累积 */
  hallOfFame: HallOfFameSession;
  /** 移动目标会话（v28 AISLG-78）：流寇 / 运粮商队列表 */
  moving: MovingTargetsSession;
  /** 黄巾之乱会话（v29 AISLG-76）：事件进度 / 营地 / 我的贡献 / 贡献榜 */
  yellowTurban: YellowTurbanSession;
  /** 五方势力会话（v99 AISLG-239）：五家的老巢 / 半径 / 持城数；开关关闭时 enabled=false、列表为空 */
  factions: FactionSession;
  /** 剧本战场会话（v75 AISLG-198）：官渡的报名 / 入场 / 队伍 / 军功 / 商店 */
  battlefield: BattlefieldSession;
  /** 声望与爵位（v76 AISLG-197）：爵位 / 今日俸禄状态与领取 */
  nobility: NobilitySession;
  /** 玩家交易所（v78 AISLG-196）：挂单 / 吃单 / 撤单 / 我的成交 */
  market: MarketSession;
  /** 洛阳争夺（v79 AISLG-200）：状态 / 窗口 / 政令 */
  luoyang: LuoyangSession;
  /** 加载更早的一页事件（滚动到底部触发；游标 = 已加载的最小服务端事件 id） */
  loadOlderEvents: () => Promise<void>;
  /** 按条件查询事件（v166 AISLG-347 情报页服务端排除 agent 用；失败或断线返回 null） */
  queryEvents: (opts: { limit?: number; beforeId?: number; sinceId?: number; excludeInitiator?: 'player' | 'agent' }) => Promise<EventView[] | null>;
  /** 账号安全（v43）：Agent 令牌签发 / 吊销、微信绑定状态刷新 */
  security: AccountSecurity;
  /** 微信扫码登录（v43）：建立未登录连接给二维码用；扫码确认后拿会话令牌走令牌登录 */
  connectForWechat: () => Promise<ApiClient>;
  loginWithWechatToken: (sessionToken: string) => Promise<void>;
  /** Google 一键登录（v44）：GOOGLE_LOGIN 换到会话令牌后走令牌登录 */
  loginWithGoogleToken: (sessionToken: string) => Promise<void>;
  /** OAuth 回跳的一次性码换会话令牌后走令牌登录 */
  loginWithOauthCode: (code: string, provider: 'github' | 'linuxdo') => Promise<void>;
}

function field<T>(data: Record<string, unknown> | undefined, key: string): T | undefined {
  return (data?.[key] as T | undefined) ?? undefined;
}

function nowClock(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

export function useGameSession(): GameSession {
  const [booting, setBooting] = useState(false);
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [connection, setConnection] = useState<ConnectionStatus>('idle');
  const [reconnectGaveUp, setReconnectGaveUp] = useState(false);
  const [replacedElsewhere, setReplacedElsewhere] = useState(false);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginErrorCode, setLoginErrorCode] = useState<string | null>(null);
  const [buildError, setBuildError] = useState<string | null>(null);
  const [recruitError, setRecruitError] = useState<string | null>(null);
  const [defenseError, setDefenseError] = useState<string | null>(null);
  const [city, setCity] = useState<CityView | null>(null);
  // 战报推送计数（v88，AISLG-218）：伤兵营可见时据此重拉全城池子（战报可能带来新的伤兵 / 俘虏）
  const [battleReportTick, setBattleReportTick] = useState(0);
  const cityList = useCityList(setCity);
  const { applyState: applyCityList, applyItems: applyCityItems, reset: resetCityList } = cityList;
  const [agent, setAgent] = useState<AgentInfoView | null>(null);
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [eventsExhausted, setEventsExhausted] = useState(false);
  const [eventsLoadingOlder, setEventsLoadingOlder] = useState(false);
  const [lastUsername, setLastUsername] = useState(readLastUsername);

  const clientRef = useRef<ApiClient | null>(null);
  const accountRef = useRef<AccountInfo | null>(null);
  const lastEventIdRef = useRef(0);
  const localIdRef = useRef(0);
  // 事件列表的 ref 镜像：翻页游标要在动作回调里读最新值，避免闭包拿到旧渲染快照
  const eventsRef = useRef<SessionEvent[]>([]);
  const loadingOlderRef = useRef(false);
  // 上一次「加载更早」用的游标：同一游标不重复请求（返回的还是同一页，会让自动补页卡死）；失败 / 重置时清空
  const olderCursorRef = useRef<number | null>(null);
  const logoutIntentRef = useRef(false);
  const reconnectTimerRef = useRef<number | null>(null);
  // 断线重连的退避状态（AISLG-283）与「一次重连尝试进行中」标记
  const backoffRef = useRef(new ReconnectBackoff());
  const reconnectingNowRef = useRef(false);
  const syncTimerRef = useRef<number | null>(null);
  // v128（AISLG-295）：GET_STATE 被限速时只挂一次延后重拉，避免战斗推送密集时城池面板停在旧状态
  const stateRetryTimerRef = useRef<number | null>(null);
  const aliveRef = useRef(true);
  // GitHub 授权回跳的绑定 / 失败结果（v45）：登录成功后作为本地事件补显（见 tokenLogin）
  const oauthNoticeRef = useRef<string | null>(null);
  /** 本次启动是否从充值付款页回跳（v108，AISLG-251）：登录成功后提示一次 */
  const topupReturnRef = useRef(false);
  /** 本次主动登录的方式（AISLG-278）：login_ok 之后用它判定 signup_ok；令牌自动恢复会话不设置 */
  const pendingSignupMethodRef = useRef<LoginMethod | null>(null);
  /** 上一次看到的 Agent 信息（AISLG-278）：agent_connected 判定「agentOnline 由 false 变 true」 */
  const prevAgentRef = useRef<AgentInfoView | null>(null);
  // 「最新回调」桥：让连接关闭回调与重连定时器引用每次渲染后的函数而不产生依赖环
  const attemptReconnectRef = useRef<() => void>(() => undefined);
  const reconnectTriggerRef = useRef<() => void>(() => undefined);

  const appendLocalEvent = useCallback((actor: Actor, text: string) => {
    localIdRef.current -= 1;
    const event: SessionEvent = { id: localIdRef.current, at: nowClock(), actor, text };
    setEvents((prev) => {
      const next = [...prev, event];
      return next.length > MAX_EVENTS ? next.slice(next.length - MAX_EVENTS) : next;
    });
  }, []);

  const clearTimers = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    if (stateRetryTimerRef.current !== null) {
      window.clearTimeout(stateRetryTimerRef.current);
      stateRetryTimerRef.current = null;
    }
  }, []);

  /** 本次主动登录成功（不含启动时的令牌自动恢复）：上报 login_ok，并记下方式供 signup_ok 判定 */
  const reportLoginOk = useCallback((method: LoginMethod) => {
    track('login_ok', { method });
    pendingSignupMethodRef.current = method;
  }, []);

  /**
   * 登录成功后的第一份 Agent 信息到了：账号创建至今 ≤ 10 分钟就补一条 signup_ok（本机按账号只记一次）。
   * accountCreatedAt 旧服务端没有时不上报；账号 id 只用于存储键，事件数据只有 method。
   */
  const reportSignupIfAny = useCallback((info: AgentInfoView) => {
    const method = pendingSignupMethodRef.current;
    if (method === null) {
      return;
    }
    pendingSignupMethodRef.current = null;
    const accountId = accountRef.current?.accountId ?? null;
    const createdAt = info.accountCreatedAt;
    if (!accountId || !createdAt) {
      return;
    }
    const createdMs = Date.parse(createdAt);
    if (!Number.isFinite(createdMs) || Date.now() - createdMs > SIGNUP_WINDOW_MS) {
      return;
    }
    trackOncePerAccount(accountId, 'signup', 'signup_ok', { method });
  }, []);

  /**
   * Agent 第一次上线（AISLG-278）：agentOnline 由 false 变 true，且此前没有任何 Agent 痕迹
   * （没上报过计划、也没有 Agent 事件）。本机按账号只记一次；账号 id 只进存储键，不上报。
   * 登录时 Agent 已经在线：没有计划、也没有 Agent 事件才算刚接上；本机按账号只记一次。
   */
  useEffect(() => {
    const prev = prevAgentRef.current;
    prevAgentRef.current = agent;
    const accountId = account?.accountId ?? null;
    if (!agent || !accountId || !agent.agentOnline) {
      return;
    }
    if (prev === null) {
      // 登录时 Agent 已在线：已有计划或事件的是老 Agent，不算首次接上（否则老号每台设备都会多记一次）
      if (agent.plan !== null && agent.plan !== undefined) {
        return;
      }
      if (agent.recentEvents.length > 0) {
        return;
      }
    } else {
      if (prev.agentOnline) {
        return;
      }
      const everConnected = hasEverConnectedAgent({
        accountCreatedAt: prev.accountCreatedAt,
        agentOnline: prev.agentOnline,
        plan: prev.plan,
        recentEvents: prev.recentEvents,
      });
      if (everConnected) {
        return;
      }
    }
    trackOncePerAccount(accountId, 'agent_connected', 'agent_connected');
  }, [agent, account]);

  /** 按需同步：当前城池、Agent 信息与事件（initial 全量重拉，incremental 走 sinceId 增量） */
  const syncAll = useCallback(async (mode: 'initial' | 'incremental') => {
    const client = clientRef.current;
    if (!client?.connected || !accountRef.current) {
      return;
    }
    const pullEvents = async (): Promise<void> => {
      const initial = mode === 'initial' || lastEventIdRef.current === 0;
      const data = initial ? { limit: EVENTS_PAGE_SIZE } : { sinceId: lastEventIdRef.current };
      const res = await client.request(Op.GET_EVENTS, data);
      if (!res.ok) {
        return;
      }
      const views = (field<EventView[]>(res.data, 'events') ?? []) as EventView[];
      if (initial) {
        // 不足一页说明服务端没有更早的历史
        setEventsExhausted(views.length < EVENTS_PAGE_SIZE);
      }
      if (views.length === 0) {
        return;
      }
      lastEventIdRef.current = Math.max(lastEventIdRef.current, ...views.map((v) => v.id));
      if (initial) {
        // 列表整体换成最新一页：之前的「加载更早」游标记录作废，否则可能误拦合法的补页
        olderCursorRef.current = null;
        // 服务端按 id 倒序返回；界面按时间正序存放，渲染时再倒转
        setEvents(views.slice().reverse().map(toSessionEvent));
      } else {
        setEvents((prev) => {
          const next = [...prev, ...views.map(toSessionEvent)];
          return next.length > MAX_EVENTS ? next.slice(next.length - MAX_EVENTS) : next;
        });
      }
    };
    await Promise.allSettled([
      (async () => {
        const res = await client.request(Op.GET_STATE);
        const view = field<CityView>(res.data, 'city');
        if (res.ok && view) {
          setCity(view);
          applyCityList(res.data);
        } else if (res.error?.code === 'RATE_LIMITED' && stateRetryTimerRef.current === null) {
          const wait = field<number>(res.data, 'retryAfterMs') ?? 2000;
          stateRetryTimerRef.current = window.setTimeout(() => {
            stateRetryTimerRef.current = null;
            void client.request(Op.GET_STATE).then((again) => {
              const fresh = field<CityView>(again.data, 'city');
              if (again.ok && fresh && aliveRef.current) {
                setCity(fresh);
                applyCityList(again.data);
              }
            });
          }, wait);
        }
      })(),
      (async () => {
        const res = await client.request(Op.GET_AGENT_INFO);
        if (res.ok && res.data) {
          const info = res.data as unknown as AgentInfoView;
          setAgent(info);
          reportSignupIfAny(info);
        }
      })(),
      pullEvents(),
    ]);
  }, [applyCityList, reportSignupIfAny]);

  const scheduleSync = useCallback(() => {
    if (syncTimerRef.current !== null) {
      return;
    }
    syncTimerRef.current = window.setTimeout(() => {
      syncTimerRef.current = null;
      void syncAll('incremental');
    }, SYNC_DEBOUNCE_MS);
  }, [syncAll]);

  // 世界地图会话切片（v12）：窗口 / 详情 / 出征 / 召回；推送到达时在 handlePush 里联动。
  // 只解构稳定回调作依赖项：world 对象身份会随其状态变化，直接依赖会令下方
  // applyLoginResult → tokenLogin → 启动 Effect 的链条反复重建（把连接 close 掉）。
  const world = useWorldSession({
    clientRef,
    connected: connection === 'online',
    setCity,
    appendLocalEvent,
    scheduleSync,
  });
  const { clear: worldClear, onMarchPush, onTilePush, onBattleReportPush, onBattleReportCommentPush } = world;
  // 世界小地图（v58 AISLG-160）：全图城池点位，展开时才拉取
  const mapOverview = useMapOverview({ clientRef, connected: connection === 'online' });
  // 全账号伤兵营（v88 AISLG-218）：全城池子，连接后拉一次 + 伤兵营可见时 30 秒刷新，
  // 战报推送（PUSH_BATTLE_REPORT）到达时也刷新一次
  const troopPoolsAll = useTroopPoolsAllCities({
    clientRef,
    connected: connection === 'online',
    battleReportTick,
  });

  // 科技研究会话切片（v27 AISLG-77）：科技表 / 研究 / 取消，推送到达时联动
  const techSession = useTechSession({
    clientRef,
    connected: connection === 'online',
    setCity,
    appendLocalEvent,
    scheduleSync,
  });
  const { clear: techClear, onTechPush } = techSession;

  // 竞技场会话切片（v53 AISLG-145）：名次 / 阵容 / 挑战 / 战报，推送到达时联动
  const arenaSession = useArenaSession({
    clientRef,
    connected: connection === 'online',
    appendLocalEvent,
    scheduleSync,
  });
  const { clear: arenaClear, onArenaPush, fetchArena } = arenaSession;

  // 将星塔会话切片（v55 AISLG-146）：阵容与竞技场共用，保存后通知竞技场重拉
  const starTowerSession = useStarTowerSession({
    clientRef,
    connected: connection === 'online',
    appendLocalEvent,
    scheduleSync,
    onLineupChanged: fetchArena,
  });
  const { clear: starTowerClear } = starTowerSession;

  // 武将会话切片（v36 AISLG-114）：武将 / 酒馆候选（按当前城）/ 招募解雇 / 城守，推送到达重拉
  const heroSession = useHeroSession({
    clientRef,
    connected: connection === 'online',
    cityId: city?.id ?? null,
    scheduleSync,
    setCity,
  });
  const { clear: heroClear, onHeroPush } = heroSession;

  // 计谋切片（v86 AISLG-211）：定义 / 计谋令 / 逐武将预览 / 施计动作 / 被施计警报
  const stratagem = useStratagemSession(clientRef, { scheduleSync });
  const { clear: stratagemClear, onPush: onStratagemPush } = stratagem;
  const items = useItemsSession(clientRef, { applyItems: applyCityItems, onTruceChanged: scheduleSync, onHarvestChanged: scheduleSync, onCityChanged: scheduleSync });
  const { clear: itemsClear } = items;
  const topup = useTopupSession(clientRef, {
    ingot: cityList.ingot,
    applyItems: applyCityItems,
    refreshItems: items.refresh,
    notify: (text) => appendLocalEvent('system', text),
  });
  const { clear: topupClear, onIngotPush } = topup;
  const theme = useThemeSession(clientRef, account?.accountId ?? null, connection === 'online');
  const refreshTheme = theme.refresh;
  // 兑换码（v109 AISLG-253，AISLG-255 并入充值面板）：码原样发给服务端，成功后自带全量背包与余额，直接写回 cityList
  const redeem = useRedeemSession(clientRef, { applyItems: applyCityItems });
  const { clear: redeemClear } = redeem;
  // 城池迁移切片（v91）：迁城后重拉城池列表与状态
  const moveCity = useMoveCitySession(clientRef, { onMoved: () => void syncAll('initial') });
  const { cancelPick: moveCityCancelPick } = moveCity;

  // 移动目标会话切片（v28 AISLG-78）：流寇 / 运粮商队列表，推送增量合并
  const moving = useMovingTargets({ clientRef, connected: connection === 'online' });
  const { clear: movingClear, onPush: onMovingPush } = moving;

  // 黄巾之乱会话切片（v29 AISLG-76）：事件进度 / 营地 / 贡献，推送到达重拉
  const yellowTurban = useYellowTurban({ clientRef, connected: connection === 'online' });
  const { clear: ytClear, onPush: onYtPush } = yellowTurban;

  // 五方势力会话切片（v99 AISLG-239）：连接就绪时拉一次，之后每分钟重拉（半径按真实天数变化）；
  // v101（AISLG-241）：老巢战况有 PUSH_FACTION_LAIR 推送，收到即重拉
  const factions = useFactionSession({ clientRef, connected: connection === 'online' });
  const { clear: factionClear, fetchState: fetchFactions } = factions;

  // 剧本战场会话切片（v75，AISLG-198）：官渡的报名 / 入场 / 队伍 / 军功 / 商店，推送到达重拉
  const battlefield = useBattlefieldSession({ clientRef, connected: connection === 'online' });
  const { clear: battlefieldClear, onPush: onBattlefieldPush } = battlefield;

  // 声望与爵位切片（v76，AISLG-197）：连接建立时拉取，领俸禄后重拉
  const nobility = useNobilitySession({ clientRef, connected: connection === 'online' });
  const { clear: nobilityClear } = nobility;

  // 玩家交易所切片（v78，AISLG-196）：挂单列表 / 我的挂单与成交，写操作后刷新城池；通商令生效变化时联动刷新额度（AISLG-349）
  const market = useMarketSession({
    clientRef,
    connected: connection === 'online',
    tradePermitUntil: cityList.tradePermitUntil,
    scheduleSync,
  });
  const { clear: marketClear } = market;

  // 洛阳争夺切片（v79，AISLG-200）
  const luoyang = useLuoyangSession({ clientRef, connected: connection === 'online' });
  const { clear: luoyangClear } = luoyang;

  // 任务与签到会话切片（v53 AISLG-200）：打开养成页拉取当日任务 / 签到状态，领奖与签到后回带城池资源
  const questSession = useQuestSession({ clientRef, connected: connection === 'online', setCity, applyItems: applyCityItems });
  const { clear: questClear } = questSession;

  // 会话扩展切片（v23）：离线日报 / 全服播报 / 排行榜——状态与动作拆在 session-extras
  const extras = useSessionExtras(clientRef);
  // 联盟切片（AISLG-186 F1）：连接建立时拉取我的联盟，PUSH_ALLIANCE_STATE 到达时重拉；登出时清空。
  // 放在聊天之前：联盟频道要知道我当前的联盟 id
  const alliance = useAllianceSession(clientRef, connection === 'online');
  const { clear: allianceClear, onPush: onAlliancePush } = alliance;
  // 联盟地图标记（AISLG-184 / F2）：随所在联盟加载；PUSH_ALLIANCE_MARK 增量合并；离盟 / 登出清空
  const allianceMarks = useAllianceMarks(clientRef, connection === 'online', alliance.state?.alliance?.id ?? null, alliance.state?.myRole ?? null);
  const { clear: allianceMarksClear, onPush: onAllianceMarkPush } = allianceMarks;
  const cityTransfers = useCityTransferSession(clientRef, connection === 'online', Boolean(alliance.state?.alliance));
  const { clear: cityTransfersClear, onPush: onCityTransferPush } = cityTransfers;
  const allianceRallies = useAllianceRallySession(clientRef, connection === 'online', Boolean(alliance.state?.alliance));
  const { clear: allianceRalliesClear, onPush: onAllianceRallyPush } = allianceRallies;
  const allianceHelps = useAllianceHelpSession(clientRef, connection === 'online', Boolean(alliance.state?.alliance), account?.accountId ?? null);
  const { clear: allianceHelpsClear, onPush: onAllianceHelpPush } = allianceHelps;
  const { checkOfflineReportRef, fetchServerBroadcasts, eventBroadcasts, onBroadcastPush, onNpcWarningPush, onFactionSiegePush, resetNpcWarnings } = extras;
  const chat = useChat({
    clientRef,
    online: connection === 'online',
    accountId: account?.accountId ?? null,
    allianceId: alliance.state?.alliance?.id ?? null,
    // v112：活动页签的列表与未读位置（本机 localStorage，见 state/chatEventRead.ts）
    eventBroadcasts,
    refreshBroadcasts: fetchServerBroadcasts,
  });
  const announcements = useAnnouncements(clientRef);
  const { refresh: refreshAnnouncements, onPush: onAnnouncementPush, reset: resetAnnouncements } = announcements;
  // 赛季切片（v65 AISLG-134）：换季预告 / 维护遮罩 / 新赛季重连收尾；名人堂切片：打开页签时按需拉取
  const season = useSeasonSession(clientRef, connection === 'online');
  const { applyLogin: applySeasonLogin, onPush: onSeasonPush, onMaintenance: onSeasonMaintenance, refresh: refreshSeason, clear: seasonClear } = season;
  const hallOfFame = useHallOfFame(clientRef);
  const { clear: hallClear } = hallOfFame;

  /** 推送先做乐观更新，再防抖走一轮按需查询对齐权威状态 */
  const handlePush = useCallback(
    (frame: PushFrame) => {
      if (frame.op === Op.PUSH_BUILD_STATE) {
        const data = frame.data as unknown as BuildStatePushData;
        setCity((prev) => (prev && data.build.cityId === prev.id ? applyBuildPush(prev, data.reason, data.build) : prev));
      } else if (frame.op === Op.PUSH_RECRUIT_STATE) {
        // v11：征兵状态变化（开始 / 排队 / 完成入城 / 取消）乐观合并，随后防抖对齐
        const data = frame.data as unknown as RecruitStatePushData;
        setCity((prev) => (prev && data.recruit.cityId === prev.id ? applyRecruitPush(prev, data.reason, data.recruit) : prev));
      } else if (frame.op === Op.PUSH_MARCH_STATE) {
        // v12：行军状态变化（其他连接发起的出征 / 到达结算 / 返程回城）乐观合并 + 地图刷新；
        // 侦察行军到达时另拉一轮侦察记录（v23 AISLG-62）
        const data = frame.data as unknown as MarchStatePushData;
        if (data.march) {
          setCity((prev) => (prev && data.march.fromCityId === prev.id ? applyMarchPush(prev, data.reason, data.march) : prev));
        }
        onMarchPush(data.reason === 'march_arrived' && data.march?.purpose === 'scout');
      } else if (frame.op === Op.PUSH_TILE_STATE) {
        // v12：地块归属 / 驻军变化 → 更新地图窗口并刷新选中详情
        const data = frame.data as unknown as TileStatePushData;
        onTilePush(data.tile);
      } else if (frame.op === Op.PUSH_EXPLORATION_REPORT) {
        // v92（AISLG-224）：探索简报 → 地图页简报卡片
        pushExplorationReport((frame.data as unknown as { report: ExplorationReport }).report);
      } else if (frame.op === Op.PUSH_BATTLE_REPORT) {
        // v13：战斗战报生成 → 置顶战报列表（列表未加载时不预取，按需拉取覆盖）
        const data = frame.data as unknown as { report: BattleReportView };
        onBattleReportPush(data.report);
        // v88（AISLG-218）：战报可能带来新的伤兵 / 俘虏——伤兵营可见时重拉全城池子
        setBattleReportTick((tick) => tick + 1);
      } else if (frame.op === Op.PUSH_BATTLE_REPORT_COMMENT) {
        // v23（AISLG-53）：Agent 点评写入 → 更新战报列表/缓存，弹窗开着则就地补显
        const data = frame.data as unknown as BattleReportCommentPushData;
        onBattleReportCommentPush(data.reportId, data.comment);
        emitBattleCommentPatched(data.reportId, data.comment);
        return;
      } else if (frame.op === Op.PUSH_TECH_STATE) {
        // v27（AISLG-77）：研究发起 / 完成 / 取消 → 重拉科技表并对齐城池（产量 / 储量随等级变化）
        onTechPush(frame.data as unknown as TechStatePushData);
        return;
      } else if (frame.op === Op.PUSH_ARENA_STATE) {
        // v53（AISLG-145）：被挑战 / 每日奖励到账 / 首次进档——刷新竞技场并对齐城池
        onArenaPush(frame.data as unknown as ArenaStatePushData);
        return;
      } else if (frame.op === Op.PUSH_HERO_STATE) {
        // v36（AISLG-114）：招募 / 解雇 / 城守变更 / 欠饷 / 重伤 / 经验升级 / 获得名将——重拉武将并对齐城池；
        // 对应的服务端事件随下方增量查询补齐，不重复记本地事件
        onHeroPush(frame.data as unknown as HeroStatePushData);
      } else if (frame.op === Op.PUSH_MOVING_TARGET_STATE) {
        // v28（AISLG-78）：移动目标刷出 / 被截获 / 消失（全服广播，与账号状态无关，不触发按需查询）
        onMovingPush(frame.data as unknown as MovingTargetPushData);
        return;
      } else if (frame.op === Op.PUSH_STARVATION_STATE) {
        // v34（AISLG-107）：断粮预警 / 哗变——不记本地事件（服务端事件 starvation_warning / mutiny 随下方增量查询补齐，
        // 避免重复）；增量查询同时对齐驻军减员与 starveAt / mutinyNextAt，顶栏红色提示随之出现
      } else if (frame.op === Op.PUSH_BATTLEFIELD_STATE) {
        // v75（AISLG-198）：剧本战场报名 / 开战 / 据点易手 / 收场（全服广播，与账号状态无关）
        onBattlefieldPush(frame.data as unknown as import('../api/protocol').BattlefieldPushData);
        return;
      } else if (frame.op === Op.PUSH_YELLOW_TURBAN_STATE) {
        // v29（AISLG-76）：黄巾之乱起事 / 进度 / 老巢出现 / 收场（全服广播，与账号状态无关）
        onYtPush();
        return;
      } else if (frame.op === Op.PUSH_SEASON) {
        // v65（AISLG-134）：赛季预告 / 换季遮罩 / 新赛季开始（断线重连由连接关闭流程接管）
        onSeasonPush(frame.data as unknown as SeasonPushData);
        return;
      } else if (frame.op === Op.PUSH_ALLIANCE_STATE) {
        // 联盟状态变化（AISLG-186）：面板与红点的数据整体重拉
        onAlliancePush(frame.data as unknown as PushAllianceStateData);
        return;
      } else if (frame.op === Op.PUSH_ALLIANCE_MARK) {
        // 联盟地图标记变化（AISLG-184）：增量并入标记列表，不触发按需查询
        onAllianceMarkPush(frame.data as unknown as PushAllianceMarkData);
        return;
      } else if (frame.op === Op.PUSH_CITY_TRANSFER) {
        // 固定城联盟转让状态变更（v162，AISLG-343）
        onCityTransferPush(frame.data as unknown as PushCityTransferData);
        return;
      } else if (frame.op === Op.PUSH_ALLIANCE_RALLY) {
        // 联盟集结状态变化（v167，AISLG-348）
        onAllianceRallyPush(frame.data as unknown as PushAllianceRallyData);
        return;
      } else if (frame.op === Op.PUSH_ALLIANCE_HELP) {
        // 联盟资源求助状态变化（v168，AISLG-350）
        onAllianceHelpPush(frame.data as unknown as PushAllianceHelpData);
        return;
      } else if (frame.op === Op.PUSH_ANNOUNCEMENT) {
        // v60（AISLG-162）：新公告——重拉列表与红点；强提醒在切片内弹窗（不记本地事件）
        onAnnouncementPush(frame.data as unknown as PushAnnouncementData);
        return;
      } else if (frame.op === Op.PUSH_SERVER_BROADCAST) {
        // v23（AISLG-60）：全服播报实时置顶（不触发按需查询，播报与账号状态无关）
        const data = frame.data as unknown as ServerBroadcastPushData;
        onBroadcastPush(data.broadcast);
        return;
      } else if (frame.op === Op.PUSH_NPC_ATTACK_WARNING) {
        // v23（AISLG-57）推送 / AISLG-66 前端消费：NPC 来袭立即弹窗预警；
        // 事件流的等价文案随后由下方增量查询补齐，不重复记本地事件
        const data = frame.data as unknown as NpcAttackWarningPushData;
        onNpcWarningPush(data);
      } else if (frame.op === Op.PUSH_ATTACK_WARNING) {
        // v38（AISLG-122）玩家来袭预警：归一化进同一预警队列（attackId = marchId 去重），
        // 弹窗按 attacker 有无显示「玩家来袭」；事件流等价文案由增量查询补齐
        const data = frame.data as unknown as PlayerAttackWarningPushData;
        onNpcWarningPush({
          attackId: data.marchId,
          x: data.x,
          y: data.y,
          target: data.target,
          ...(data.targetCityId ? { targetCityId: data.targetCityId } : {}),
          ...(data.targetCityName ? { targetCityName: data.targetCityName } : {}),
          terrain: data.terrain ?? null,
          level: data.level ?? 0,
          ...(data.attacker ? { attacker: data.attacker } : {}),
          ...(data.rally ? { rally: data.rally } : {}),
          armyMin: data.armyMin,
          armyMax: data.armyMax,
          ...(data.intel ? { intel: data.intel } : {}),
          ...(data.beaconLevel !== undefined ? { beaconLevel: data.beaconLevel } : {}),
          ...(data.armyKinds ? { armyKinds: data.armyKinds } : {}),
          ...(data.army ? { army: data.army } : {}),
          arriveAt: data.arriveAt,
        });
      } else if (frame.op === Op.PUSH_FACTION_SIEGE) {
        // v100（AISLG-240）：势力围攻——预警进来袭预警队列（同一弹窗，标题写势力名 + 当前城防值）；
        // 守住的 / 扣城防的 / 城被吞的结果由事件流（faction_siege / faction_city_lost）随下方增量查询补齐
        onFactionSiegePush(frame.data as unknown as import('../api/protocol').FactionSiegePushData);
      } else if (frame.op === Op.PUSH_FACTION_LAIR) {
        // v101（AISLG-241）：老巢战况变化（有人进攻 / 恢复 1 营 / 势力灭亡）——重拉势力面板与地图范围，
        // 战报与事件由 PUSH_BATTLE_REPORT 与事件流补齐
        void fetchFactions();
        return;
      } else if (frame.op === Op.PUSH_AGENT_STATUS) {
        const data = frame.data as unknown as { online: boolean };
        setAgent((prev) => (prev ? { ...prev, agentOnline: data.online } : prev));
      } else if (frame.op === Op.PUSH_AGENT_PLAN) {
        // v10：Agent 上报计划，推送携带完整快照；不触发额外查询（计划与游戏状态无关）
        const data = frame.data as unknown as AgentPlanPushData;
        setAgent((prev) => (prev ? { ...prev, plan: data } : prev));
        return;
      } else if (frame.op === Op.PUSH_ACCOUNT_STATE) {
        // v52（AISLG-142）：昵称被其他连接 SET_NICKNAME 改掉——按推送更新账号名，
        // account_renamed 事件由下方防抖增量查询补进事件流
        const data = frame.data as unknown as AccountStatePushData;
        if (frame.data?.reason === 'theme_changed') {
          if (typeof frame.data.ingot === 'number') onIngotPush(frame.data.ingot);
          void refreshTheme();
          return;
        }
        if (data.reason === 'account_renamed' && typeof data.username === 'string') {
          const renamed = data.username;
          setAccount((prev) => (prev ? { ...prev, username: renamed } : prev));
        } else if (data.reason === 'items_changed') {
          // v90（AISLG-222）：道具背包 / 礼金变化（其他连接买了道具、或消耗方扣了道具）：按推送直接更新，不重拉
          const push = frame.data as unknown as ItemsStatePushData;
          applyCityItems({
            items: push.items,
            paidCounts: push.paidCounts,
            gift: push.gift,
            ingot: push.ingot,
            agentSlotUntil: push.agentSlotUntil,
            agentSlotCount: push.agentSlotCount,
            agentConnLimit: push.agentConnLimit,
            ...(push.tradePermitUntil !== undefined ? { tradePermitUntil: push.tradePermitUntil } : {}),
            ...(push.itemTruceCityId !== undefined ? { itemTruceCityId: push.itemTruceCityId } : {}),
            ...(push.itemTruceUntil !== undefined ? { itemTruceUntil: push.itemTruceUntil } : {}),
            ...(push.itemTruceNextAt !== undefined ? { itemTruceNextAt: push.itemTruceNextAt } : {}),
            ...(push.artisanOrderDaily !== undefined ? { artisanOrderDaily: push.artisanOrderDaily } : {}),
            ...(push.harvestOrder !== undefined ? { harvestOrder: push.harvestOrder } : {}),
          });
        } else if (data.reason === 'ingot_changed' && typeof data.ingot === 'number') {
          // v108（AISLG-251）：充值到账（付款成功后服务端入账推送）：更新元宝余额，比旧的多时提示到账
          onIngotPush((frame.data as unknown as IngotStatePushData).ingot);
        }
      } else if (frame.op === Op.PUSH_STRATAGEM) {
        // v86（AISLG-211）：被施计警报——目标方即时弹窗；等价文案由服务端 stratagem_received
        // 事件随下方增量查询补进事件流，同时对齐城池的计谋效果（十面埋伏 / 趁火打劫）
        onStratagemPush(frame.data as unknown as import('../api/protocol').StratagemPushData);
      } else if (frame.op === Op.PUSH_CITY_STATE) {
        const data = frame.data as unknown as CityStatePushData;
        if (data.reason === 'city_renamed') {
          setCity((prev) => (prev && data.name && data.cityId === prev.id ? { ...prev, name: data.name } : prev));
        } else if (data.reason === 'famous_expired') {
          // v111（AISLG-259）：名城任期届满（本账号的城重归无主）：城池列表变了，复位为主城并全量刷新
          resetCityList();
          void syncAll('initial');
          return;
        } else if (data.reason === 'famous_expiring') {
          // v111：任期快到，只刷新城池剩余时间（下方增量查询同时把事件补进事件流）
        } else if (data.reason === 'city_discarded' || data.reason === 'capital_changed') {
          // 分城被放弃 / 主城对调（可能是本账号另一连接发起）：选中的城可能已不存在或身份已变，复位为主城并全量刷新
          resetCityList();
          void syncAll('initial');
          return;
        } else if (data.reason === 'account_reset') {
          // 账号被其他连接重置：服务端事件流已清空，本地缓存全部失效，全量重拉
          lastEventIdRef.current = 0;
          setEvents([]);
          setBuildError(null);
          setRecruitError(null);
          void syncAll('initial');
          return;
        }
      }
      scheduleSync();
    },
    [scheduleSync, syncAll, applyCityItems, onIngotPush, refreshTheme, onMarchPush, onTilePush, onBattleReportPush, onBattleReportCommentPush, onBroadcastPush, onNpcWarningPush, onFactionSiegePush, fetchFactions, onTechPush, onArenaPush, onHeroPush, onMovingPush, onYtPush, onBattlefieldPush, onAnnouncementPush, onSeasonPush, onAlliancePush, onAllianceMarkPush, onCityTransferPush, onAllianceRallyPush, onStratagemPush],
  );

  const ensureClient = useCallback((): ApiClient => {
    if (clientRef.current) {
      return clientRef.current;
    }
    const client = new ApiClient();
    client.onPush(handlePush);
    client.onClose = (code) => {
      if (!aliveRef.current || logoutIntentRef.current || !accountRef.current) {
        return;
      }
      // v125（AISLG-289）：同账号在别处打开了网页，本页被顶替；不自动重连，否则两处会互相顶替
      if (code === PLAYER_REPLACED_CLOSE_CODE) {
        clearTimers();
        setReplacedElsewhere(true);
        setReconnectGaveUp(true);
        setConnection('reconnecting');
        appendLocalEvent('system', getCopy().COPY.session.replacedElsewhere);
        return;
      }
      backoffRef.current.connectionClosed(Date.now());
      setConnection('reconnecting');
      appendLocalEvent('system', getCopy().COPY.session.disconnected);
      reconnectTriggerRef.current();
    };
    // v65（AISLG-134）：换季维护中的请求返回 MAINTENANCE，改为遮罩并稍后确认
    client.onMaintenance = (retryAfterSec) => onSeasonMaintenance(retryAfterSec);
    clientRef.current = client;
    return client;
  }, [handlePush, appendLocalEvent, onSeasonMaintenance, clearTimers]);

  /** 回到未登录表单；可选地清掉连接并给出提示 */
  const resetToLoginForm = useCallback(
    (message: string | null) => {
      clearTimers();
      backoffRef.current.reset();
      setReconnectGaveUp(false);
      accountRef.current = null;
      pendingSignupMethodRef.current = null;
      setAccount(null);
      setConnection('idle');
      setCity(null);
      resetCityList();
      setAgent(null);
      setEvents([]);
      setEventsExhausted(false);
      setEventsLoadingOlder(false);
      loadingOlderRef.current = false;
      olderCursorRef.current = null;
      setBuildError(null);
      setRecruitError(null);
      setLoginError(message);
      lastEventIdRef.current = 0;
      resetNpcWarnings();
      resetAnnouncements();
      worldClear();
      techClear();
      arenaClear();
      starTowerClear();
      heroClear();
      movingClear();
      ytClear();
      factionClear();
      battlefieldClear();
      nobilityClear();
      marketClear();
      luoyangClear();
      questClear();
      seasonClear();
      hallClear();
      stratagemClear();
      itemsClear();
      topupClear();
      redeemClear();
      moveCityCancelPick();
      allianceClear();
      allianceMarksClear();
      cityTransfersClear();
      allianceRalliesClear();
      allianceHelpsClear();
      clientRef.current?.close();
      clientRef.current = null;
    },
    [clearTimers, worldClear, techClear, arenaClear, starTowerClear, heroClear, movingClear, ytClear, factionClear, battlefieldClear, nobilityClear, marketClear, luoyangClear, questClear, resetCityList, seasonClear, hallClear, stratagemClear, itemsClear, topupClear, redeemClear, moveCityCancelPick],
  );

  /** 清空游戏态缓存（登录 / 新赛季重连前调用）：世界、科技、竞技场等切片与事件流都回到初始状态 */
  const clearGameCaches = useCallback(() => {
    resetCityList();
    setCity(null);
    setAgent(null);
    setEvents([]);
    setEventsExhausted(false);
    setEventsLoadingOlder(false);
    loadingOlderRef.current = false;
    olderCursorRef.current = null;
    setBuildError(null);
    setRecruitError(null);
    lastEventIdRef.current = 0;
    resetNpcWarnings();
    resetAnnouncements();
    worldClear();
    techClear();
    arenaClear();
    starTowerClear();
    heroClear();
    movingClear();
    ytClear();
      factionClear();
    questClear();
    hallClear();
    stratagemClear();
    itemsClear();
    topupClear();
    redeemClear();
    moveCityCancelPick();
    allianceClear();
    allianceMarksClear();
    cityTransfersClear();
    allianceRalliesClear();
    allianceHelpsClear();
  }, [resetCityList, resetNpcWarnings, resetAnnouncements, worldClear, techClear, arenaClear, starTowerClear, heroClear, movingClear, ytClear, factionClear, battlefieldClear, nobilityClear, marketClear, luoyangClear, questClear, hallClear, allianceClear, allianceMarksClear, cityTransfersClear, allianceRalliesClear, allianceHelpsClear, topupClear, redeemClear, moveCityCancelPick]);

  const scheduleReconnect = useCallback(() => {
    if (reconnectTimerRef.current !== null || !aliveRef.current) {
      return;
    }
    const plan = backoffRef.current.plan();
    if (plan.kind === 'giveUp') {
      setReconnectGaveUp(true);
      appendLocalEvent('system', getCopy().COPY.session.reconnectGaveUp);
      return;
    }
    reconnectTimerRef.current = window.setTimeout(() => {
      reconnectTimerRef.current = null;
      attemptReconnectRef.current();
    }, plan.delayMs);
  }, [appendLocalEvent]);

  /** 一次重连尝试失败：计数、丢弃半死的连接（下次用新连接重登，避免 ALREADY_LOGGED_IN 死循环），再按退避排下一次 */
  const reconnectFailed = useCallback(() => {
    backoffRef.current.attemptFailed();
    clientRef.current?.close();
    setConnection('reconnecting');
    scheduleReconnect();
  }, [scheduleReconnect]);

  /** 用保存的令牌重连一次：会话失效回登录页，其它失败交给退避重试 */
  const runReconnectAttempt = useCallback(async () => {
    const { COPY } = getCopy();
    const token = readStoredToken();
    if (!token) {
      resetToLoginForm(COPY.session.tokenLost);
      return;
    }
    const client = ensureClient();
    try {
      await client.connect();
      const res = await client.request(Op.LOGIN, { token, asAgent: false });
      if (!res.ok) {
        if (res.error?.code === 'SESSION_INVALID') {
          clearStoredToken();
          resetToLoginForm(COPY.session.sessionExpired);
        } else {
          reconnectFailed();
        }
        return;
      }
      const data = res.data as unknown as LoginResultData;
      saveStoredToken(data.sessionToken);
      backoffRef.current.loginSucceeded(Date.now());
      // v65（AISLG-134）：赛季换了（新赛季开始后的重连）时清空上一赛季的缓存，整体重拉
      const seasonChanged = data.season ? applySeasonLogin(data.season) : false;
      setConnection('online');
      if (seasonChanged) {
        clearGameCaches();
      }
      appendLocalEvent('system', COPY.session.reconnected);
      await syncAll(seasonChanged ? 'initial' : 'incremental');
      void refreshSeason();
      void checkOfflineReportRef.current();
      void fetchServerBroadcasts();
      void refreshAnnouncements(true);
    } catch {
      reconnectFailed();
    }
  }, [ensureClient, reconnectFailed, resetToLoginForm, appendLocalEvent, syncAll, applySeasonLogin, clearGameCaches, refreshSeason]);

  const attemptReconnect = useCallback(async () => {
    if (!aliveRef.current || logoutIntentRef.current || !accountRef.current || reconnectingNowRef.current) {
      return;
    }
    reconnectingNowRef.current = true;
    backoffRef.current.attemptStarted(Date.now());
    try {
      await runReconnectAttempt();
    } finally {
      reconnectingNowRef.current = false;
    }
  }, [runReconnectAttempt]);

  /** 用户点「重试」（连续失败放弃后）：重新计数并立即重连 */
  const retryReconnect = useCallback(() => {
    backoffRef.current.reset();
    setReconnectGaveUp(false);
    setReplacedElsewhere(false);
    setConnection('reconnecting');
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    void attemptReconnectRef.current();
  }, []);

  // 浏览器恢复联网 / 页面重新可见时，若正在等待下一次重连，立即试一次（与上次尝试至少隔 5 秒，仍计入失败次数）
  useEffect(() => {
    const nudge = (): void => {
      if (
        connection !== 'reconnecting' || reconnectGaveUp || reconnectTimerRef.current === null ||
        (document.visibilityState === 'hidden') || !backoffRef.current.canNudge(Date.now())
      ) {
        return;
      }
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
      void attemptReconnectRef.current();
    };
    window.addEventListener('online', nudge);
    document.addEventListener('visibilitychange', nudge);
    return () => {
      window.removeEventListener('online', nudge);
      document.removeEventListener('visibilitychange', nudge);
    };
  }, [connection, reconnectGaveUp]);

  useEffect(() => {
    attemptReconnectRef.current = attemptReconnect;
    reconnectTriggerRef.current = scheduleReconnect;
  });

  // 事件列表镜像：翻页/增量动作在回调里读最新值，避免闭包拿到旧渲染快照。
  // 必须用 useLayoutEffect：子组件（PagedList 的自动补页）的 useEffect 先于父级的 useEffect 执行，
  // 用 useEffect 会让补页读到上一版列表、用旧游标重复请求同一页；布局 effect 全部先于被动 effect
  useLayoutEffect(() => {
    eventsRef.current = events;
  }, [events]);

  /** 在线时定期刷新：资源随产量持续增长，服务端不推送产量变化，客户端按需查询 */
  useEffect(() => {
    if (connection !== 'online' || account === null) {
      return;
    }
    const timer = window.setInterval(() => {
      void syncAll('incremental');
    }, AUTO_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [connection, account, syncAll]);

  const applyLoginResult = useCallback((data: LoginResultData) => {
    const info: AccountInfo = { accountId: data.accountId, username: data.username };
    accountRef.current = info;
    setAccount(info);
    backoffRef.current.reset();
    backoffRef.current.loginSucceeded(Date.now());
    setReconnectGaveUp(false);
    setConnection('online');
    setLoginError(null);
    clearGameCaches();
  }, [clearGameCaches]);

  const login = useCallback(
    async (username: string, password: string) => {
      setLoginBusy(true);
      setLoginError(null);
      const { COPY } = getCopy();
      try {
        setConnection('connecting');
        const client = ensureClient();
        await client.connect();
        const res = await client.request(Op.LOGIN, { username, password, asAgent: false });
        if (!res.ok) {
          setConnection('idle');
          setLoginError(loginErrorText(res.error?.code, res.error?.message));
          return;
        }
        const data = res.data as unknown as LoginResultData;
        saveStoredToken(data.sessionToken);
        saveLastUsername(username);
        setLastUsername(username);
        if (data.season) {
          applySeasonLogin(data.season);
        }
        applyLoginResult(data);
        reportLoginOk('password');
        await syncAll('initial');
        void refreshSeason();
        void checkOfflineReportRef.current();
        void fetchServerBroadcasts();
        void refreshAnnouncements(true);
        appendLocalEvent('player', COPY.session.loginSuccess);
      } catch (err) {
        setConnection('idle');
        setLoginError(err instanceof Error ? err.message : COPY.errors.login.fallback);
      } finally {
        setLoginBusy(false);
      }
    },
    [ensureClient, applyLoginResult, syncAll, appendLocalEvent, applySeasonLogin, refreshSeason, reportLoginOk],
  );

  /** 页面加载时的令牌自动登录；网络失败保留令牌，会话失效则清除并回落表单 */
  const tokenLogin = useCallback(
    async (token: string, source: 'auto' | 'wechat' | 'google' | 'github' | 'linuxdo' = 'auto') => {
      const { COPY, WECHAT_COPY, GOOGLE_COPY, GITHUB_COPY, LINUXDO_COPY } = getCopy();
      try {
        setConnection('connecting');
        const client = ensureClient();
        await client.connect();
        const res = await client.request(Op.LOGIN, { token, asAgent: false });
        if (!res.ok) {
          clearStoredToken();
          setConnection('idle');
          setLoginError(loginErrorText(res.error?.code, res.error?.message));
          return;
        }
        const data = res.data as unknown as LoginResultData;
        saveStoredToken(data.sessionToken);
        if (data.season) {
          applySeasonLogin(data.season);
        }
        applyLoginResult(data);
        if (source !== 'auto') {
          reportLoginOk(source);
        }
        await syncAll('initial');
        void refreshSeason();
        void checkOfflineReportRef.current();
        void fetchServerBroadcasts();
        void refreshAnnouncements(true);
        const loginText =
          source === 'wechat'
            ? WECHAT_COPY.session.wechatLoginSuccess(data.username)
            : source === 'google'
              ? GOOGLE_COPY.session.googleLoginSuccess(data.username)
              : source === 'github'
                ? GITHUB_COPY.session.githubLoginSuccess(data.username)
                : source === 'linuxdo'
                  ? LINUXDO_COPY.session.loginSuccess(data.username)
                  : COPY.session.autoLoginSuccess(data.username);
        appendLocalEvent('system', loginText);
        // 授权回跳的绑定 / 失败结果：自动登录成功后补进事件流（未登录场景在登录页由 loginError 显示）
        if (oauthNoticeRef.current) {
          appendLocalEvent('system', oauthNoticeRef.current);
          oauthNoticeRef.current = null;
        }
        if (topupReturnRef.current) {
          appendLocalEvent('system', getCopy().TOPUP_COPY.returnPending);
          topupReturnRef.current = false;
        }
      } catch (err) {
        setConnection('idle');
        setLoginError(
          COPY.session.autoLoginFailed(err instanceof Error ? err.message : COPY.session.connectFailed),
        );
      }
    },
    [ensureClient, applyLoginResult, syncAll, appendLocalEvent, applySeasonLogin, refreshSeason, reportLoginOk],
  );

  // 微信扫码登录（v43）：二维码需要一条已连接但尚未登录的连接；扫码确认后拿到的会话令牌走原有令牌登录
  const connectForWechat = useCallback(async (): Promise<ApiClient> => {
    const client = ensureClient();
    await client.connect();
    return client;
  }, [ensureClient]);
  const loginWithWechatToken = useCallback(
    async (sessionToken: string) => {
      setLoginBusy(true);
      setLoginError(null);
      try {
        await tokenLogin(sessionToken, 'wechat');
      } finally {
        setLoginBusy(false);
      }
    },
    [tokenLogin],
  );
  // Google 一键登录（v44）：GSI 回调拿到 credential 后才建连接发 GOOGLE_LOGIN（用户选账号可能
  // 超过登录超时时限，不能先连着等）；换到的会话令牌走原有令牌登录。连接的建立在 GoogleLoginSection。
  const loginWithGoogleToken = useCallback(
    async (sessionToken: string) => {
      setLoginBusy(true);
      setLoginError(null);
      try {
        await tokenLogin(sessionToken, 'google');
      } finally {
        setLoginBusy(false);
      }
    },
    [tokenLogin],
  );
  // OAuth 回跳带回一次性码（地址栏已由 oauthReturn.ts 抹掉），
  // 建未登录连接发 OAUTH_REDEEM 换会话令牌，再走令牌登录；失败提示留在登录页。
  const loginWithOauthCode = useCallback(
    async (code: string, provider: 'github' | 'linuxdo') => {
      setLoginBusy(true);
      setLoginError(null);
      const { COPY, GITHUB_COPY, LINUXDO_COPY } = getCopy();
      const oauthCopy = provider === 'linuxdo' ? LINUXDO_COPY : GITHUB_COPY;
      try {
        const client = ensureClient();
        await client.connect();
        const res = await client.request(Op.OAUTH_REDEEM, { code });
        if (!res.ok) {
          setConnection('idle');
          setLoginError(
            res.error?.code === 'OAUTH_CODE_INVALID'
              ? oauthCopy.return.redeemFailed
              : provider === 'linuxdo' ? linuxdoErrorText(res.error?.code, res.error?.message) : githubErrorText(res.error?.code, res.error?.message),
          );
          return;
        }
        const sessionToken = res.data?.sessionToken;
        if (typeof sessionToken !== 'string') {
          setConnection('idle');
          setLoginError(oauthCopy.errors.fallback);
          return;
        }
        await tokenLogin(sessionToken, provider);
      } catch (err) {
        setConnection('idle');
        // 超时 / 连接断开：登录码可能已被服务端用掉，提示重新发起登录
        if (err instanceof ConnectionError) {
          setLoginError(oauthCopy.errors.interrupted);
        } else {
          setLoginError(err instanceof Error ? err.message : COPY.errors.login.fallback);
        }
      } finally {
        setLoginBusy(false);
      }
    },
    [ensureClient, tokenLogin],
  );

  const loginWithMapp = useCallback(async () => {
    setLoginBusy(true);
    setLoginError(null);
    setLoginErrorCode(null);
    try {
      setConnection('connecting');
      const client = ensureClient();
      await client.connect();
      const res = await client.request(Op.MAPP_LOGIN, {});
      if (!res.ok) {
        setConnection('idle');
        const code = res.error?.code;
        setLoginErrorCode(code ?? null);
        if (code === 'MAPP_TRUST_LEVEL_LOW') {
          setLoginError('论坛信任等级不足');
        } else if (code === 'MAPP_UNAVAILABLE') {
          setLoginError('微应用服务暂未开放');
        } else if (code === 'MAPP_TOKEN_INVALID') {
          setLoginError('平台身份已过期，请重新进入应用');
        } else {
          setLoginError(res.error?.message || '微应用登录失败');
        }
        return;
      }
      const data = res.data as unknown as { sessionToken?: string; username?: string; created?: boolean };
      const sessionToken = data?.sessionToken;
      if (typeof sessionToken !== 'string') {
        setConnection('idle');
        setLoginError('登录失败：未收到有效会话令牌');
        return;
      }
      await tokenLogin(sessionToken, 'linuxdo');
    } catch (err) {
      setConnection('idle');
      if (err instanceof ConnectionError) {
        setLoginError('连接失败，请重新进入应用');
      } else {
        setLoginError(err instanceof Error ? err.message : '微应用登录失败');
      }
    } finally {
      setLoginBusy(false);
    }
  }, [ensureClient, tokenLogin]);

  const security = useAccountSecurity({ clientRef, setAgent, setAccount });

  useEffect(() => {
    aliveRef.current = true;
    if (typeof __MAPP__ !== 'undefined' && __MAPP__) {
      setBooting(true);
      void loginWithMapp().finally(() => {
        setBooting(false);
      });
      return () => {
        aliveRef.current = false;
        clearTimers();
        clientRef.current?.close();
        clientRef.current = null;
      };
    }
    // OAuth 回跳：地址栏带一次性码 / 绑定结果（oauthReturn.ts 已顺手把参数抹掉）。
    // code 优先于本地保存的令牌——用户刚授权的是哪个号就进哪个号；绑定 / 失败结果在登录
    // 成功后进事件流，未登录场景由登录页的 loginError 显示。
    const oauthReturn = takeOauthReturn();
    // 充值付款后的回跳（v108，AISLG-251）：先记下，登录成功后补一条提示（余额由登录后的 GET_STATE 刷新）
    const topupReturn = takeTopupReturn();
    if (topupReturn) {
      topupReturnRef.current = true;
      // AISLG-278：付款回跳结果进 umami（result: success / cancel / 其他原值）
      track('topup_return', { result: topupReturn.result });
    }
    if (oauthReturn?.kind === 'code') {
      setBooting(true);
      void loginWithOauthCode(oauthReturn.code, oauthReturn.provider).finally(() => {
        setBooting(false);
      });
      return () => {
        aliveRef.current = false;
        clearTimers();
        clientRef.current?.close();
        clientRef.current = null;
      };
    }
    if (oauthReturn) {
      const { GITHUB_COPY, LINUXDO_COPY } = getCopy();
      const text = oauthReturn.provider === 'linuxdo' ? LINUXDO_COPY.return : GITHUB_COPY.return;
      const notice =
        oauthReturn.kind === 'bindOk' ? text.bindOk
          : oauthReturn.reason === 'canceled' ? text.canceled
          : oauthReturn.reason === 'expired' ? text.expired
          : oauthReturn.reason === 'already_bound' ? text.alreadyBound
          : oauthReturn.reason === 'unavailable' ? text.unavailable
          : oauthReturn.reason === 'not_eligible' && oauthReturn.provider === 'linuxdo' ? LINUXDO_COPY.return.notEligible
          : text.unknown;
      oauthNoticeRef.current = notice;
      setLoginError(notice);
    }
    const stored = readStoredToken();
    if (stored) {
      setBooting(true);
      void tokenLogin(stored).finally(() => {
        setBooting(false);
      });
    }
    return () => {
      aliveRef.current = false;
      clearTimers();
      clientRef.current?.close();
      clientRef.current = null;
    };
  }, [tokenLogin, clearTimers, loginWithOauthCode]);

  const logout = useCallback(async () => {
    logoutIntentRef.current = true;
    // 退出登录：探索简报不串到下一个账号（AISLG-224 复核）
    clearExplorationReports();
    const client = clientRef.current;
    try {
      if (client?.connected) {
        await client.request(Op.LOGOUT);
      }
    } catch {
      // 网络异常时同样完成本地登出；令牌已随服务端关闭失效与否不可知，直接清除
    }
    clearStoredToken();
    resetToLoginForm(null);
    logoutIntentRef.current = false;
  }, [resetToLoginForm]);

  /** 建造 / 升级共用提交：直接结果乐观更新 + 本地事件，失败附状态刷新；
   *  toLevel（v22 AISLG-43 / AISLG-68）为连续升级目标（当前+2..10），单级不传 */
  const submitBuildAction = useCallback(
    async (kind: BuildingKind, op: number, toLevel?: number) => {
      const client = clientRef.current;
      if (!client?.connected) {
        return;
      }
      setBuildError(null);
      const { COPY, BUILDING_LABEL, buildActionText, EXTRA_STATE } = getCopy();
      const name = BUILDING_LABEL[kind].name;
      try {
        // 服务端分发层要求 toLevel 为 ≥3 的整数；仅在确实连升时携带
        const chainTarget = typeof toLevel === 'number' && Number.isInteger(toLevel) && toLevel >= 3 ? toLevel : undefined;
        const res = await client.request(op, chainTarget === undefined ? { kind } : { kind, toLevel: chainTarget });
        if (res.ok) {
          const build = field<BuildView>(res.data, 'build');
          if (build) {
            setCity((prev) => (prev ? applyBuildResult(prev, build) : prev));
            if (build.toLevel !== null) {
              const chain = (field<unknown[]>(res.data, 'chain') ?? []) as Array<{ seconds: number }>;
              const totalSeconds = chain.reduce((sum, step) => sum + (step.seconds ?? 0), 0);
              const count = build.toLevel - build.level + 1;
              appendLocalEvent(
                'player',
                build.status === 'queued'
                  ? COPY.session.buildChainQueued(name, build.toLevel, count)
                  : COPY.session.buildChainStarted(name, build.toLevel, count, totalSeconds, formatClock(build.dueAt as string)),
              );
            } else {
              const action = buildActionText(build.level);
              appendLocalEvent(
                'player',
                build.status === 'queued'
                  ? COPY.session.buildQueued(name, action)
                  : COPY.session.buildStarted(name, action, formatClock(build.dueAt as string)),
              );
            }
          }
          // build_started / build_queued 推送只发给同账号其他连接，发起方拿不到；
          // 服务端已扣资源，防抖走一轮按需查询对齐资源与产量
          scheduleSync();
        } else {
          setBuildError(buildErrorText(res.error?.code, res.error?.message, res.data));
          const cityNow = field<CityView>(res.data, 'city');
          if (cityNow) {
            setCity(cityNow);
          }
          appendLocalEvent('player', COPY.session.buildRejected(res.error?.message ?? EXTRA_STATE.state.rejectedFallback));
        }
      } catch (err) {
        setBuildError(err instanceof Error ? err.message : COPY.session.buildFailedFallback);
      }
    },
    [appendLocalEvent, scheduleSync],
  );

  const startBuild = useCallback(
    (kind: BuildingKind) => submitBuildAction(kind, Op.BUILD),
    [submitBuildAction],
  );

  const startUpgrade = useCallback(
    (kind: BuildingKind, toLevel?: number) => submitBuildAction(kind, Op.UPGRADE, toLevel),
    [submitBuildAction],
  );

  /** 取消排队条目：直接结果乐观移出队列，返还成本随防抖查询对齐 */
  const cancelBuild = useCallback(
    async (buildId: string) => {
      const client = clientRef.current;
      if (!client?.connected) {
        return;
      }
      setBuildError(null);
      const { COPY, BUILDING_LABEL, buildActionText, EXTRA_STATE } = getCopy();
      try {
        const res = await client.request(Op.CANCEL_BUILD, { buildId });
        if (res.ok) {
          const build = field<BuildView>(res.data, 'build');
          if (build) {
            setCity((prev) => (prev ? applyCancelResult(prev, build) : prev));
            appendLocalEvent(
              'player',
              COPY.session.buildCancelled(BUILDING_LABEL[build.kind].name, buildActionText(build.level)),
            );
          }
          scheduleSync();
        } else {
          setBuildError(buildErrorText(res.error?.code, res.error?.message));
          appendLocalEvent('player', COPY.session.cancelRejected(res.error?.message ?? EXTRA_STATE.state.rejectedFallback));
          // 取消被拒说明本地队列可能已过时被改动（如条目已被激活），立即对齐
          scheduleSync();
        }
      } catch (err) {
        setBuildError(err instanceof Error ? err.message : COPY.session.cancelFailedFallback);
      }
    },
    [appendLocalEvent, scheduleSync],
  );

  // 征兵动作（v11）拆到独立模块；依赖均为稳定引用（useCallback/ ref / setState）
  const { startRecruit, cancelRecruit } = useMemo(
    () => createRecruitActions({ clientRef, setCity, setRecruitError, appendLocalEvent, scheduleSync }),
    [appendLocalEvent, scheduleSync],
  );

  // 遣散动作（v84 AISLG-209）：成功直接用服务端返回的城池状态替换本地
  const { disbandTroops } = useMemo(
    () => createDisbandActions({ clientRef, setCity, appendLocalEvent, scheduleSync }),
    [appendLocalEvent, scheduleSync],
  );

  // 伤兵 / 俘虏 / 逃兵动作（v85 AISLG-212）：治疗 / 招降 / 劝回与放弃 / 释放
  const { restoreTroops, releaseTroops } = useMemo(
    () => createTroopPoolsActions({ clientRef, setCity, appendLocalEvent, scheduleSync }),
    [appendLocalEvent, scheduleSync],
  );

  // 城防器械（v73 AISLG-193）：打造 / 取消；库存与队列按需查询对齐
  const { craftDefense, cancelDefenseCraft } = useMemo(
    () => createDefenseActions({ clientRef, setDefenseError, appendLocalEvent, scheduleSync }),
    [appendLocalEvent, scheduleSync],
  );

  // 协防召回 / 遣返（v74 AISLG-194）：成功后按需查询对齐（协防列表 / 返程行军）
  const dismissAssist = useCallback(
    async (assistId: string): Promise<string | null> => {
      const { DEFENSE_COPY } = getCopy();
      const client = clientRef.current;
      if (!client?.connected) {
        return DEFENSE_COPY.craft.offline;
      }
      try {
        const res = await client.request(Op.DISMISS_ASSIST, { assistId });
        if (res.ok) {
          scheduleSync();
          return null;
        }
        scheduleSync();
        return res.error?.message ?? DEFENSE_COPY.craft.fallback;
      } catch (err) {
        return err instanceof Error ? err.message : DEFENSE_COPY.craft.fallback;
      }
    },
    [scheduleSync],
  );

  // 集市兑换（AISLG-67）同形态拆出；错误由弹窗侧接收展示，不走面板级 error 状态
  const { exchangeGold } = useMemo(
    () => createExchangeAction({ clientRef, setCity, appendLocalEvent, scheduleSync }),
    [appendLocalEvent, scheduleSync],
  );

  // 主动免战（v38 AISLG-122）：成功后 shield 随防抖按需查询对齐
  const { startTruce, cancelTruce, cancelCityTruce } = useMemo(
    () => createTruceAction({ clientRef, appendLocalEvent, scheduleSync }),
    [appendLocalEvent, scheduleSync],
  );

  /** 城池改名：发起连接收不到 PUSH_CITY_STATE，直接按响应更新名称 */
  const renameCity = useCallback(
    async (name: string): Promise<string | null> => {
      const { COPY } = getCopy();
      const client = clientRef.current;
      if (!client?.connected) {
        return COPY.session.connectFailed;
      }
      try {
        const res = await client.request(Op.RENAME_CITY, { name });
        if (res.ok) {
          const data = res.data as unknown as RenameCityResponseData;
          setCity((prev) => (prev ? { ...prev, name: data.name } : prev));
          // city_renamed 事件由防抖后的增量查询补进事件流
          scheduleSync();
          return null;
        }
        return renameErrorText(res.error?.code, res.error?.message);
      } catch (err) {
        return err instanceof Error ? err.message : COPY.errors.rename.fallback;
      }
    },
    [scheduleSync],
  );

  /** 放弃分城（v57，AISLG-153，仅玩家连接）：分城已从账号名下移除、地块转回 NPC 城池。发起连接收不到
   *  PUSH_CITY_STATE，成功后直接复位为主城并全量重拉城池列表与状态 */
  /** 设为主城（v82，AISLG-205，仅玩家连接）：分城与当前主城对调身份。发起连接收不到自己的 PUSH_CITY_STATE，成功后复位为主城并全量重拉 */
  const setCapital = useCallback(
    async (cityId: string): Promise<string | null> => {
      const { COPY } = getCopy();
      const client = clientRef.current;
      if (!client?.connected) {
        return COPY.session.connectFailed;
      }
      try {
        const res = await client.request(Op.SET_CAPITAL, { cityId, confirm: true });
        if (res.ok) {
          resetCityList();
          await syncAll('initial');
          return null;
        }
        return res.error?.message ?? COPY.topbar.capitalFallback;
      } catch (err) {
        return err instanceof Error ? err.message : COPY.topbar.capitalFallback;
      }
    },
    [syncAll, resetCityList],
  );

  const discardCity = useCallback(
    async (cityId: string): Promise<string | null> => {
      const { COPY } = getCopy();
      const client = clientRef.current;
      if (!client?.connected) {
        return COPY.session.connectFailed;
      }
      try {
        const res = await client.request(Op.DISCARD_CITY, { cityId, confirm: true });
        if (res.ok) {
          resetCityList();
          await syncAll('initial');
          return null;
        }
        return res.error?.message ?? COPY.topbar.discardFallback;
      } catch (err) {
        return err instanceof Error ? err.message : COPY.topbar.discardFallback;
      }
    },
    [syncAll, resetCityList],
  );

  /** 一键重置账号数据（v9，仅玩家连接）：响应带回重置后的城池现状；
   *  服务端已清空事件流，本地同步清空并全量重拉（只剩 account_reset 审计事件）；
   *  世界数据（行军 / 领地 / 分城）一并重置，地图与详情清空重新加载 */
  const resetAccount = useCallback(async (): Promise<string | null> => {
    const { COPY } = getCopy();
    const client = clientRef.current;
    if (!client?.connected) {
      return COPY.session.connectFailed;
    }
    try {
      const res = await client.request(Op.RESET_ACCOUNT, { confirm: true });
      if (res.ok) {
        const city = field<CityView>(res.data, 'city');
        lastEventIdRef.current = 0;
        setEvents([]);
        setBuildError(null);
        setRecruitError(null);
        resetCityList();
        if (city) {
          setCity(city);
        }
        worldClear();
        techClear();
        arenaClear();
        starTowerClear();
        heroClear();
        movingClear();
        ytClear();
      factionClear();
      battlefieldClear();
      nobilityClear();
      marketClear();
      luoyangClear();
        questClear();
        await syncAll('initial');
        return null;
      }
      return res.error?.message ?? COPY.errors.reset.fallback;
    } catch (err) {
      return err instanceof Error ? err.message : COPY.errors.reset.fallback;
    }
  }, [syncAll, worldClear, techClear, arenaClear, starTowerClear, heroClear, movingClear, ytClear, factionClear, battlefieldClear, nobilityClear, marketClear, luoyangClear, questClear, resetCityList]);

  /** 加载更早的一页事件（beforeId 游标分页；本地临时事件 id 为负，不作为游标） */
  const loadOlderEvents = useCallback(async () => {
    const client = clientRef.current;
    if (!client?.connected || !accountRef.current || loadingOlderRef.current || eventsExhausted) {
      return;
    }
    // 窗口已满（MAX_EVENTS）时，合并进来的更早条目会被上限截掉（截的正是刚拉到的最旧部分），游标不前进；
    // 直接视为没有更早可看，避免自动补页时反复请求同一段历史
    if (eventsRef.current.length >= MAX_EVENTS) {
      setEventsExhausted(true);
      return;
    }
    const serverIds = eventsRef.current.map((event) => event.id).filter((id) => id > 0);
    if (serverIds.length === 0) {
      return;
    }
    const cursor = Math.min(...serverIds);
    // 同一游标已经请求过（成功后游标必然前移）：再请求只会拿回同一页，直接跳过
    if (olderCursorRef.current === cursor) {
      return;
    }
    olderCursorRef.current = cursor;
    loadingOlderRef.current = true;
    setEventsLoadingOlder(true);
    try {
      const res = await client.request(Op.GET_EVENTS, {
        limit: EVENTS_PAGE_SIZE,
        beforeId: cursor,
      });
      if (!res.ok) {
        olderCursorRef.current = null;
        return;
      }
      const views = (field<EventView[]>(res.data, 'events') ?? []) as EventView[];
      if (views.length < EVENTS_PAGE_SIZE) {
        setEventsExhausted(true);
      }
      if (views.length === 0) {
        return;
      }
      // 返回为倒序（本页内新→旧）；内部按时间正序存放，渲染时再倒转
      const page = views.slice().reverse().map(toSessionEvent);
      setEvents((prev) => {
        const known = new Set(prev.map((event) => event.id));
        const fresh = page.filter((event) => !known.has(event.id));
        const next = [...fresh, ...prev];
        return next.length > MAX_EVENTS ? next.slice(next.length - MAX_EVENTS) : next;
      });
    } catch {
      // 网络异常：保持现状，清掉游标记录以便再试
      olderCursorRef.current = null;
    } finally {
      loadingOlderRef.current = false;
      setEventsLoadingOlder(false);
    }
  }, [eventsExhausted]);

  /** 按条件查询事件（v166 AISLG-347：供情报页传 excludeInitiator='agent' 做服务端过滤） */
  const queryEvents = useCallback(
    async (opts: { limit?: number; beforeId?: number; sinceId?: number; excludeInitiator?: 'player' | 'agent' }): Promise<EventView[] | null> => {
      const client = clientRef.current;
      if (!client?.connected || !accountRef.current) {
        return null;
      }
      try {
        const res = await client.request(Op.GET_EVENTS, opts);
        if (!res.ok) {
          return null;
        }
        return (field<EventView[]>(res.data, 'events') ?? []) as EventView[];
      } catch {
        return null;
      }
    },
    [],
  );

  /** 切换当前操作的城池（v24）：请求层随之给城池类协议注入 cityId；清掉旧城状态后立即重拉 */
  const { select: selectCity } = cityList;
  const switchCity = useCallback(
    async (cityId: string) => {
      if (selectCity(cityId)) {
        await syncAll('incremental');
      }
    },
    [selectCity, syncAll],
  );

  return {
    booting,
    account,
    connection,
    loginBusy,
    reconnectGaveUp,
    replacedElsewhere,
    retryReconnect,
    loginError,
    loginErrorCode,
    loginWithMapp,
    buildError,
    recruitError,
    city,
    agent,
    events,
    eventsExhausted,
    eventsLoadingOlder,
    lastUsername,
    login,
    logout,
    startBuild,
    startUpgrade,
    cancelBuild,
    startRecruit,
    cancelRecruit,
    disbandTroops,
    restoreTroops,
    releaseTroops,
    stratagem,
    items,
    topup,
    theme,
    redeem,
    moveCity,
    craftDefense,
    cancelDefenseCraft,
    dismissAssist,
    defenseError,
    exchangeGold,
    startTruce,
    cancelTruce,
    cancelCityTruce,
    renameCity,
    discardCity,
    setCapital,
    resetAccount,
    ...extras,
    cityList,
    switchCity,
    world,
    mapOverview,
    troopPoolsAll,
    techSession,
    arenaSession,
    starTowerSession,
    heroSession,
    questSession,
    chat,
    announcements,
    alliance,
    allianceMarks,
    cityTransfers,
    allianceRallies,
    allianceHelps,
    season,
    hallOfFame,
    moving,
    yellowTurban,
    factions,
    battlefield,
    nobility,
    market,
    luoyang,
    loadOlderEvents,
    queryEvents,
    security,
    connectForWechat,
    loginWithWechatToken,
    loginWithGoogleToken,
    loginWithOauthCode,
  };
}
