// 协议帧层：错误文案、响应发送与请求参数读取。
// handlers 只负责业务路由，帧的构造与字段校验集中在这里。

import { AsyncLocalStorage } from 'node:async_hooks';
import { logLoginFailed } from './conn-diag';
import { noteResponse } from './request-timing';
import type { ConnInfo, ConnectionRegistry } from './connections';
import type { ErrorCode as ErrorCodeType, ResponseFrame } from '../../common/src/protocol';

export const ERROR_MESSAGES: Record<ErrorCodeType, string> = {
  INVALID_MESSAGE: '消息不是合法的协议帧',
  TILE_UNEXPLORED: '该地块尚未探索，暂无信息',
  CHAT_COORD_UNEXPLORED: '该坐标尚未探索，无法发送坐标卡片',
  MOVE_CITY_TILE_UNEXPLORED: '目标格尚未探索，不能作为指定迁城的目标',
  FACILITY_TILE_INVALID: '只能在自己已占领的野地上建造望楼（城池 / NPC 城 / 无主地 / 别人的野地都不行）',
  FACILITY_MAX_LEVEL: '这块地的望楼已达最高等级（3 级）',
  FACILITY_BUILDING: '这块地的望楼正在建造 / 升级中，等它完成后再操作',
  FACILITY_LIMIT: '这座城名下的望楼已达上限（每座城最多 2 座）',
  FACTION_LAIR_TARGET: '这里不能这样操作：势力老巢只能进攻或侦察，已灭亡的老巢不能出征',
  INSUFFICIENT_INGOT: '元宝不足以支付这次购买',
  TOPUP_PRODUCT_INVALID: '充值商品不存在',
  TOPUP_MONTHLY_LIMIT: '本月充值次数已达上限（每账号每个自然月最多 10 次），下个月再试',
  TOPUP_TOO_MANY_PENDING: '创建订单太频繁（每小时最多 5 个），请稍后再试',
  TOPUP_UNAVAILABLE: '充值暂不可用：支付渠道还没配置好或暂时连不上，请稍后再试',
  CODE_INVALID: '兑换码无效：没有这个码，或这一批已经停用',
  CODE_EXPIRED: '这个兑换码已过期',
  CODE_USED: '这个兑换码已经被使用过了',
  CODE_BATCH_CLAIMED: '这个兑换码你已经兑换过了',
  CODE_EXHAUSTED: '这个兑换码的兑换人数已经满了',
  CODE_RATE_LIMITED: '输错次数太多，请稍后再试（每账号每小时最多 10 次）',
  UNKNOWN_OP: '协议号不存在',
  NOT_LOGGED_IN: '登录前只能发送登录协议',
  ALREADY_LOGGED_IN: '连接已登录，不能重复登录',
  INVALID_PARAMS: '请求参数缺失或格式不正确',
  INVALID_CREDENTIALS: '用户名已存在或密码错误',
  SIGNUP_CLOSED: '该用户名不存在：密码登录不再支持注册，请用 Google / GitHub 登录创建账号',
  // USERNAME_TAKEN 已随 v48 移除（密码首登注册关闭后不再出现）
  // AGENT_ACCOUNT_NOT_FOUND 已随 v47 移除（Agent 禁用密码登录后不再出现）
  AGENT_PASSWORD_FORBIDDEN: 'Agent 不能用账号密码登录，请使用玩家的永久令牌（提示词里带的那种）',
  AGENT_CONN_LIMIT: '这个账号的 Agent 连接已满，且近 10 分钟内互相顶替太频繁，暂时不接受新的 Agent 登录；请关掉多余的 Agent，不要自动重连',
  PASSWORD_LOGIN_CLOSED: '该站点不开放账号密码登录，请使用 Google / GitHub 登录',
  SESSION_INVALID: '会话令牌无效或已过期',
  INSUFFICIENT_RESOURCES: '资源不足以支付建造',
  BUILD_IN_PROGRESS: '已有在建建筑',
  QUEUE_FULL: '建造队列已满，请等待队首完成',
  BUILDING_EXISTS: '该类型建筑已存在（或已在建造/升级队列中）',
  BUILDING_NOT_BUILT: '该类型尚未建造，请先建造',
  BUILDING_LEVEL_MAX: '建筑已达等级上限',
  BUILDING_MAIN_ONLY: '酒馆与书院只能在主城建造 / 升级（分城不再提供这两项）',
  PARADE_ABOVE_GOVERNMENT: '校场等级不能超过官府等级：目标等级高于本城已建成的官府（先升级官府再升校场；排队中的官府升级不算）',
  BUILD_NOT_CANCELLABLE: '建造任务不存在、不属于本账号或已完成 / 已取消，无法取消',
  AGENT_FORBIDDEN: '该操作不允许当前连接的登录类型调用（仅限玩家或仅限 Agent，见协议说明）',
  TROOP_NOT_AVAILABLE: '该兵种需要更高等级的军营',
  ELITE_TROOP_LOCKED: '专属兵种只能在占领对应名城的分城军营征募',
  INSUFFICIENT_POPULATION: '人口不足以征募该数量',
  RECRUIT_QUEUE_FULL: '征兵队列已满，请等待队首完成',
  RECRUIT_NOT_CANCELLABLE: '征兵任务不存在、不属于本账号或已完成 / 已取消，无法取消',
  TARGET_NOT_ATTACKABLE: '该目标当前不可出征（地图外、自己的出发城或他人占领的地块等）',
  INSUFFICIENT_TROOPS: '城内兵力不足以派出该编队（或要遣散的数量超过城内驻军）',
  TILE_NOT_OCCUPIED: '该地块未被本账号占领，无法召回驻军',
  GARRISON_WOULD_EMPTY: '部分撤回不能撤空地块驻军，地块至少要留 1 个兵（想全部撤回请不带 troops，会放弃占领）',
  INSUFFICIENT_GARRISON: '撤回数量超过该地块的现有驻军，请按兵种核对数量',
  MARCH_NOT_RECALLABLE: '该行军不存在、不属于本账号、不在途中或已是返程，无法撤回',
  PLUNDER_COOLDOWN: '该地块处于掠夺冷却中（已被成功掠夺，冷却未结束，无法再次发起掠夺）',
  TASK_INVALID_FOR_TARGET: '该任务类型不适用于此目标（NPC 城池本期仅支持掠夺）',
  WILD_HERO_UNOCCUPIABLE: '在野名将所在的野地不能被占领：打下来只能拿到结交资格，地块保持无主',
  TERRITORY_LIMIT: '占领野地数已达官府等级上限（占领上限 = 官府等级，升级官府可提高上限）',
  TERRITORY_TOTAL_LIMIT: '分城与野地合计已达上限 500（除主城外城池 + 全部城所属野地；请先放弃分城或召回野地）',
  GOVERNMENT_TOO_LOW: '占领 NPC 城需要主城官府达到 3 级',
  NPC_CITY_NOT_OCCUPIABLE: '该特殊 NPC 城不可占领，可以掠夺',
  BRANCH_LIMIT: '分城上限已满（普通分城与固定城共用 60 座，请先释放一座）',
  TARGET_LEVEL_TOO_HIGH: '占领 NPC 城时，出发城官府等级不能低于目标城等级',
  OUTER_NOT_CLEARED: '名城外围驻军尚未清空，不能直接攻城守或占领；请先出征清理外围（task=plunder），外围清空后在限时内攻城',
  DISCARD_COOLDOWN: '该分城刚被本账号放弃，冷却未结束前不能再占回（冷却天数 = 放弃时的官府等级）',
  FAMOUS_LIMIT: '你名下已有一座名城：同一时间只能占 1 座，等它的 7 天任期结束（或主动放弃它）后才能再占新的名城',
  FAMOUS_BANNED: '你刚因任期届满失去这座名城，48 小时内不能占回它（data.bannedUntil / retryAfterSeconds 为解禁时刻；这期间可以去占其他名城，也可以打外围或掠夺）',
  DISCARD_MAIN_CITY: '主城不能放弃，只能放弃分城',
  CITY_IN_BATTLE: '该城或其名下野地正有行军在途 / 有 NPC 来袭未结，暂不能放弃分城或遣散士兵',
  CITY_STARVING: '该城正在断粮（粮食归零且净产量为负），只有断粮结束后才能劝回逃兵',
  ARMY_OUTSIDE: '该城仍有部队在外（行军 / 返程 / 运输 / 侦察），等它们回来后再放弃',
  WILDERNESS_GARRISONED: '名下野地里仍有驻军，请先召回（RECALL_MARCH）后再放弃',
  FAMOUS_CITY_NOT_CAPITAL: '名城不能设为主城（名城永远可被占领，只能是分城）',
  FIXED_CITY_NOT_CAPITAL: '固定城不能设为主城（固定城必须保持可被占领）',
  CAPITAL_SWAP_COOLDOWN: '设为主城后 24 小时内不能再次更换（冷却未结束，见 retryAfterSeconds）',
  CAPITAL_SWAP_UNDER_ATTACK: '有他人玩家的出征正奔向你的城或野地，暂不能设为主城（等来袭结束后再试）',
  CAPITAL_SWAP_DURABILITY_LOW: '目标分城城防值未满 100，被打残的城不能设为主城（等城防回满后再试）',
  BRANCH_LIMIT_EXCEEDED: '换完后分城数将超过新主城的分城上限（该错误码已随分城上限取消停用，v143）',
  FIXED_CITY_RENAME: '固定城保留历史名称与编号，不能改名',
  CARGO_OVER_CAPACITY: '运输货物总量超过所派部队的负重，请减少货物或多派部队（民夫负重最高）',
  TECH_LEVEL_MAX: '该科技已满级',
  RESEARCH_IN_PROGRESS: '已有进行中的研究，同一时间只能研究一项（可等待完成或取消）',
  ACADEMY_TOO_LOW: '发起研究的城书院等级不足：第 N 级科技要求书院 ≥ N 级（未建书院按 0 级）',
  RESEARCH_NOT_CANCELLABLE: '没有可取消的研究（不存在、不属于本账号或已完成）',
  DEPLOY_LIMIT: '校场等级不足，不能再派出部队（本城同时在外的部队数已达上限：上限 = max(1, min(校场等级, 官府等级)) × 5，升级校场或官府可提高）',
  MOVING_TARGET_GONE: '该移动目标不存在、已被击败或已过时消失',
  TAVERN_NOT_BUILT: '该城尚未建造酒馆，无法招募武将',
  HERO_CANDIDATE_GONE: '该候选武将不存在或已被刷新掉，请重新查看酒馆候选',
  HERO_CAP_REACHED: '普通武将数量已达上限（上限 = ⌈酒馆最高等级 ÷ 2⌉ + 1），升级酒馆或先解雇',
  HERO_NOT_FOUND: '该武将不存在或不属于本账号',
  HERO_BUSY: '该武将正在随队出征（含返程），不能出征 / 解雇 / 任命城守',
  HERO_WOUNDED: '该武将重伤未愈，不能出征',
  HERO_ARREARS: '该武将欠饷中（主城金币不足以支付俸禄），补足金币后自动恢复',
  HERO_CAPTURED: '该武将被俘囚禁中，不能出征 / 侦察 / 任城守 / 历练 / 赏赐 / 解雇 / 加点 / 洗点 / 施计，需主人赎回',
  HERO_NOT_CAPTURED: '该武将未被俘（或囚禁已到期），不能赎回',
  GUARD_ASSIGN_DENIED: '城守不能同时出征；城守只能任命未随行出征的本账号武将',
  HERO_TRAINING: '该武将正在历练中，不能出征 / 任城守 / 解雇 / 加点 / 洗点 / 再次历练（赏赐不受限）',
  HERO_POINTS_INSUFFICIENT: '自由点数不足（附 freePoints），先升级获得更多点数',
  HERO_NOTHING_TO_RESET: '该武将没有已分配的点数可洗，无需洗点',
  HERO_DAILY_LIMIT: '今日次数已用完（附 limit），按游戏日（东八区自然日）零点重置',
  HERO_NOT_UNLOCKED: '尚未获得该在野名将的结交资格（需先打赢其所在野地的原住守军）',
  HERO_FRIENDSHIP_LIMIT: '同时结交的在野名将已达上限 2 名（好感满 100 或被他人招揽的不计入）',
  HERO_FAVOR_INSUFFICIENT: '好感度未满 100，不能招揽（附 favor）',
  HERO_FAVOR_FULL: '好感度已满 100，直接招揽即可，无需再结交',
  FAMOUS_CLAIMED: '本账号已经拥有该名将（同一账号不能有两个）',
  HERO_CLAIM_NOT_FOUND: '没有找到该名将的待领取资格（可能已领取或不属于本账号）',
  HERO_CLAIM_EXPIRED: '该名将待领取资格已过季失效，不能跨季领取',
  FAMOUS_HERO_RESERVED: '该全服唯一名将已被其他账号预留，不能领取',
  FAMOUS_HERO_CAP_REACHED: '名将已达上限 3 名：请先解雇一名名将腾出名额，再手动领取（待领取资格保留）',
  NEWBIE_PROTECTED: '目标玩家处于新手保护期（注册后 3 天或任一城官府升到 8 级，先到为准），不能被侦察 / 攻击；data.until / retryAfterSeconds 为截止时刻与剩余秒数',
  TARGET_IN_TRUCE: '目标处于免战期（被打后免战或主动免战），玩家与 NPC 都不能再攻击；data.until / retryAfterSeconds 为截止时刻与剩余秒数',
  SELF_TRUCE_ACTIVE: '自己的主动免战生效中，不能出兵攻打玩家（打野地 / NPC 不受影响）；data.until / retryAfterSeconds 为截止时刻与剩余秒数',
  TRUCE_ALREADY_ACTIVE: '主动免战已在生效中，无需重复开启；data.until 为截止时刻',
  ITEM_TRUCE_ACTIVE: '当前已有生效中的免战（被动免战、免费主动免战或道具免战），无法开启新的免战；data.until 为截止时刻',
  ITEM_TRUCE_COOLDOWN: '免战牌处于账号共享冷却中（使用后 24 小时基准随缩放）；data.nextAvailableAt 为下次可用时刻',
  ITEM_TRUCE_INCOMING: '该城正有其他玩家的进攻或侦察部队在途，暂时不能使用免战牌',
  ITEM_TRUCE_DURABILITY: '分城城防值未满 100，暂时不能使用免战牌；data.durability 为当前城防值',
  ITEM_TRUCE_NOT_ACTIVE: '该城池没有生效中的道具免战可解除',
  HARVEST_ORDER_DAILY_LIMIT: '今日丰收令使用次数已达上限（每账号每日 10 张）',
  HARVEST_ORDER_TARGET_INVALID: '丰收令目标无效：请选择自己的一座城或自己已占领的一块野地',
  TRANSFER_NOT_FIXED_CITY: '仅限本季登记清单中的固定城可发起联盟转让（主城、普通分城、旧名城不可转让）',
  TRANSFER_NOT_SAME_ALLIANCE: '转让双方不在同一联盟',
  TRANSFER_ALLY_TOO_SHORT: '双方处于同一联盟未满 24 小时，暂不可转让',
  TRANSFER_COOLDOWN: '该固定城距离上次成功转让未满 48 小时，冷却中',
  TRANSFER_EXISTS: '该固定城已有一条待处理的转让申请',
  TRANSFER_NOT_FOUND: '转让申请不存在或已处理',
  TRANSFER_EXPIRED: '转让申请已超过 24 小时有效期，请重新发起',
  TRANSFER_TARGET_GOV_LOW: '接收方主城官府等级不足 3 级，不满足固定城占城条件',
  TRANSFER_DURABILITY_LOW: '该固定城城防值未满 100，暂不可转让',
  TRANSFER_UNDER_ATTACK: '该城正有敌方部队/侦察在途、NPC 袭击或势力围攻进行中，暂不可转让',
  TRANSFER_IN_TRUCE: '该城或原主处于免战期中，暂不可转让',
  TRANSFER_FORBIDDEN: '无权操作该转让申请（仅发起方可撤回，仅接收方可确认/拒绝）',
  RALLY_NOT_FOUND: '联盟集结不存在、已结束或不属于当前联盟',
  RALLY_LIMIT: '当前联盟进行中的集结已达上限（最多 2 个）',
  RALLY_FULL: '该集结已达上限（最多 5 支队伍）',
  RALLY_ALREADY_JOINED: '你已在该集结中出兵，每人每场限 1 支',
  RALLY_NOT_JOINED: '目标成员未加入该集结',
  RALLY_INVALID_STATUS: '集结当前状态不允许该操作',
  RALLY_EMPTY: '发起总攻时至少需要 1 支参战队伍',
  RALLY_NO_ARRIVED_MEMBERS: '当前所有参战队伍均仍在赶往集合点，请至少等待 1 支队伍到位后再发起总攻',
  RALLY_TARGET_INVALID: '该目标不可发起联盟集结（仅开放他人分城、NPC 城与势力老巢，拒绝主城与野地）',
  RALLY_FORBIDDEN: '权限不足（仅盟主/副盟主可管理集结，且仅发起人可带将参战）',
  HELP_NOT_FOUND: '资源求助单不存在，或不属于本联盟',
  HELP_REQUEST_EXISTS: '每人同时最多存在 1 条进行中的资源求助',
  HELP_COOLDOWN: '发起资源求助仍在 4 小时冷却期内（现实时间）',
  HELP_DAILY_LIMIT: '求助数量超过今日剩余受助上限（北京日 0 点重置）',
  HELP_SINGLE_LIMIT: '求助数量超过主城官府等级对应的单次受助上限',
  HELP_EXPIRED: '该求助单已超过 12 小时有效期并自动关闭',
  HELP_INVALID_STATUS: '求助单当前状态不允许该操作',
  HELP_SELF_DONATE: '不能捐助自己发起的资源求助',
  HELP_GOVERNMENT_TOO_LOW: '捐助方主城官府等级不足（需 ≥ 6 级）',
  HELP_JOIN_TIME_TOO_SHORT: '捐助方入盟时长未满 24 小时（现实时间）',
  HELP_AMOUNT_EXCEEDS_REMAINING: '捐助数量超过求助单当前剩余缺口',
  TRUCE_WEEKLY_USED: '本周的主动免战已用过（每周一次免费）；data.nextAvailableAt / retryAfterSeconds 为下次可开启时刻与剩余秒数',
  TRUCE_NOT_ACTIVE: '没有生效中的主动免战，无需解除',
  PASSIVE_TRUCE_NOT_CANCELLABLE: '城池处于被动免战（被攻破 / 被抢后的保护）中，不能主动解除；data.until / retryAfterSeconds 为截止时刻与剩余秒数',
  TRAINING_NOT_CANCELLABLE: '没有可取消的历练：武将未在历练中、历练已到点结算或不属于本账号',
  TILE_PROTECTED: '该野地刚换主人，处于保护期（被抢占后 1 小时基准随缩放），期间玩家与 NPC 都不能再抢；data.until / retryAfterSeconds 为截止时刻与剩余秒数',
  WX_TICKET_INVALID: '二维码不存在、已过期或已被使用，请在网页上刷新二维码',
  WX_CODE_INVALID: '微信登录凭证无效或已过期，请重新扫码',
  WX_ALREADY_BOUND: '该微信已绑定其他账号，或当前账号已绑定了别的微信',
  WX_UNAVAILABLE: '微信扫码登录暂不可用',
  GOOGLE_UNAVAILABLE: 'Google 登录暂不可用（未配置或连不上 Google）',
  GOOGLE_CREDENTIAL_INVALID: 'Google 登录凭证无效或已过期，请重新登录',
  GOOGLE_ALREADY_BOUND: '该 Google 账号已绑定其他账号，或当前账号已绑定了别的 Google 账号',
  GITHUB_UNAVAILABLE: 'GitHub 登录暂不可用（未配置或连不上 GitHub）',
  OAUTH_CODE_INVALID: '登录码无效或已过期，请重新发起登录',
  GITHUB_ALREADY_BOUND: '该 GitHub 账号已绑定其他账号，或当前账号已绑定了别的 GitHub 账号',
  LINUXDO_UNAVAILABLE: 'Linux.do 登录暂不可用',
  LINUXDO_ALREADY_BOUND: '该 Linux.do 账号已绑定其他账号，或当前账号已绑定了别的 Linux.do 账号',
  MAPP_UNAVAILABLE: '微应用服务未开启或当前连接非微应用环境',
  MAPP_TRUST_LEVEL_LOW: '论坛信任等级不足，暂无法进入游戏',
  MAPP_TOKEN_INVALID: '微应用令牌无效或已过期，请重新进入应用',
  RATE_LIMITED: '请求过于频繁，请稍后再试',
  CHAT_GOVERNMENT_TOO_LOW: '主城官府需达到 3 级才能在世界频道发言',
  CHAT_MUTED: '账号已被禁言，暂时不能发言',
  CHAT_BLOCKED: '对方已屏蔽你，无法发送私聊',
  CHAT_RATE_LIMITED: '发言太快了，请稍后再发',
  NICKNAME_TAKEN: '这个昵称已经被别人用了，换一个试试',
  ARENA_NOT_JOINED: '还没进竞技场：先保存一个至少有 1 名武将的阵容',
  ARENA_TARGET_INVALID: '这个对手现在不能挑战（名次已变化：必须比你靠前且差距不超过 10 名），请刷新对手列表',
  ARENA_NO_CHALLENGES: '今天的竞技场挑战次数用完了，等下个竞技日再来',
  ARENA_TARGET_BUSY: '这个对手今天被挑战的次数已达上限，换一个或明天再来',
  ARENA_PAIR_COOLDOWN: '刚挑战过这位对手，冷却中，稍后再试',
  STAR_TOWER_CLEARED: '将星塔已经全部通关，没有可挑战的层了',
  STAR_TOWER_NO_CITY: '还没有城池，先建城再来挑战将星塔',
  STAR_TOWER_NO_LINEUP: '阵容里还没有武将：先在竞技场阵容里排上至少 1 名武将',
  ALLIANCE_NAME_INVALID: '联盟名不合法：需 2–8 个字，不能含空格或屏蔽词',
  ALLIANCE_NAME_TAKEN: '这个联盟名已经被占用了',
  ALLIANCE_GOVERNMENT_TOO_LOW: '创建联盟需要主城官府达到 5 级',
  ALLIANCE_ALREADY_IN: '你已经在一个联盟里了（或对方已经加入了联盟）',
  ALLIANCE_NOT_IN: '你还不在任何联盟里',
  ALLIANCE_NOT_FOUND: '联盟、申请、邀请或成员不存在（可能已过期或被撤销）',
  ALLIANCE_COOLDOWN: '刚退出 / 被踢 / 解散过联盟，冷却期内不能创建也不能加入联盟',
  ALLIANCE_FULL: '联盟成员已满（待处理的邀请也占名额）',
  ALLIANCE_FORBIDDEN: '你的联盟职位没有这个权限，或者不能对该职位的成员做这个操作',
  ALLIANCE_ROLE_FULL: '副盟主人数已达上限',
  ALLIANCE_LEADER_MUST_TRANSFER: '盟主在联盟里还有其他成员时不能直接退出，请先转让盟主或解散联盟',
  ALLIANCE_REQUEST_EXISTS: '你已经有一条待处理的入盟申请，请先撤回再申请别的联盟',
  ALLIANCE_MARK_LIMIT: '联盟的地图标记已达上限（20 个），等有标记到期或被删除后再打',
  ALLIANCE_MARK_EXISTS: '这个格子已经有联盟标记了',
  LUOYANG_CLOSED: '洛阳只在每周六 21:00–23:00（北京时间）开放攻打',
  DECREE_NOT_HOLDER: '只有洛阳之主的盟主可以发布政令',
  DECREE_COOLDOWN: '政令每 7 天只能发布一次',
  MARKET_LOCKED: '交易所需要主城官府达到 5 级，且不在新手保护期',
  PRICE_OUT_OF_RANGE: '单价超出允许范围（资源之间 0.5–2，收金币 0.125–0.5）',
  ORDER_LIMIT: '同时挂单已达 5 张，先撤单或等成交',
  DAILY_TRADE_LIMIT: '今日成交额度不足（按主城官府等级与全局缩放计算，买卖合计）',
  ORDER_NOT_FOUND: '挂单不存在、已售罄、已过期或不属于你',
  MARKET_ALLY_ONLY: '这张挂单只卖给盟友（同联盟成员）',
  ORDER_NOT_CANCELLABLE: '挂单已售罄 / 已过期，无法撤回',
  DIPLOMACY_LIMIT: '友盟 / 敌对数量已达上限（友盟 2 个、敌对 5 个）',
  DIPLOMACY_COOLDOWN: '刚解除友好，冷却期内不能再次结好（72 小时）',
  DIPLOMACY_EXISTS: '与目标联盟已经是该关系，或已有待处理的邀请',
  DIPLOMACY_INVITE_NOT_FOUND: '友好邀请不存在、已过期或已处理',
  ALLY_NOT_ATTACKABLE: '盟友不可攻击：同一联盟的成员之间不能掠夺、抢野地、占领分城或侦察',
  WALL_NOT_BUILT: '城墙尚未建造，器械只能囤在城墙里（先建城墙再打造陷阱 / 拒马 / 滚木 / 擂石）',
  DEFENSE_STOCK_FULL: '器械库存已达上限（城墙等级 × 60，四种器械共用），先把库存用在守城或升级城墙',
  DEFENSE_QUEUE_FULL: '打造队列已满（1 条在造 + 2 条排队），请等待队首完成',
  DEFENSE_NOT_CANCELLABLE: '打造任务不存在、不属于本账号或已完成 / 已取消，无法取消',
  ASSIST_NOT_ALLY: '协防只能派到盟友的城池：目标与你不在同一个联盟',
  ASSIST_LIMIT: '该城已接收 5 支协防部队，或者你已有一支部队在那里（同一账号对同一座城最多 1 支；在途部队也计算在内）',
  ASSIST_NOT_FOUND: '协防部队不存在、已经返回，或不属于你',
  BATTLEFIELD_GOVERNMENT_TOO_LOW: '报名剧本战场需要主城官府达到 5 级',
  BATTLEFIELD_SIGNUP_CLOSED: '剧本战场当前不在报名期（报名为北京时间每周二 20:00 至周三 20:00）',
  BATTLEFIELD_ALREADY_JOINED: '你已经在剧本战场报过名了',
  BATTLEFIELD_NOT_JOINED: '你还没有报名剧本战场',
  BATTLEFIELD_CAMP_FULL: '该阵营报名人数已明显多于对方，暂停报名；请选另一方',
  BATTLEFIELD_ENTRY_CLOSED: '战场已开战，不能再带部队入场',
  BATTLEFIELD_ALREADY_ENTERED: '本场已经带过部队入场，不能再追加兵力',
  BATTLEFIELD_POPULATION_LIMIT: '带入战场的部队人口超过 3000',
  BATTLEFIELD_SQUAD_LIMIT: '每人最多拆成 3 支队伍',
  BATTLEFIELD_SQUAD_NOT_FOUND: '队伍不存在、已阵亡或不属于你',
  BATTLEFIELD_SQUAD_BUSY: '队伍正在行军，等到达后再下命令',
  BATTLEFIELD_UNREACHABLE: '目标不可达：河只能从 3 处渡口通过，或坐标超出 30×30 战场',
  BATTLEFIELD_NOT_ACTIVE: '剧本战场不在进行中',
  BATTLEFIELD_SHOP_LIMIT: '本场该商品已达到限购数量',
  BATTLEFIELD_MERIT_INSUFFICIENT: '战场军功不足（军功跨场累积、换季清零）',
  BATTLEFIELD_TARGET_INVALID: '请给出目标坐标或据点 id（二者都缺或对不上）',
  BATTLEFIELD_STRONGHOLD_LOCKED: '这座关卡还没打下，前一关占领后才能攻打',
  BATTLEFIELD_WIND_MISMATCH: '当前风向不是东南风，火攻不能用',
  BATTLEFIELD_FIRE_COOLDOWN: '该据点刚被火攻过，每 2 小时只能火攻一次',
  BATTLEFIELD_CHAIN_ACTIVE: '该据点的连锁战船还在生效，不能重复连锁',
  BATTLEFIELD_SKILL_UNAVAILABLE: '本场剧本没有这个技能，或阵营不对（火攻须孙刘方，连锁须曹方）',
  BATTLEFIELD_NOT_ENTERED: '还没有带兵入场，不能使用战场技能',
  NOBILITY_TOO_LOW: '爵位不足：占领名城需要「大夫」及以上爵位',
  NOBILITY_SALARY_CLAIMED: '今日俸禄已经领过了（北京时间每天 0 点重置）',
  NOBILITY_SALARY_NONE: '平民没有俸禄：累计声望升爵后才有',
  HERO_STRATAGEM_COOLDOWN: '这名武将刚施过计，需等冷却结束（施计后 1 小时）',
  HERO_NOT_AVAILABLE: '武将不在家：历练中 / 重伤中 / 随队出征中不能施计',
  TARGET_PROTECTED: '目标处于新手保护或免战期，不能对其施进攻类计谋',
  TRUCE_ACTIVE: '你正在主动免战中，不能施进攻类计谋（免战期间不能攻击玩家）',
  ALLY_TARGET: '目标是同盟或友盟成员，不能对其施进攻类计谋',
  INVALID_TARGET: '施计目标不合法：请选择自己的城、敌方玩家的城，或符合条件的部队',
  STRATAGEM_TOKEN_SHORT: '计谋令不足：请用战场军功到战场商店兑换',
  STRATAGEM_TOKEN_FULL: '该类计谋令已达到持有上限（换季后与军功一起清零）',
  CITY_AMBUSHED: '这座城中了十面埋伏，暂时不能派出任何部队',
  INSUFFICIENT_GIFT: '礼金不足（每个赛季发 1000，换季清零）',
  INSUFFICIENT_ITEM: '道具数量不足',
  ITEM_STACK_FULL: '该道具已达堆叠上限，不能再买这么多',
  ITEM_PRICE_CHANGED: '道具单价已变化，请刷新后重新确认',
  ITEM_NOT_USABLE: '这个道具不能直接使用',
  ADVISOR_ORDER_MAX_DURATION: '幕僚令已达上限（Agent 连接总数最多 10 条）或当前不在可生效的赛季内，无法使用（不消耗道具）',
  TRADE_PERMIT_ACTIVE: '本赛季通商令已生效，不可叠加',
  TRADE_PERMIT_NO_SEASON: '当前无进行中赛季或本赛季已结束，无法使用通商令（不消耗道具）',
  ARTISAN_ORDER_TARGET_INVALID: '能工巧匠令只能用于自己主城 / 分城正在施工的农田、伐木场、采石场、铁矿或官府（目标不存在、不属于你、城池不匹配或建筑类型不符）',
  ARTISAN_ORDER_TARGET_NOT_ACTIVE: '该建造任务当前不在施工中（仅排队、已完成 / 已取消或已到完工时刻），不能使用能工巧匠令',
  ARTISAN_ORDER_DAILY_LIMIT: '今日能工巧匠令使用次数已达上限（每账号每游戏日 10 张，未消耗道具）',
  MOVE_CITY_FAMOUS: '名城不能迁移',
  MOVE_CITY_FIXED: '固定城不能迁移（名称、编号与坐标本季固定不变）',
  MOVE_CITY_ARMY_OUTSIDE: '本城有部队在外，不能迁移',
  MOVE_CITY_HAS_ALLY_FORCE: '本城有盟友驻军协防，请先请对方召回后再迁移',
  MOVE_CITY_IN_BATTLE: '本城或名下野地正在战乱中，不能迁移',
  MOVE_CITY_TILE_INVALID: '目标不是可迁入的空野地',
  MOVE_CITY_TILE_TAKEN: '目标地块刚被占用，请重新选择',
  MOVE_CITY_TOO_CLOSE: '离其他玩家城池太近（需至少间隔 3 格）',
  MOVE_CITY_NO_SPACE: '世界中已没有可迁入的空野地',
  MOVE_CITY_ATTACK_LOCK: '这座城仍在指定坐标迁城限制期，当前行动受限。可出征或侦察无主普通野地、普通 NPC 城及未灭亡的势力老巢，也可截击 NPC 运粮商队和流寇',
  ANNOUNCEMENT_NOT_FOUND: '公告不存在、已撤回或尚未生效',
  MAINTENANCE: '服务器正在换季维护，请稍后再试',
  // AGENT_TOKEN_LIMIT（v43 多令牌上限）已随 v46 移除
  INTERNAL: '服务端内部错误',
};

// 连接可并发处理多帧，快照只随当前请求传播，不能存到连接上。
export const requestRateLimit = new AsyncLocalStorage<ResponseFrame['rateLimit']>();

function sendResponse(registry: ConnectionRegistry, conn: ConnInfo, frame: ResponseFrame): void {
  const info = requestRateLimit.getStore();
  if (info) frame.rateLimit = info;
  noteResponse(frame);
  registry.send(conn, frame);
}

export function respondOk(
  registry: ConnectionRegistry,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown>,
): void {
  const frame: ResponseFrame = { op, ok: true, data };
  if (seq !== undefined) {
    frame.seq = seq;
  }
  sendResponse(registry, conn, frame);
}

export function respondError(
  registry: ConnectionRegistry,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  code: ErrorCodeType,
  data?: Record<string, unknown>,
  message?: string,
): void {
  const frame: ResponseFrame = {
    op,
    ok: false,
    error: { code, message: message ?? ERROR_MESSAGES[code] ?? code },
  };
  if (seq !== undefined) {
    frame.seq = seq;
  }
  if (data) {
    frame.data = data;
  }
  logLoginFailed(conn, op, code);
  sendResponse(registry, conn, frame);
}

export function readString(data: Record<string, unknown> | undefined, key: string): string | null {
  const value = data?.[key];
  return typeof value === 'string' ? value : null;
}

export function readIntInRange(
  data: Record<string, unknown> | undefined,
  key: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const value = data?.[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return fallback;
  }
  return value;
}

/** 分页条数（文档声明「可选，min..max」）：缺省取 fallback；给了但越界或非整数返回 null，由调用方回 INVALID_PARAMS */
export function readLimitOrNull(
  data: Record<string, unknown> | undefined,
  key: string,
  min: number,
  max: number,
  fallback: number,
): number | null {
  const value = data?.[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

// sinceId / beforeId 的有效下界是 0（0 表示「从头开始」游标），因此这里只拒绝负数。
export function readOptionalNonNegativeInt(
  data: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = data?.[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return undefined;
  }
  return value;
}
