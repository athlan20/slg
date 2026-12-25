// 聊天协议的载荷类型与常量（v51）：世界频道、私聊、卡片分享与屏蔽；v68（AISLG-183）新增联盟频道与系统消息。
// 仅限玩家连接（Agent 连接调用返回 AGENT_FORBIDDEN；对外文档不收录聊天接口，见 protocol-doc-ops-chat.ts）。
// 从 protocol.ts 拆出以控制单文件行数；protocol.ts 再导出，前端镜像文件 frontend/src/api/protocol-chat.ts 与之同构。

import type { BattleReportView } from './protocol-battle';
import type { TerrainKind, TileKind } from './protocol-world';
import type { AllianceMarkKind } from './protocol-alliance';

/**
 * 频道：world 世界（国内 / 国际站玩家共用一个频道）；private 私聊（一对一）；
 * alliance 联盟频道（v68）：只有本联盟成员能读写，盟内大事的系统消息也落在这里。
 */
export const CHAT_CHANNELS = ['world', 'private', 'alliance'] as const;
export type ChatChannel = (typeof CHAT_CHANNELS)[number];

/** 卡片类型：coord 地图坐标 / hero 武将 / report 战报 / city 城池 */
export const CHAT_CARD_KINDS = ['coord', 'hero', 'report', 'city'] as const;
export type ChatCardKind = (typeof CHAT_CARD_KINDS)[number];

/** 单条文字上限（去首尾空白后，按字形计：一个表情算 1 个字）；超出返回 INVALID_PARAMS */
export const CHAT_TEXT_MAX_CHARS = 100;
/** 世界频道发言所需的主城官府等级（v51，防刷小号；私聊不设门槛） */
export const CHAT_WORLD_MIN_GOVERNMENT = 3;
/** 同一账号、同一频道两次发言的最小间隔（毫秒）；世界与私聊各自计算 */
export const CHAT_RATE_LIMIT_MS = 10_000;
/** 保留期与条数上限（真实时间，不随 timeScale 缩放）：世界频道保留最近 7 天、最多 1000 条；私聊保留 30 天 */
export const CHAT_WORLD_RETAIN_DAYS = 7;
export const CHAT_WORLD_MAX_MESSAGES = 1000;
export const CHAT_PRIVATE_RETAIN_DAYS = 30;
/**
 * 联盟频道（v68）：保留最近 7 天（与世界频道一致）、每个联盟最多 1000 条（系统消息同样计入）。
 * 历史只给「入盟之后」的消息，离盟或换盟后旧消息不可见（见 api/src/chat-db.ts 的 allianceHistory）。
 */
export const CHAT_ALLIANCE_RETAIN_DAYS = 7;
export const CHAT_ALLIANCE_MAX_MESSAGES = 1000;

/**
 * 联盟大事的系统消息种类（v68，AISLG-183）：解散不写系统消息（联盟频道随联盟一起删除）。
 * 占下名城、成员拿到名将等事件待后续子单接入，届时在这里追加种类。
 */
export const CHAT_SYSTEM_KINDS = [
  'alliance_joined',
  'alliance_left',
  'alliance_kicked',
  'alliance_leader_changed',
  'alliance_mark_created',
  'alliance_diplomacy_friendly',
  'alliance_diplomacy_hostile',
  'alliance_diplomacy_neutral',
  'alliance_decree',
  'alliance_city_transferred',
  'alliance_help_donated',
] as const;
export type ChatSystemKind = (typeof CHAT_SYSTEM_KINDS)[number];

/** 聊天里出现的玩家（展示用；username 为账号名，已过屏蔽词过滤） */
export interface ChatPlayerView {
  accountId: string;
  username: string;
  /** 爵位（v76，AISLG-197）：序号与名称，聊天里显示在名字旁边 */
  nobility: number;
  nobilityName: string;
  /** 展示称号（v119，AISLG-271）：该账号自动挑选的 1 个称号原文，没有称号为 null；名字后面显示小标签 */
  displayTitle: string | null;
  /** 有任意一个冠军称号（v119）：聊天里名字显示为金色；亚军 / 季军不算 */
  champion: boolean;
}

/**
 * 卡片快照：发送那一刻由服务端生成，之后源数据变化（如武将升级、城池改名）不影响已发出的卡片。
 * 客户端只传 id / 坐标，快照字段一律服务端填充。
 */
export type ChatCardView =
  | { kind: 'coord'; x: number; y: number; terrain: TerrainKind; tileKind: TileKind; level: number }
  | { kind: 'hero'; name: string; famous: boolean; level: number; lead: number; force: number; wit: number }
  | {
      kind: 'report';
      /** 战斗类别（同战报视图的 kind） */
      battleKind: BattleReportView['kind'];
      /** 分享者在本场战斗中的角色与胜负（卡片从分享者视角展示） */
      role: 'attacker' | 'defender';
      won: boolean;
      attackerName: string;
      defenderName: string;
      reportedAt: string;
    }
  | { kind: 'city'; name: string; ownerName: string; level: number; x: number; y: number };

/**
 * 系统消息的内容（v68）：只给事件种类与参数，文案由客户端按种类拼接（后端不写死中文）。
 * 玩家名是事件发生时的快照（与卡片快照同理）。
 */
export type ChatSystemView =
  /** 有人入盟；founder = true 表示这是建盟（盟主自己入盟） */
  | { kind: 'alliance_joined'; player: ChatPlayerView; founder: boolean }
  | { kind: 'alliance_left'; player: ChatPlayerView }
  | { kind: 'alliance_kicked'; player: ChatPlayerView; by: ChatPlayerView }
  /** reason：transfer 盟主主动转让；inactive 盟主长期不活跃被自动转让 */
  | { kind: 'alliance_leader_changed'; from: ChatPlayerView; to: ChatPlayerView; reason: 'transfer' | 'inactive' }
  /** 有人在地图上打了标记（v69，AISLG-184）：标记的附言不进系统消息，客户端按类型与坐标拼文案 */
  | { kind: 'alliance_mark_created'; player: ChatPlayerView; markKind: AllianceMarkKind; x: number; y: number }
  /** v77（AISLG-195）：与某联盟结成友盟 / 宣布敌对 / 回到中立 */
  | { kind: 'alliance_diplomacy_friendly'; player: ChatPlayerView; otherAllianceName: string }
  | { kind: 'alliance_diplomacy_hostile'; player: ChatPlayerView; otherAllianceName: string }
  | { kind: 'alliance_diplomacy_neutral'; player: ChatPlayerView; otherAllianceName: string }
  /** v79（AISLG-200）：洛阳之主盟主发布政令 */
  | { kind: 'alliance_decree'; player: ChatPlayerView; decreeKind: string; until: string }
  /** v162（AISLG-343）：固定城同盟内转让完成 */
  | { kind: 'alliance_city_transferred'; from: ChatPlayerView; to: ChatPlayerView; cityName: string; x: number; y: number }
  /** v168（AISLG-350）：联盟资源互助捐助 */
  | { kind: 'alliance_help_donated'; donor: ChatPlayerView; recipient: ChatPlayerView; resource: 'food' | 'wood' | 'stone' | 'iron'; amount: number; delivered: number };

/**
 * 一条聊天消息（CHAT_HISTORY、CHAT_SEND 响应与 PUSH_CHAT_MESSAGE 共用）。
 * type：text 纯文字 / card 卡片 / system 系统消息（v68，没有真人发送人：sender 与 recipient 为 null，内容在 system 里）。
 */
export interface ChatMessageView {
  id: number;
  channel: ChatChannel;
  /** 发送人；系统消息为 null（v68 起可为 null，此前恒有值） */
  sender: ChatPlayerView | null;
  /** 私聊的对方；世界频道与联盟频道为 null */
  recipient: ChatPlayerView | null;
  type: 'text' | 'card' | 'system';
  /** text 纯文字（表情直接写在文字里，不单独成类型）；card 卡片（卡片可附一句文字，放在 text 里）；系统消息为 null */
  text: string | null;
  card: ChatCardView | null;
  /** 系统消息的内容（v68）；其他类型为 null */
  system: ChatSystemView | null;
  createdAt: string;
}

/** CHAT_HISTORY 请求：世界频道与联盟频道不传 peerId；私聊必须传 peerId；联盟频道无联盟时返回 ALLIANCE_NOT_IN */
export interface ChatHistoryRequestData {
  channel: ChatChannel;
  peerId?: string;
  /** 1..50，缺省 30 */
  limit?: number;
  /** 只取比它更早的消息（翻页用） */
  beforeId?: number;
}

/** CHAT_HISTORY 响应：messages 按时间从旧到新（联盟频道只含入盟之后的消息）；hasMore 表示还有更早的消息 */
export interface ChatHistoryResponseData {
  messages: ChatMessageView[];
  hasMore: boolean;
}

/** CHAT_SEND 的卡片请求：只传 id 或坐标，快照由服务端生成；id 必须属于本账号 */
export type ChatCardRequest =
  | { kind: 'coord'; x: number; y: number }
  | { kind: 'hero'; heroId: string }
  | { kind: 'report'; reportId: number }
  | { kind: 'city'; cityId: string };

/**
 * CHAT_SEND 请求：text 与 card 至少给一个；card 可附一句 text。表情直接写在 text 里（不单独成类型）。
 * text 去首尾空白后不超过 100 字（按字形计，一个表情算 1 个字）；屏蔽词在服务端替换成 *。
 */
export interface ChatSendRequestData {
  channel: ChatChannel;
  peerId?: string;
  text?: string;
  card?: ChatCardRequest;
}

export interface ChatSendResponseData {
  message: ChatMessageView;
}

/** 私聊会话（CHAT_CONVERSATIONS）：last 为最后一条消息，unread 为对方发来且未读的条数 */
export interface ChatConversationView {
  peer: ChatPlayerView;
  last: ChatMessageView;
  unread: number;
}

/** CHAT_CONVERSATIONS 响应：最多 50 个会话，按最后一条消息时间倒序；unreadTotal 为私聊未读总数 */
export interface ChatConversationsResponseData {
  conversations: ChatConversationView[];
  unreadTotal: number;
  /** 我屏蔽的玩家（可在此取消屏蔽） */
  blocked: ChatPlayerView[];
}

/** CHAT_READ 请求：把与对方的私聊标记为已读（到当前为止） */
export interface ChatReadRequestData {
  peerId: string;
}

export interface ChatReadResponseData {
  unreadTotal: number;
}

/** CHAT_BLOCK 请求：屏蔽或取消屏蔽某个玩家（屏蔽后看不到对方的世界频道发言，对方不能给我发私聊） */
export interface ChatBlockRequestData {
  accountId: string;
  blocked: boolean;
}

export interface ChatBlockResponseData {
  blocked: ChatPlayerView[];
}

/** CHAT_REPORT_DETAIL 请求：打开一条战报卡片的详情（消息须是可见的战报卡片） */
export interface ChatReportDetailRequestData {
  messageId: number;
}

/** CHAT_REPORT_DETAIL 响应：分享时刻的战报快照（不含 Agent 点评） */
export interface ChatReportDetailResponseData {
  report: Omit<BattleReportView, 'comment'>;
}

/** PUSH_CHAT_MESSAGE（op 2019）推送载荷：新消息（世界频道按屏蔽关系过滤；私聊推给双方的玩家连接） */
export interface PushChatMessageData {
  message: ChatMessageView;
}
