// 协议号、消息帧与错误码的唯一出处（API、Worker 与前端共用）。
// 协议的对外文档由 protocol-doc*.ts 清单生成（npm run gen:api-doc → docs/agent-api.*，
// 漂移检查 npm run check:api-doc）；调整协议时必须同步更新清单并重新生成。
// backend/README.md 的协议表已由生成文档取代；scripts/smoke.ts 按生成文档编写。
// 协议版本与变更历史（v2..v16）见 protocol-version.ts。
export { PROTOCOL_VERSION } from './protocol-version';
// 类型只 import（运行时擦除）：本文件的同名类型定义拆在 protocol-agent.ts，
// 经下方 export type 再导出供外部使用，本文件内部引用也需要这个名字
import type { EventView } from './protocol-city';

/** 客户端请求与服务端推送的协议号 */
export const Op = {
  /** C→S 登录（未登录连接仅允许此协议；支持密码与会话令牌两种方式） */
  LOGIN: 1,
  /** C→S 登出：吊销本连接登录所用的会话令牌，服务端随后关闭连接 */
  LOGOUT: 2,
  /** C→S 查询当前城池状态 */
  GET_STATE: 10,
  /** C→S 查询历史事件 */
  GET_EVENTS: 11,
  /** C→S 查询 Agent 连接与操作信息 */
  GET_AGENT_INFO: 12,
  /** C→S 发起建筑建造（data.kind 指定建筑类型）；v3 起为四种资源建筑的统一入口 */
  BUILD: 21,
  /** C→S 发起建筑升级（data.kind 指定建筑类型，升到下一等级；v5，与建造共用队列） */
  UPGRADE: 22,
  /** C→S 取消建造队列中的条目（data.buildId；v7 排队可取消，v71 起建造中也可取消；全额返还已扣成本，连升只退未完成级） */
  CANCEL_BUILD: 24,
  /** C→S 城池改名（data.name；v7） */
  RENAME_CITY: 25,
  /** C→S 一键重置账号数据（data.confirm=true；v9，全部游戏数据回到开号初始状态） */
  RESET_ACCOUNT: 26,
  /** C→S Agent 上报计划（data.nextAction / data.overallPlan；v10，仅 Agent 连接） */
  AGENT_REPORT_PLAN: 27,
  /** C→S 发起征兵（data.troop 兵种 + data.count 数量；v11，军营等级解锁兵种） */
  RECRUIT: 28,
  /** C→S 取消征兵队列中的排队条目（data.recruitId；v11，全额返还资源与人口） */
  CANCEL_RECRUIT: 29,
  /** C→S 查询世界地图窗口（data.x/y/w/h 可选；v12，缺省以主城为中心 10×10） */
  GET_WORLD_MAP: 30,
  /** C→S 查询地块详情（data.x + data.y；v12，野地 / NPC 城池 / 城池） */
  GET_TILE: 31,
  /** 同 GET_WORLD_MAP 视野的离散坐标批量查询（v137，AISLG-307） */
  GET_TILES: 160,
  /** C→S 查询账号内多城经营状态（v149，AISLG-328；可选 cityIds 1..100，缺省返回全部城） */
  GET_CITIES_STATE: 161,
  /** C→S 从主城出征（data.x/y 目标 + data.troops 按兵种数量；v16 新增可选 data.task plunder/occupy，缺省 plunder；目标为本账号分城时为调兵） */
  MARCH: 32,
  /** C→S 撤回占领野地的驻军（data.x + data.y；v12，撤回即放弃占领） */
  RECALL_GARRISON: 33,
  /** C→S 斥候侦察目标地块（data.x/y + data.count；v13，到达产出情报快照并返程） */
  SCOUT: 34,
  /** C→S 撤回行军途中的部队（data.marchId；v13，原地折返、按已走时长返程） */
  RECALL_MARCH: 35,
  /** C→S 查询战斗战报（data.limit / beforeId；v13） */
  GET_BATTLE_REPORTS: 36,
  /** C→S 集市兑换（data.resource 四选一 + data.amount；v22，AISLG-42：按固定汇率把资源换成金币） */
  EXCHANGE: 37,
  // SET_AGENT_DIRECTIVE（op 38，作战方针）已随 v49 移除：玩家改与自己的 Agent 直接讨论，
  // 不再经游戏设置方针。老客户端发该号会收到 UNKNOWN_OP。
  /** C→S Agent 写回战报点评（data.reportId + data.text；v23，AISLG-53，仅 Agent 连接） */
  AGENT_COMMENT_REPORT: 39,
  /** C→S Agent 写离线日报（data.text；v23，AISLG-54，仅 Agent 连接） */
  AGENT_DAILY_REPORT: 40,
  /** C→S 查询离线日报（v23，AISLG-54：离线时长、离线期间收获/损失汇总与 Agent 最近日报） */
  GET_OFFLINE_REPORT: 41,
  /** C→S 查询全服播报（v23，AISLG-60：最近的大事列表，新→旧） */
  GET_SERVER_BROADCASTS: 42,
  /** C→S 查询全服排行榜（v23，AISLG-61：三榜快照，前 50 名 + 我的名次） */
  GET_LEADERBOARD: 43,
  /** C→S 查询科技状态（v27 AISLG-77；v72 AISLG-192 起 16 项：等级 / 下一级成本与耗时 / 进行中的研究） */
  GET_TECHS: 44,
  /** C→S 发起科技研究（v27，AISLG-77：data.tech；账号同一时间只研究一项，需书院） */
  RESEARCH_TECH: 45,
  /** C→S 取消进行中的研究（v27，AISLG-77：全额返还） */
  CANCEL_RESEARCH: 46,
  /** C→S 查询移动目标（v28，AISLG-78：流寇与运粮商队的当前位置、公开路线与时刻表） */
  GET_MOVING_TARGETS: 47,
  /** C→S 查询黄巾之乱（v29，AISLG-76：事件进度 / 营地与老巢 / 我的贡献与名次 / 贡献榜） */
  GET_YELLOW_TURBAN: 48,
  /** C→S 查询武将（v36，AISLG-114/115/116：账号武将 / 酒馆候选 / 上限 / 名将归属） */
  GET_HEROES: 49,
  /** C→S 酒馆招募武将（v36，AISLG-114：data.candidateId，金币从酒馆所在城扣除） */
  RECRUIT_HERO: 50,
  /** C→S 解雇武将（v36，AISLG-114：data.heroId；名将解雇后回到全服可获得状态） */
  DISMISS_HERO: 51,
  /** C→S 任命 / 撤换城守（v36，AISLG-115：data.heroId，null 撤任；守城加成 + 产量加成） */
  ASSIGN_HERO: 52,
  /** C→S 开启主动免战（v38，AISLG-122：无参数；每周一次免费、12 小时，期内别人打不了他、他也不能出兵打玩家） */
  TRUCE: 53,
  /** C→S 生成微信扫码二维码（v43：data.purpose = login | bind；login 登录前即可发，bind 需玩家登录；仅供网页） */
  WX_QR_CREATE: 54,
  /** C→S 微信小游戏扫码上报（v43：data.ticket + data.code；登录前即可发，仅供微信小游戏） */
  WX_SCAN: 55,
  /** C→S 微信小游戏确认登录 / 绑定（v43：data.ticket；只接受扫码的那条连接，仅供微信小游戏） */
  WX_CONFIRM: 56,
  /** C→S 微信小游戏取消登录 / 绑定（v43：data.ticket；只接受扫码的那条连接，仅供微信小游戏） */
  WX_CANCEL: 57,
  // 58 / 59（v43 的 ISSUE_AGENT_TOKEN / REVOKE_AGENT_TOKEN）已随 v46 移除：Agent 接入改为
  // 每账号一个永久令牌（GET_AGENT_TOKEN / RESET_AGENT_TOKEN，op 64 / 65）。
  /** C→S 用 Google ID Token 换会话令牌（v44：data.credential；登录前可发，仅供网页；第一次自动建号） */
  GOOGLE_LOGIN: 60,
  /** C→S 给当前账号绑定 Google（v44：data.credential；仅玩家连接，仅供网页） */
  GOOGLE_BIND: 61,
  /** C→S 发起 GitHub 授权（v45：data.purpose = login | bind；login 登录前可发，返回 GitHub 授权地址由网页整页跳转） */
  GITHUB_AUTH_START: 62,
  /** C→S 用一次性登录码换会话令牌（v45：data.code；登录前可发，OAuth 回跳进页面时使用） */
  OAUTH_REDEEM: 63,
  /** C→S 查看本账号的永久 Agent 令牌（v46：无参数；仅玩家连接，没有时自动补生成，响应带令牌原文） */
  GET_AGENT_TOKEN: 64,
  /** C→S 重置永久 Agent 令牌（v46：无参数；仅玩家连接，旧令牌立即失效、用它在线的连接被断开） */
  RESET_AGENT_TOKEN: 65,
  /** C→S 聊天：查询世界频道或与某玩家的私聊消息（v51，仅玩家连接） */
  CHAT_HISTORY: 66,
  /** C→S 聊天：发送文字（表情写在文字里）/ 卡片（v51，仅玩家连接；世界频道需主城官府 ≥ 3 级） */
  CHAT_SEND: 67,
  /** C→S 聊天：私聊会话列表、未读数与屏蔽名单（v51，仅玩家连接） */
  CHAT_CONVERSATIONS: 68,
  /** C→S 聊天：把与某玩家的私聊标记为已读（v51，仅玩家连接） */
  CHAT_READ: 69,
  /** C→S 聊天：屏蔽 / 取消屏蔽某个玩家（v51，仅玩家连接） */
  CHAT_BLOCK: 70,
  /** C→S 聊天：打开一条战报卡片的详情（v51，仅玩家连接） */
  CHAT_REPORT_DETAIL: 71,
  /** C→S 修改账号昵称（data.nickname；v52，仅玩家连接；昵称即账号 username，全服唯一，重名返回 NICKNAME_TAKEN） */
  SET_NICKNAME: 72,
  /** C→S 查询竞技场（v53，AISLG-145：我的名次 / 阵容 / 今日次数 / 可挑战对手 / 榜单前 100 / 规则常量） */
  GET_ARENA: 73,
  /** C→S 保存竞技场阵容（v53，AISLG-145：data.heroIds 三个号位，空位 null；第一次保存即入榜，排在最后一名） */
  SET_ARENA_LINEUP: 74,
  /** C→S 发起竞技挑战（v53，AISLG-145：data.entryId；三局两胜，赢了与对手互换名次，当场算完） */
  ARENA_CHALLENGE: 75,
  /** C→S 查询竞技场战报（v53，AISLG-145：我挑战过的和挑战过我的，保留 7 天） */
  GET_ARENA_REPORTS: 76,
  /** C→S 分配自由点数（v54，AISLG-144：data.heroId + lead / force / wit 各为非负整数，合计 ≥ 1；仅在家武将） */
  ALLOCATE_HERO_POINTS: 77,
  /** C→S 洗点（v54，AISLG-144：data.heroId；已分配点数全部退回，花金币 = 等级 × 1000，每日 1 次） */
  RESET_HERO_POINTS: 78,
  /** C→S 派武将历练（v54，AISLG-144：data.heroId + tier 1/2/3 = 1/4/12 小时基准，到点经验自动到账） */
  TRAIN_HERO: 79,
  /** C→S 赏赐武将（v54，AISLG-144：data.heroId；花 1000 金币 → 100 经验，每日 3 次） */
  GIFT_HERO: 80,
  /** C→S 结交在野名将（v54，AISLG-144：data.heroName；需结交资格，花 500 × 野地等级金币，好感 +10，每日 5 次） */
  BEFRIEND_HERO: 81,
  /** C→S 招揽在野名将（v54，AISLG-144：data.heroName；好感满 100 才能招揽；v104 AISLG-245 起每账号各一份） */
  RECRUIT_FAMOUS_HERO: 82,
  /** C→S 查询任务与签到状态（v56，AISLG-200：今日日常任务进度 / 领取状态 + 签到状态） */
  GET_DAILY: 86,
  /** C→S 领取日常任务奖励（data.taskId；v56，任务已完成且未领取时成功；重复领取/未完成返回 INVALID_PARAMS） */
  CLAIM_DAILY: 87,
  /** C→S 查询签到状态（v56，AISLG-200；GET_DAILY 已含签到状态，本协议单独提供） */
  GET_SIGNIN: 88,
  /** C→S 每日签到（v56，AISLG-200：每天一次，连续签到 7 天一轮循环；当日重复签到返回 INVALID_PARAMS） */
  SIGNIN: 89,
  /** C→S 查询主线 / 支线任务与成就状态（v56，AISLG-200 二期） */
  GET_QUESTS: 90,
  /** C→S 领取任务 / 成就奖励（data.kind = main|side|achv，data.id；v56；未完成 / 重复领取返回 INVALID_PARAMS） */
  CLAIM_QUEST: 91,
  /** C→S 查询活动状态（v56，AISLG-200 三期：开服冲刺 + 每日活跃） */
  GET_ACTIVITIES: 92,
  /** C→S 领取活动奖励（data.id = 阶梯 id；v56；未达成 / 不在活动期 / 重复领取返回 INVALID_PARAMS） */
  CLAIM_ACTIVITY: 93,
  /** C→S 放弃分城（v57，AISLG-153：data.cityId 必填、data.confirm 必须为 true；主城不能放弃，城内资源与驻军作废，地块转回 NPC 城） */
  DISCARD_CITY: 94,
  /** C→S 查询世界小地图总览（v58，AISLG-160：全图城池点位 [x, y, side]，不含野地；玩家与 Agent 通用） */
  GET_MAP_OVERVIEW: 95,
  /** C→S 查询赛季（v65，AISLG-134：当前赛季 / 维护态 / 我的荣誉 / 是否已加入本赛季；维护期间仍可用） */
  GET_SEASON: 99,
  /** C→S 查询名人堂（v65，AISLG-134：某赛季各榜前列与模型榜，分页；缺省最近一个已结束赛季） */
  GET_HALL_OF_FAME: 100,
  /** C→S 创建联盟（v66，AISLG-181：data.name；官府 ≥ 5 级、扣 10 万金币；仅玩家连接） */
  CREATE_ALLIANCE: 101,
  /** C→S 查询联盟（v66，AISLG-181：缺省 = 我的联盟，含我的申请 / 邀请与（盟主 / 副盟主可见的）待审批申请；给 allianceId = 公开信息；玩家与 Agent 通用） */
  GET_ALLIANCE: 102,
  /** C→S 联盟列表（v66，AISLG-181：按成员数降序分页，申请入盟时选择用；玩家与 Agent 通用） */
  LIST_ALLIANCES: 103,
  /** C→S 申请加入联盟 / 撤回申请（v66，AISLG-181：仅玩家连接） */
  ALLIANCE_APPLY: 104,
  /** C→S 邀请玩家入盟 / 撤回邀请（v66，AISLG-181：盟主或副盟主；仅玩家连接） */
  ALLIANCE_INVITE: 105,
  /** C→S 答复申请或邀请（v66，AISLG-181：盟主 / 副盟主审批申请，或被邀请人接受 / 拒绝邀请；仅玩家连接） */
  ALLIANCE_RESPOND: 106,
  /** C→S 退出联盟（v66，AISLG-181：盟主在盟里还有别人时须先转让；只剩盟主一人时等于解散；仅玩家连接） */
  ALLIANCE_LEAVE: 107,
  /** C→S 解散联盟（v66，AISLG-181：仅盟主；仅玩家连接） */
  ALLIANCE_DISBAND: 108,
  /** C→S 踢出成员（v66，AISLG-181：立即生效；副盟主只能踢普通成员；仅玩家连接） */
  ALLIANCE_KICK: 109,
  /** C→S 任免副盟主 / 转让盟主（v66，AISLG-181：仅盟主；仅玩家连接） */
  ALLIANCE_SET_ROLE: 110,
  /** C→S 修改联盟公告（v66，AISLG-181：盟主或副盟主；仅玩家连接） */
  ALLIANCE_SET_NOTICE: 111,
  /** C→S 放置联盟地图标记（v69，AISLG-184：data.x / y / kind（rally 集结 / enemy 敌人 / resource 资源 / danger 危险）、可选 text；同联盟同格不可重复、最多 20 个，满了返回 ALLIANCE_MARK_LIMIT；玩家与 Agent 通用） */
  ALLIANCE_MARK_ADD: 112,
  /** C→S 删除联盟地图标记（v69，AISLG-184：data.id；成员只能删自己打的，盟主 / 副盟主可删任何人的（仅玩家连接）；玩家与 Agent 通用） */
  ALLIANCE_MARK_REMOVE: 113,
  /** C→S 查询本联盟的有效地图标记（v69，AISLG-184：玩家与 Agent 通用；没有联盟返回 ALLIANCE_NOT_IN） */
  GET_ALLIANCE_MARKS: 114,
  /** C→S 取消进行中的武将历练（v71，AISLG-190：data.heroId；武将立刻回家，不给经验，不返还任何东西） */
  CANCEL_TRAINING: 115,
  /** C→S 提前解除主动免战（v71，AISLG-190：无参数；解除后立即可被攻击、可出兵，本周免费次数不返还；被动免战不可解除） */
  CANCEL_TRUCE: 116,
  /** C→S 打造城防器械（v73，AISLG-193：data.kind + data.count，可选 cityId；陷阱 / 拒马 / 滚木 / 擂石，库存上限 = 城墙等级 × 60） */
  CRAFT_DEFENSE: 117,
  /** C→S 取消打造（v73，AISLG-193：data.craftId；排队中与打造中都可取消，成本全额返还，下一条立即开工） */
  CANCEL_DEFENSE_CRAFT: 118,
  /** C→S 召回 / 遣返协防部队（v74，AISLG-194：data.assistId；派出方随时召回，城主可遣返任意一支） */
  DISMISS_ASSIST: 119,
  /** C→S 查询剧本战场（v75，AISLG-198：当前 / 最近一场官渡、据点、我的队伍与军功、军功榜、商店） */
  GET_BATTLEFIELD: 120,
  /** C→S 报名剧本战场（v75：data.camp = yuan | cao；主城官府 ≥ 5，阵营人数失衡时人多一方暂停） */
  SIGNUP_BATTLEFIELD: 121,
  /** C→S 带部队入场（v75：data.troops；开战前，按人口最多 3000，从主城扣兵，每人一次） */
  ENTER_BATTLEFIELD: 122,
  /** C→S 拆队（v75：data.squadId + data.troops；每人最多 3 队） */
  SPLIT_BATTLEFIELD_SQUAD: 123,
  /** C→S 战场内行军 / 攻打据点（v75：data.squadId + 目标坐标或 strongholdId；每格 60 秒现实时间） */
  MARCH_BATTLEFIELD_SQUAD: 124,
  /** C→S 战场商店兑换（v75：data.item（+ hero_exp 时的 data.heroId）；军功跨场累积、每场限购） */
  BUY_BATTLEFIELD_ITEM: 125,
  /** C→S 查询声望与爵位、今日俸禄状态（v76，AISLG-197） */
  GET_NOBILITY: 126,
  /** C→S 领取每日爵位俸禄（v76：北京日每天一次，平民无俸禄） */
  CLAIM_NOBILITY_SALARY: 127,
  /** C→S 发起联盟友好邀请（v77，AISLG-195：data.allianceId；盟主 / 副盟主，仅玩家连接） */
  ALLIANCE_DIPLOMACY_INVITE: 128,
  /** C→S 同意 / 拒绝友好邀请（v77：data.inviteId + data.accept；盟主 / 副盟主，仅玩家连接） */
  ALLIANCE_DIPLOMACY_RESPOND: 129,
  /** C→S 解除友好 / 敌对，回到中立（v77：data.allianceId；盟主 / 副盟主，仅玩家连接） */
  ALLIANCE_DIPLOMACY_END: 130,
  /** C→S 单方面宣布敌对（v77：data.allianceId；盟主 / 副盟主，仅玩家连接） */
  ALLIANCE_DIPLOMACY_HOSTILE: 131,
  /** C→S 查询本联盟外交（v77：友盟 / 敌对 / 邀请；玩家与 Agent 通用） */
  GET_ALLIANCE_DIPLOMACY: 132,
  /** C→S 查询玩家交易所挂单 / 我的挂单与成交记录（v78，AISLG-196；支持卖出 / 收取资源筛选与分页） */
  GET_MARKET: 133,
  /** C→S 挂单卖出资源（v78：data.sellResource / buyResource / amount / unitPrice / allyOnly；资源立即冻结） */
  CREATE_MARKET_ORDER: 134,
  /** C→S 吃单（v78：data.orderId + quantity；整单或部分成交，双方商队送货） */
  BUY_MARKET_ORDER: 135,
  /** C→S 撤单（v78：data.orderId；未成交部分立即退还） */
  CANCEL_MARKET_ORDER: 136,
  /** C→S 查询洛阳争夺状态（v79，AISLG-200：占领者 / 窗口 / 洛阳之主 / 政令；玩家与 Agent 通用） */
  GET_LUOYANG: 137,
  /** C→S 洛阳之主盟主发布政令（v79：data.kind = recruit|march|research；每 7 天一次） */
  PUBLISH_DECREE: 138,
  /** C→S 赤壁火攻（v80，AISLG-199：data.strongholdId；孙刘方、东南风期间，花 300 军功，目标须为曹方且与己方据点相邻，每目标 2 小时一次） */
  FIRE_BATTLEFIELD_STRONGHOLD: 139,
  /** C→S 赤壁连锁战船（v80，AISLG-199：data.strongholdId；曹方己方据点，花 200 军功，持续 6 小时，守军受伤 −15%、被火攻翻倍） */
  CHAIN_BATTLEFIELD_STRONGHOLD: 140,
  /** C→S 设为主城（v82，AISLG-205：data.cityId 必填、data.confirm 必须为 true；分城与当前主城对调身份，换完 24 小时内不能再换；仅玩家连接） */
  SET_CAPITAL: 141,
  /** C→S 遣散士兵（v84，AISLG-209：data.troops 按兵种给数量，可选 cityId；只解散该城城内驻军，返还征兵成本的 50%，不退人口） */
  DISBAND_TROOPS: 142,
  /** C→S 治疗 / 招降 / 劝回（v85，AISLG-212：data.cityId 可选、pool=wounded|captive|deserter、troops 按兵种；伤兵治好、俘虏招降、逃兵劝回，立即完成回城内驻军） */
  RESTORE_TROOPS: 143,
  /** C→S 放弃治疗 / 释放俘虏（v85，AISLG-212：data.cityId 可选、pool=wounded|captive、troops 按兵种；免费，池子消失不返还任何东西） */
  RELEASE_TROOPS: 144,
  /** C→S 查询计谋（v86，AISLG-211：8 个计谋定义、4 类计谋令持有数、逐武将的预计效果与冷却；带 target 时附成功率 / 免疫 / 保护判定） */
  GET_STRATAGEMS: 145,
  /** C→S 施计（v86，AISLG-211：data.heroId + data.stratagem + data.target = { cityId } | { marchId } | { attackId }；成功失败都扣 1 张对应类别的令与武将 1 小时冷却） */
  CAST_STRATAGEM: 146,
  /** C→S 查询全账号伤兵营（v88，AISLG-218：账号全部城的伤兵 / 俘虏 / 逃兵三池 + 断粮时刻；无参数、只读，玩家与 Agent 通用） */
  GET_TROOP_POOLS: 147,
  /** C→S 查询道具背包、道具目录与礼金余额（v90，AISLG-222：items 为每种道具的数量，catalog 为全部道具定义；玩家与 Agent 通用，只读） */
  GET_ITEMS: 148,
  /** C→S 礼金购买道具（v90，AISLG-222：data.itemId + data.count（1..99）+ data.expectedPrice 必填；玩家与 Agent 通用） */
  BUY_ITEM: 149,
  /** C→S 迁城（v91，AISLG-220：data.cityId + data.mode = random|pointing；pointing 必带 x / y；执行须 confirm=true，preview=true 只预览；消耗迁城令 / 高级迁城令；主城与分城都能迁，名城不能迁） */
  MOVE_CITY: 150,
  /** C→S 赎回被俘名将（v94，AISLG-228：data.heroId；仅主人；赎金 = 2000 × 名将等级 从主城扣，胜方主城收 50%（向下取整），另一半销毁；忠诚度 −20 最低 1） */
  RANSOM_HERO: 151,
  /** C→S 在自己占领的野地上建望楼 / 升级望楼（v97，AISLG-232；data.x / data.y）——没盖过就新建，盖过就升一级；
   *  扣发起城（占着这块地的城）的资源，自带计时，不占城池建造队列 */
  FACILITY_BUILD: 153,
  /** C→S 查询窗口内视野里的他人部队（v96，AISLG-230：data.x/y/w/h 同 GET_WORLD_MAP；只给位置 / 方向 / 去返程 / 规模档位 / 主人关系，不含目标与时刻；最多 50 支，迷雾关闭返回空） */
  GET_VISIBLE_MARCHES: 152,
  /** C→S 查询五方势力（v99，AISLG-239：无参数、只读；五家的名称 / 首领 / 老巢坐标 / 当前半径 / 持城数，
   *  玩家与 Agent 通用。开关 faction_enabled 关闭时 enabled=false、factions 为空数组） */
  GET_FACTIONS: 154,
  /** C→S 发起充值（v108，AISLG-251：data.productId 目前只接受 topup_199 = 1.99 美元 / 1000 元宝；返回
   *  { orderId, checkoutUrl } 让玩家在新窗口打开渠道结账页。**仅玩家连接**：付款必须真人在浏览器里完成，
   *  Agent 连接返回 AGENT_FORBIDDEN 且不进 agent-api 文档） */
  CREATE_TOPUP: 155,
  /** C→S 兑换码兑换（v109，AISLG-253：data.code 是玩家输入的原文，大小写 / 空格 / 横线不敏感；
   *  成功返回 { rewards, ingot, items }。玩家与 Agent 通用；每账号每小时最多失败 10 次，超过返回
   *  CODE_RATE_LIMITED） */
  REDEEM_CODE: 156,
  OAUTH_AUTH_START: 157,
  /** C→S Linux.do 微应用登录（v113，AISLG-261：握手阶段通过平台令牌验签后换取会话令牌。**仅玩家连接**，Agent 返回 AGENT_FORBIDDEN 且不进 agent-api 文档） */
  MAPP_LOGIN: 158,
  /** C→S 使用道具（v126 AISLG-291；v127 AISLG-292；v158 AISLG-342；v163 AISLG-344：advisor_order 幕僚令本赛季有效、新赛季清空；truce_card 免战牌；v168 AISLG-349：trade_permit 通商令；玩家与 Agent 通用） */
  USE_ITEM: 159,
  /** C→S 提前解除指定城池的道具免战 */
  CANCEL_CITY_TRUCE: 162,
  /** C→S 查询固定城联盟转让列表（v162，AISLG-343；待接收 / 已发出 / 历史，玩家与 Agent 通用） */
  GET_CITY_TRANSFERS: 163,
  /** C→S 发起固定城联盟转让申请（v162，AISLG-343；玩家与 Agent 通用） */
  CITY_TRANSFER_CREATE: 164,
  /** C→S 撤回固定城联盟转让申请（v162，AISLG-343；玩家与 Agent 通用，仅发起方） */
  CITY_TRANSFER_CANCEL: 165,
  /** C→S 确认或拒绝固定城联盟转让申请（v162，AISLG-343；玩家与 Agent 通用，仅接收方） */
  CITY_TRANSFER_RESPOND: 166,
  /** C→S 查询本联盟进行中的集结（v167，AISLG-348；玩家与 Agent 通用） */
  GET_ALLIANCE_RALLIES: 167,
  /** C→S 发起联盟集结（v167，AISLG-348；仅盟主/副盟主） */
  ALLIANCE_RALLY_CREATE: 168,
  /** C→S 加入待命集结并原地锁兵（v167，AISLG-348） */
  ALLIANCE_RALLY_JOIN: 169,
  /** C→S 退出待命集结（v167，AISLG-348） */
  ALLIANCE_RALLY_LEAVE: 170,
  /** C→S 踢出待命集结成员（v167，AISLG-348；仅盟主/副盟主） */
  ALLIANCE_RALLY_KICK: 171,
  /** C→S 解散待命集结（v167，AISLG-348；仅盟主/副盟主） */
  ALLIANCE_RALLY_DISBAND: 172,
  /** C→S 确认发起联盟集结总攻（v167，AISLG-348；仅盟主/副盟主） */
  ALLIANCE_RALLY_LAUNCH: 173,
  /** C→S 整体撤回行军中的联盟集结（v167，AISLG-348；仅盟主/副盟主） */
  ALLIANCE_RALLY_RECALL: 174,
  /** C→S 查询联盟资源求助列表、额度与近期互助记录（v168，AISLG-350；玩家与 Agent 通用） */
  GET_ALLIANCE_HELPS: 175,
  /** C→S 发起联盟资源求助（v168，AISLG-350；玩家与 Agent 通用） */
  ALLIANCE_HELP_REQUEST: 176,
  /** C→S 取消己方未募满的联盟资源求助（v168，AISLG-350；玩家与 Agent 通用） */
  ALLIANCE_HELP_CANCEL: 177,
  /** C→S 捐助盟友资源求助（v168，AISLG-350；玩家与 Agent 通用） */
  ALLIANCE_HELP_DONATE: 178,
  /** C→S 领取当季待领取名将（v172，AISLG-365：data.heroName；满员保留资格返回 FAMOUS_HERO_CAP_REACHED） */
  CLAIM_PENDING_HERO: 179,
  /** C→S 同城批量 PvE 出征（v176，AISLG-393：data.marches 1..10 队，仅 plunder/occupy，限流按队数 1:1 扣 total） */
  BATCH_MARCH: 180,
  /** AISLG-389：仅玩家端读取或确认购买账号主题。 */
  THEME_PURCHASE: 181,
  /** C→S 公告列表（v60，AISLG-162：生效中公告，或 history=true 的往期；玩家与 Agent 通用） */
  GET_ANNOUNCEMENTS: 96,
  /** C→S 公告正文（v60，AISLG-162：可见的公告，含往期；玩家与 Agent 通用） */
  GET_ANNOUNCEMENT: 97,
  /** C→S 标记公告已读（v60，AISLG-162：幂等；玩家与 Agent 通用） */
  READ_ANNOUNCEMENT: 98,
  /** C→S 查询将星塔（v55，AISLG-146：已通过的最高层 / 下一层敌方阵容与奖励 / 阵容（与竞技场共用）） */
  GET_STAR_TOWER: 83,
  /** C→S 挑战将星塔的下一层（v55，AISLG-146：无参数；三局两胜，赢了首通发奖励并推进进度，输了不扣任何东西） */
  STAR_TOWER_CHALLENGE: 84,
  /** C→S 查询将星塔战报（v55，AISLG-146：我每次挑战的战报，每人保留最近 50 条） */
  GET_STAR_TOWER_REPORTS: 85,
  /** C→S 发起农场建造（兼容入口：等价于 BUILD 且 kind='farm'） */
  BUILD_FARM: 20,
  /** S→C 推送：农场建造状态变化（进入建造 / 完成） */
  PUSH_BUILD_STATE: 2000,
  /** S→C 推送：Agent 连接上线 / 离线 */
  PUSH_AGENT_STATUS: 2001,
  /** S→C 推送：城池级状态变化（改名；v7） */
  PUSH_CITY_STATE: 2002,
  /** S→C 推送：Agent 计划更新（v10） */
  PUSH_AGENT_PLAN: 2003,
  /** S→C 推送：征兵状态变化（开始/排队/完成/取消；v11） */
  PUSH_RECRUIT_STATE: 2004,
  /** S→C 推送：行军状态变化（出征/到达结算/返程回城；v12） */
  PUSH_MARCH_STATE: 2005,
  /** S→C 推送：地块归属 / 驻军变化（占领、失守、NPC 城易主等；v12） */
  PUSH_TILE_STATE: 2006,
  /** S→C 推送：战斗战报生成（v13；攻方或守方账号收到） */
  PUSH_BATTLE_REPORT: 2007,
  // PUSH_AGENT_DIRECTIVE（op 2008，作战方针变更推送）已随 v49 移除（与 SET_AGENT_DIRECTIVE 同期下线）。
  /** S→C 推送：战报点评写入（v23，AISLG-53；账号全部在线连接收到） */
  PUSH_BATTLE_REPORT_COMMENT: 2009,
  /** S→C 推送：NPC 袭击预警（v23，AISLG-57；被袭击账号全部在线连接收到，含 Agent） */
  PUSH_NPC_ATTACK_WARNING: 2010,
  /** S→C 推送：全服播报（v23，AISLG-60；全部在线连接收到） */
  PUSH_SERVER_BROADCAST: 2011,
  /** S→C 推送：科技研究状态变化（v27，AISLG-77；发起 / 完成 / 取消，账号全部在线连接收到） */
  PUSH_TECH_STATE: 2012,
  /** S→C 推送：移动目标刷出 / 被截获 / 过时消失（v28，AISLG-78；全部在线连接收到） */
  PUSH_MOVING_TARGET_STATE: 2013,
  /** S→C 推送：黄巾之乱起事 / 进度变化 / 老巢出现 / 收场（v29，AISLG-76；全部在线连接收到） */
  PUSH_YELLOW_TURBAN_STATE: 2014,
  /** S→C 推送：断粮预警 / 断粮哗变（v34，AISLG-107；被影响账号的全部在线连接收到，含 Agent） */
  PUSH_STARVATION_STATE: 2015,
  /** S→C 推送：武将状态变化（v36，AISLG-114/115/116：招募 / 解雇 / 城守 / 欠饷 / 重伤 / 经验 / 名将） */
  PUSH_HERO_STATE: 2016,
  /** S→C 推送：玩家部队来袭预警（v38，AISLG-122；被袭击账号全部在线连接收到，含 Agent） */
  PUSH_ATTACK_WARNING: 2017,
  /** S→C 推送：微信扫码登录 / 绑定的状态变化（v43：scanned / confirmed / canceled / expired；只推给生成二维码的网页连接） */
  PUSH_WX_QR_STATUS: 2018,
  /** S→C 推送：聊天新消息（v51；世界频道按屏蔽关系过滤，私聊推给双方的玩家连接；Agent 连接不收） */
  PUSH_CHAT_MESSAGE: 2019,
  /** S→C 推送：账号级状态变化（v52：account_renamed=昵称被 SET_NICKNAME 修改；v90 items_changed=道具 / 礼金变化；
   *  v108 ingot_changed=元宝余额变化（充值入账 / 退款回收，不新增推送号）；账号全部在线连接收到，含 Agent） */
  PUSH_ACCOUNT_STATE: 2020,
  /** S→C 推送：竞技场状态变化（v53：challenged 被挑战 / daily_reward 每日奖励到账 / milestone 首次进入新名次档；账号全部在线连接收到，含 Agent） */
  PUSH_ARENA_STATE: 2021,
  /** S→C 推送：新公告（v60，AISLG-162；只带标题与分类；本站全部在线连接收到，含 Agent） */
  PUSH_ANNOUNCEMENT: 2022,
  /** S→C 推送：赛季预告 / 换季中 / 新赛季开始（v65，AISLG-134；全部在线连接收到，含 Agent；started 后服务端断开全部连接） */
  PUSH_SEASON: 2023,
  /** S→C 推送：联盟状态变化（v66，AISLG-181；reason = joined / left / kicked / role_changed / disbanded / notice / request_received / request_resolved / invited；只推给相关账号，收到后重新 GET_ALLIANCE） */
  PUSH_ALLIANCE_STATE: 2024,
  /** S→C 推送：联盟地图标记变化（v69，AISLG-184；reason = added 新增 / removed 删除；只推给本联盟在线成员，含 Agent 连接） */
  PUSH_ALLIANCE_MARK: 2025,
  /** S→C 推送：城防器械打造状态变化（v73，AISLG-193；reason = craft_started / craft_queued / craft_completed / craft_cancelled） */
  PUSH_DEFENSE_STATE: 2026,
  /** S→C 推送：剧本战场报名 / 开战 / 据点易手 / 收场（v75，AISLG-198；全部在线连接收到） */
  PUSH_BATTLEFIELD_STATE: 2027,
  /** S→C 推送：被施计警报（v86，AISLG-211；会失败的计谋不论成败都推给目标玩家，欺敌类与金蝉脱壳不推） */
  PUSH_STRATAGEM: 2028,
  /** S→C 推送：探索简报（v92，AISLG-224；部队去程新探索了区块时推给本账号，载荷 { report } = exploration_report 事件，见 fog-record.ts） */
  PUSH_EXPLORATION_REPORT: 2029,
  /** S→C 推送：五方势力围攻分城（v100，AISLG-240；reason = warning 预警 / repelled 打输 / hit 扣城防 / swallowed 城被吞） */
  PUSH_FACTION_SIEGE: 2030,
  /** v101（AISLG-241）：老巢战况（有人进攻 / 恢复 1 营 / 势力灭亡），全服广播 */
  PUSH_FACTION_LAIR: 2031,
  /** S→C 推送：固定城联盟转让状态变更（v162，AISLG-343；推给发起方与接收方） */
  PUSH_CITY_TRANSFER: 2032,
  /** S→C 推送：联盟集结状态变化（v167，AISLG-348；推给本联盟全部在线成员含 Agent） */
  PUSH_ALLIANCE_RALLY: 2033,
  /** S→C 推送：联盟资源求助状态变化（v168，AISLG-350；推给本联盟全部在线成员含 Agent） */
  PUSH_ALLIANCE_HELP: 2034,
} as const;

export type Op = (typeof Op)[keyof typeof Op];

/** PUSH_NPC_ATTACK_WARNING（op 2010）推送载荷（v23，AISLG-57）：预警提前量 = NPC
 *  袭击基准间隔的 1/8（随 timeScale 缩放）；armyMin/armyMax 为大致兵力范围（编成
 *  总单位数 ±20% 取整），不给精确编成 */
/** 错误码。补充新错误码时同步 backend/README.md。 */
export const ErrorCode = {
  /** 消息不是合法的协议帧（非 JSON / 缺少 op 等） */
  INVALID_MESSAGE: 'INVALID_MESSAGE',
  /** 协议号不存在 */
  UNKNOWN_OP: 'UNKNOWN_OP',
  /** 登录前只允许发送 LOGIN */
  NOT_LOGGED_IN: 'NOT_LOGGED_IN',
  /** 已登录连接重复发送 LOGIN */
  ALREADY_LOGGED_IN: 'ALREADY_LOGGED_IN',
  /** 请求参数缺失或格式不对 */
  INVALID_PARAMS: 'INVALID_PARAMS',
  /** 用户名已存在且密码不正确 */
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  /** 密码登录的用户名不存在：密码通道已关闭自动注册（v48），新账号只能经第三方登录（Google / GitHub / 微信扫码）创建 */
  SIGNUP_CLOSED: 'SIGNUP_CLOSED',
  // USERNAME_TAKEN（并发同名注册时后提交方的错误码）已随 v48 密码首登注册的关闭移除：
  // 注册不再走密码通道，该错误码不会再出现。
  // AGENT_ACCOUNT_NOT_FOUND（v43 账号不存在时拒 Agent 登录）已随 v47 移除：
  // Agent 一律禁用账号密码登录（AGENT_PASSWORD_FORBIDDEN），不再走到「查账号」那一步。
  /** Agent 不允许用账号密码登录（v47，AISLG-130）：只能用永久令牌（玩家「复制给 AI」的提示词里带） */
  AGENT_PASSWORD_FORBIDDEN: 'AGENT_PASSWORD_FORBIDDEN',
  /** 该站点关闭了账号密码登录（v47，AISLG-130：国际站只有 Google / GitHub；按连接的 Host 判定） */
  PASSWORD_LOGIN_CLOSED: 'PASSWORD_LOGIN_CLOSED',
  /** 该账号 Agent 连接已满（默认每账号 3 条，可调整）且近期互相顶替过于频繁，本次 Agent 登录被拒（v124，AISLG-288） */
  AGENT_CONN_LIMIT: 'AGENT_CONN_LIMIT',
  /** 会话令牌登录时令牌无效或已过期（不存在、被吊销或超期） */
  SESSION_INVALID: 'SESSION_INVALID',
  /** 资源不足以支付建造 */
  INSUFFICIENT_RESOURCES: 'INSUFFICIENT_RESOURCES',
  /** 已有在建建筑（v4 起建造改为排队制，该错误码保留但不再由 BUILD 返回） */
  BUILD_IN_PROGRESS: 'BUILD_IN_PROGRESS',
  /** 建造队列已满（1 在建 + 排队上限），等队首完成后重试 */
  QUEUE_FULL: 'QUEUE_FULL',
  /** 该类型建筑已建成，或已在建造/升级队列中（v5：每种建筑同城唯一） */
  BUILDING_EXISTS: 'BUILDING_EXISTS',
  /** 该类型尚未建造，不能升级（v5） */
  BUILDING_NOT_BUILT: 'BUILDING_NOT_BUILT',
  /** 建筑已达等级上限（v5） */
  BUILDING_LEVEL_MAX: 'BUILDING_LEVEL_MAX',
  /** 该建筑只能在主城建造 / 升级（v87，AISLG-217：酒馆与书院） */
  BUILDING_MAIN_ONLY: 'BUILDING_MAIN_ONLY',
  /** 校场等级不能超过本城已建成的官府等级（v117，AISLG-269）：BUILD / UPGRADE 校场时目标等级超过即返回，不扣资源、不入队 */
  PARADE_ABOVE_GOVERNMENT: 'PARADE_ABOVE_GOVERNMENT',
  /** 目标建造不存在、不属于本账号或已完成 / 已取消（v7 仅排队可取消；v71 AISLG-190 起在建条目也可取消） */
  BUILD_NOT_CANCELLABLE: 'BUILD_NOT_CANCELLABLE',
  /** 协议对连接声明的登录类型有限制（基于自报 role，非安全边界）：RESET_ACCOUNT 仅玩家、AGENT_REPORT_PLAN 仅 Agent（v9/v10） */
  AGENT_FORBIDDEN: 'AGENT_FORBIDDEN',
  /** 该兵种需要更高等级的军营（v11；未建军营同样返回） */
  TROOP_NOT_AVAILABLE: 'TROOP_NOT_AVAILABLE',
  /** 专属兵种只能在占领对应名城的分城军营征募（v64，AISLG-168）；城池非该名城（含失守后原主人）同样返回 */
  ELITE_TROOP_LOCKED: 'ELITE_TROOP_LOCKED',
  /** 人口不足以征募该数量（v11） */
  INSUFFICIENT_POPULATION: 'INSUFFICIENT_POPULATION',
  /** 征兵队列已满（1 征募中 + 排队上限，占位数值；v11） */
  RECRUIT_QUEUE_FULL: 'RECRUIT_QUEUE_FULL',
  /** 目标征兵不存在、不属于本账号或已完成 / 已取消（v11 仅排队可取消；v71 AISLG-190 起征募中条目也可取消） */
  RECRUIT_NOT_CANCELLABLE: 'RECRUIT_NOT_CANCELLABLE',
  /** 出征目标不可攻击（v12：地图外 / 玩家城池 / 他人占领的地块——玩家对抗随后续阶段开放） */
  TARGET_NOT_ATTACKABLE: 'TARGET_NOT_ATTACKABLE',
  /** 城内兵力不足以派出该编队（v12），或要遣散的某兵种数量超过该城城内驻军（v84，AISLG-209） */
  INSUFFICIENT_TROOPS: 'INSUFFICIENT_TROOPS',
  /** 该地块未被本账号占领，无法召回驻军（v12） */
  TILE_NOT_OCCUPIED: 'TILE_NOT_OCCUPIED',
  /** 部分撤回（v83，AISLG-207）会撤空地块驻军：部分撤回须至少留 1 兵；想全部撤回请不带 troops（放弃占领） */
  GARRISON_WOULD_EMPTY: 'GARRISON_WOULD_EMPTY',
  /** 部分撤回（v83，AISLG-207）某兵种的撤回数量超过该地块现有驻军 */
  INSUFFICIENT_GARRISON: 'INSUFFICIENT_GARRISON',
  /** 行军不存在、不属于本账号、不在行军中或已是返程，无法撤回（v13） */
  MARCH_NOT_RECALLABLE: 'MARCH_NOT_RECALLABLE',
  /** 目标地块处于掠夺冷却中（野地 18 小时 / NPC 城 24 小时）（v16：成功掠夺过，在途到达仍战斗但资源为零） */
  PLUNDER_COOLDOWN: 'PLUNDER_COOLDOWN',
  /** 该任务类型不适用于此目标（v16：NPC 城池仅支持掠夺 task='plunder'） */
  TASK_INVALID_FOR_TARGET: 'TASK_INVALID_FOR_TARGET',
  /** 在野名将所在的野地不能被占领（v104，AISLG-245）：打下来只给结交资格，地块保持无主，免得挡住别人拿资格 */
  WILD_HERO_UNOCCUPIABLE: 'WILD_HERO_UNOCCUPIABLE',
  /** 占领野地数已达官府等级上限（v16：单城上限 = 官府等级；到达结算同样复核） */
  TERRITORY_LIMIT: 'TERRITORY_LIMIT',
  /** 分城与野地合计已达上限 500（v173，AISLG-370：除主城外城池 + 全部城所属野地；到达结算与固定城转让同样复核） */
  TERRITORY_TOTAL_LIMIT: 'TERRITORY_TOTAL_LIMIT',
  /** 占领无主 NPC 城需要主城官府 ≥ 3 级（v24，AISLG-58）；玩家分城不受此限制（AISLG-369） */
  GOVERNMENT_TOO_LOW: 'GOVERNMENT_TOO_LOW',
  /** 普通随机 NPC 城不能再转分城（v143，AISLG-316）：只能掠夺，固定城与旧名城仍可占领 */
  NPC_CITY_NOT_OCCUPIABLE: 'NPC_CITY_NOT_OCCUPIABLE',
  /** 分城数已达上限（v173，AISLG-370：普通分城与固定城共用 60 座，取消普通 5 座限制；不含主城与存量旧名城） */
  BRANCH_LIMIT: 'BRANCH_LIMIT',
  /** 目标无主 NPC 城等级高于出发城的官府等级（v24，AISLG-58）；玩家分城不比较官府等级（AISLG-369） */
  TARGET_LEVEL_TOO_HIGH: 'TARGET_LEVEL_TOO_HIGH',
  /** 名城外围未清空，不能攻城守 / 占领（v24，AISLG-56）：先出征清理外围 */
  OUTER_NOT_CLEARED: 'OUTER_NOT_CLEARED',
  /** 放弃分城被拒：该城放弃冷却未结束，本账号暂不能再占回此 NPC 城（v57，AISLG-153；占领资格复核也返回它） */
  DISCARD_COOLDOWN: 'DISCARD_COOLDOWN',
  /** 占领名城被拒：本账号名下已有 1 座名城（v111，AISLG-259；每账号同一时间最多 1 座，到达复核也返回它） */
  FAMOUS_LIMIT: 'FAMOUS_LIMIT',
  /** 占领名城被拒：本账号刚因任期届满失去这座名城，48 小时内不能占回它（v111，AISLG-259；响应附 bannedUntil / retryAfterSeconds） */
  FAMOUS_BANNED: 'FAMOUS_BANNED',
  /** 放弃分城被拒：主城不能放弃（v57，AISLG-153） */
  DISCARD_MAIN_CITY: 'DISCARD_MAIN_CITY',
  /** 该城或其名下野地正有行军在途（指向本城）或有未结的 NPC 来袭：放弃分城（v57）与遣散士兵（v84，AISLG-209）都拒绝 */
  CITY_IN_BATTLE: 'CITY_IN_BATTLE',
  /** 劝回逃兵被拒：该城正在断粮（粮食归零且净产量为负，v85，AISLG-212）——逃兵只有不在断粮状态时才能劝回 */
  CITY_STARVING: 'CITY_STARVING',
  /** 放弃分城被拒：该城仍有部队在外（行军 / 返程 / 运输 / 侦察），需先等其结束（v57，AISLG-153） */
  ARMY_OUTSIDE: 'ARMY_OUTSIDE',
  /** 放弃分城被拒：名下野地里仍有驻军，需先召回（v57，AISLG-153） */
  WILDERNESS_GARRISONED: 'WILDERNESS_GARRISONED',
  /** 设为主城被拒：固定城不能设为主城（v143，AISLG-316；固定城坐标 / 名称固定，必须保持可被占领） */
  FIXED_CITY_NOT_CAPITAL: 'FIXED_CITY_NOT_CAPITAL',
  /** 设为主城被拒：名城不能设为主城（v82，AISLG-205；名城永远可被占领，不能当主城） */
  FAMOUS_CITY_NOT_CAPITAL: 'FAMOUS_CITY_NOT_CAPITAL',
  /** 设为主城被拒：本账号上次设为主城后的 24 小时冷却未结束（v82；响应附 retryAfterSeconds） */
  CAPITAL_SWAP_COOLDOWN: 'CAPITAL_SWAP_COOLDOWN',
  /** 设为主城被拒：有他人玩家的出征正奔向本账号任一城或任一块野地（v82，AISLG-205） */
  CAPITAL_SWAP_UNDER_ATTACK: 'CAPITAL_SWAP_UNDER_ATTACK',
  /** 设为主城被拒：目标分城城防值未满 100（v82，AISLG-205） */
  CAPITAL_SWAP_DURABILITY_LOW: 'CAPITAL_SWAP_DURABILITY_LOW',
  /** 设为主城被拒：换完后分城数超过新主城官府等级 ÷ 2 的上限（v82；v143 AISLG-316 起取消上限，保留错误码仅作兼容，不再返回） */
  BRANCH_LIMIT_EXCEEDED: 'BRANCH_LIMIT_EXCEEDED',
  /** 固定城不能改名（v143，AISLG-316）：保留历史名称与编号 */
  FIXED_CITY_RENAME: 'FIXED_CITY_RENAME',
  /** 运输货物总量超过所派编队的负重（v26，AISLG-79） */
  CARGO_OVER_CAPACITY: 'CARGO_OVER_CAPACITY',
  /** 该科技已满级（v27，AISLG-77） */
  TECH_LEVEL_MAX: 'TECH_LEVEL_MAX',
  /** 账号已有进行中的研究，同一时间只能研究一项（v27，AISLG-77） */
  RESEARCH_IN_PROGRESS: 'RESEARCH_IN_PROGRESS',
  /** 发起研究的城书院等级低于目标等级（v27，AISLG-77：第 N 级要求书院 ≥ N 级，未建书院按 0） */
  ACADEMY_TOO_LOW: 'ACADEMY_TOO_LOW',
  /** 没有可取消的研究，或研究不属于本账号 / 已结束（v27，AISLG-77） */
  RESEARCH_NOT_CANCELLABLE: 'RESEARCH_NOT_CANCELLABLE',
  /** 本城同时在外的部队数已达校场等级上限（v30，AISLG-80；计入行军 / 返程 / 驻守野地，不计城内驻军；
   *  v117 AISLG-269 起取 min(校场等级, 官府等级)；v130 AISLG-297 起上限 = max(1, min(校场等级, 官府等级)) × 5，未建保底 5） */
  DEPLOY_LIMIT: 'DEPLOY_LIMIT',
  /** 截击的移动目标不存在 / 已被击败 / 已过时消失（v28，AISLG-78；到达时目标已消失按「目标消失」战报处理，不报错） */
  MOVING_TARGET_GONE: 'MOVING_TARGET_GONE',
  /** 该城未建酒馆（v36，AISLG-114；招募与候选刷新都要求酒馆） */
  TAVERN_NOT_BUILT: 'TAVERN_NOT_BUILT',
  /** 招募候选不存在 / 已被刷新掉 / 不属于本账号的城（v36，AISLG-114） */
  HERO_CANDIDATE_GONE: 'HERO_CANDIDATE_GONE',
  /** 普通将数量已达上限 = ⌈酒馆最高等级 ÷ 2⌉ + 1（v36，AISLG-114） */
  HERO_CAP_REACHED: 'HERO_CAP_REACHED',
  /** 武将不存在 / 不属于本账号（v36，AISLG-114） */
  HERO_NOT_FOUND: 'HERO_NOT_FOUND',
  /** 武将正在行军中（随队未归），不能出征 / 解雇 / 任城守（v36，AISLG-114） */
  HERO_BUSY: 'HERO_BUSY',
  /** 武将重伤中，不能出征（v36，AISLG-114；带队战败重伤 2 小时基准） */
  HERO_WOUNDED: 'HERO_WOUNDED',
  /** 武将欠饷中，不能出征（v36，AISLG-114；俸禄扣款成功后自动恢复） */
  HERO_ARREARS: 'HERO_ARREARS',
  /** 武将被俘囚禁中，不能出征 / 侦察 / 任城守 / 历练 / 赏赐 / 解雇 / 加点 / 洗点 / 施计（v94，AISLG-228） */
  HERO_CAPTURED: 'HERO_CAPTURED',
  /** 武将未被俘（或囚禁已到期），不能赎回（v94，AISLG-228） */
  HERO_NOT_CAPTURED: 'HERO_NOT_CAPTURED',
  /** 城守只能任命本账号、未随行出征的武将（v36，AISLG-115） */
  GUARD_ASSIGN_DENIED: 'GUARD_ASSIGN_DENIED',
  /** 武将正在历练中，不能出征 / 任城守 / 解雇 / 加点 / 洗点 / 再次历练（v54，AISLG-144） */
  HERO_TRAINING: 'HERO_TRAINING',
  /** 没有可取消的历练：武将未在历练中，或历练已到点结算，或武将不属于本账号（v71，AISLG-190） */
  TRAINING_NOT_CANCELLABLE: 'TRAINING_NOT_CANCELLABLE',
  /** 自由点数不足以分配（v54，AISLG-144；附 freePoints） */
  HERO_POINTS_INSUFFICIENT: 'HERO_POINTS_INSUFFICIENT',
  /** 武将没有可洗回的点数（已分配为 0，v54，AISLG-144） */
  HERO_NOTHING_TO_RESET: 'HERO_NOTHING_TO_RESET',
  /** 今日次数已用完（赏赐 3 次 / 洗点 1 次 / 结交 5 次，按武将或名将计，游戏日重置；v54，AISLG-144；附 limit） */
  HERO_DAILY_LIMIT: 'HERO_DAILY_LIMIT',
  /** 尚未获得该在野名将的结交资格（需先打赢其所在野地的守军；v54，AISLG-144） */
  HERO_NOT_UNLOCKED: 'HERO_NOT_UNLOCKED',
  /** 同时结交的在野名将已达上限 2 名（v54，AISLG-144；好感未满且未被他人招揽的才计入） */
  HERO_FRIENDSHIP_LIMIT: 'HERO_FRIENDSHIP_LIMIT',
  /** 好感度未满 100，不能招揽（v54，AISLG-144；附 favor） */
  HERO_FAVOR_INSUFFICIENT: 'HERO_FAVOR_INSUFFICIENT',
  /** 好感度已满 100，无需再结交（v54，AISLG-144；直接招揽） */
  HERO_FAVOR_FULL: 'HERO_FAVOR_FULL',
  /** 名将已被他人获得（v54，AISLG-144） */
  FAMOUS_CLAIMED: 'FAMOUS_CLAIMED',
  /** 全服唯一名将待领取资格不存在 / 不属于本账号 / 已领取（v172，AISLG-365） */
  HERO_CLAIM_NOT_FOUND: 'HERO_CLAIM_NOT_FOUND',
  /** 名将待领取资格已过季失效（v172，AISLG-365；不能跨季领取） */
  HERO_CLAIM_EXPIRED: 'HERO_CLAIM_EXPIRED',
  /** 全服唯一名将已被其他账号预留（定义上全服唯一；v172，AISLG-365） */
  FAMOUS_HERO_RESERVED: 'FAMOUS_HERO_RESERVED',
  /** 名将数量已达上限 3，领取待领名将前需先解雇腾出名额（v172，AISLG-365；资格保留） */
  FAMOUS_HERO_CAP_REACHED: 'FAMOUS_HERO_CAP_REACHED',
  /** 目标玩家处于新手保护期（v38，AISLG-122：注册后 3 天或官府 5 级先到为准；不能被侦察 / 攻击），
   *  响应附 until 与 retryAfterSeconds */
  NEWBIE_PROTECTED: 'NEWBIE_PROTECTED',
  /** 目标处于免战期（v38，AISLG-122：被打后免战或主动免战；玩家与 NPC 都不能再打），响应附 until 与 retryAfterSeconds */
  TARGET_IN_TRUCE: 'TARGET_IN_TRUCE',
  /** 自己的主动免战生效中，不能出兵攻打玩家（v38，AISLG-122；打野地 / NPC 不受影响），响应附 until */
  SELF_TRUCE_ACTIVE: 'SELF_TRUCE_ACTIVE',
  /** 主动免战已在生效中（v38，AISLG-122；TRUCE 重复开启），响应附 until */
  TRUCE_ALREADY_ACTIVE: 'TRUCE_ALREADY_ACTIVE',
  ITEM_TRUCE_ACTIVE: 'ITEM_TRUCE_ACTIVE',
  ITEM_TRUCE_COOLDOWN: 'ITEM_TRUCE_COOLDOWN',
  ITEM_TRUCE_INCOMING: 'ITEM_TRUCE_INCOMING',
  ITEM_TRUCE_DURABILITY: 'ITEM_TRUCE_DURABILITY',
  ITEM_TRUCE_NOT_ACTIVE: 'ITEM_TRUCE_NOT_ACTIVE',
  /** 丰收令每日使用额度已满（v171，AISLG-364；每账号每游戏日 10 张，不消耗道具；附 limit / used / remaining / resetAt） */
  HARVEST_ORDER_DAILY_LIMIT: 'HARVEST_ORDER_DAILY_LIMIT',
  /** 丰收令目标不合法（v171，AISLG-364；不是本账号城池，或不是本账号已占领的野地）；不消耗道具 */
  HARVEST_ORDER_TARGET_INVALID: 'HARVEST_ORDER_TARGET_INVALID',
  /** 固定城联盟转让错误码（v162，AISLG-343） */
  TRANSFER_NOT_FIXED_CITY: 'TRANSFER_NOT_FIXED_CITY',
  TRANSFER_NOT_SAME_ALLIANCE: 'TRANSFER_NOT_SAME_ALLIANCE',
  TRANSFER_ALLY_TOO_SHORT: 'TRANSFER_ALLY_TOO_SHORT',
  TRANSFER_COOLDOWN: 'TRANSFER_COOLDOWN',
  TRANSFER_EXISTS: 'TRANSFER_EXISTS',
  TRANSFER_NOT_FOUND: 'TRANSFER_NOT_FOUND',
  TRANSFER_EXPIRED: 'TRANSFER_EXPIRED',
  TRANSFER_TARGET_GOV_LOW: 'TRANSFER_TARGET_GOV_LOW',
  TRANSFER_DURABILITY_LOW: 'TRANSFER_DURABILITY_LOW',
  TRANSFER_UNDER_ATTACK: 'TRANSFER_UNDER_ATTACK',
  TRANSFER_IN_TRUCE: 'TRANSFER_IN_TRUCE',
  TRANSFER_FORBIDDEN: 'TRANSFER_FORBIDDEN',
  /** 联盟集结错误码（v167，AISLG-348） */
  RALLY_NOT_FOUND: 'RALLY_NOT_FOUND',
  RALLY_LIMIT: 'RALLY_LIMIT',
  RALLY_FULL: 'RALLY_FULL',
  RALLY_ALREADY_JOINED: 'RALLY_ALREADY_JOINED',
  RALLY_NOT_JOINED: 'RALLY_NOT_JOINED',
  RALLY_INVALID_STATUS: 'RALLY_INVALID_STATUS',
  RALLY_EMPTY: 'RALLY_EMPTY',
  RALLY_NO_ARRIVED_MEMBERS: 'RALLY_NO_ARRIVED_MEMBERS',
  RALLY_TARGET_INVALID: 'RALLY_TARGET_INVALID',
  RALLY_FORBIDDEN: 'RALLY_FORBIDDEN',
  /** 联盟资源求助与捐助错误码（v168，AISLG-350） */
  HELP_NOT_FOUND: 'HELP_NOT_FOUND',
  HELP_REQUEST_EXISTS: 'HELP_REQUEST_EXISTS',
  HELP_COOLDOWN: 'HELP_COOLDOWN',
  HELP_DAILY_LIMIT: 'HELP_DAILY_LIMIT',
  HELP_SINGLE_LIMIT: 'HELP_SINGLE_LIMIT',
  HELP_EXPIRED: 'HELP_EXPIRED',
  HELP_INVALID_STATUS: 'HELP_INVALID_STATUS',
  HELP_SELF_DONATE: 'HELP_SELF_DONATE',
  HELP_GOVERNMENT_TOO_LOW: 'HELP_GOVERNMENT_TOO_LOW',
  HELP_JOIN_TIME_TOO_SHORT: 'HELP_JOIN_TIME_TOO_SHORT',
  HELP_AMOUNT_EXCEEDS_REMAINING: 'HELP_AMOUNT_EXCEEDS_REMAINING',
  /** 本周主动免战已用过（v38，AISLG-122；每周一次），响应附 nextAvailableAt 与 retryAfterSeconds */
  TRUCE_WEEKLY_USED: 'TRUCE_WEEKLY_USED',
  /** 没有生效中的主动免战可解除（v71，AISLG-190） */
  TRUCE_NOT_ACTIVE: 'TRUCE_NOT_ACTIVE',
  /** 城池处于被动免战（城池被攻破后的城级保护）中，不能主动解除（v71，AISLG-190；响应附 until 与 retryAfterSeconds） */
  PASSIVE_TRUCE_NOT_CANCELLABLE: 'PASSIVE_TRUCE_NOT_CANCELLABLE',
  /** 该野地刚换主人，处于保护期（v39，AISLG-123：被抢占后 1 小时基准随缩放，期间玩家与 NPC 都不能再抢），
   *  响应附 until 与 retryAfterSeconds */
  TILE_PROTECTED: 'TILE_PROTECTED',
  /** 微信 ticket 不存在、已过期、已被扫 / 已用过，或确认方不是扫码的那条连接（v43） */
  WX_TICKET_INVALID: 'WX_TICKET_INVALID',
  /** 微信 jscode2session 换 openid 失败：code 过期或已被使用（v43） */
  WX_CODE_INVALID: 'WX_CODE_INVALID',
  /** 绑定微信时，该微信已绑了别的账号，或当前账号已绑了别的微信（v43） */
  WX_ALREADY_BOUND: 'WX_ALREADY_BOUND',
  /** 微信接口调用失败，或服务端没配置微信小游戏 AppID / AppSecret（v43） */
  WX_UNAVAILABLE: 'WX_UNAVAILABLE',
  /** Google 登录暂不可用：服务端没配置 Client ID，或连不上 Google 公钥服务（v44） */
  GOOGLE_UNAVAILABLE: 'GOOGLE_UNAVAILABLE',
  /** Google 登录凭证（ID Token）无效：伪造、过期、签名不对或不是发给本应用的（v44） */
  GOOGLE_CREDENTIAL_INVALID: 'GOOGLE_CREDENTIAL_INVALID',
  /** 绑定 Google 时，该 Google 账号已绑了别的号，或当前账号已绑了别的 Google 账号（v44） */
  GOOGLE_ALREADY_BOUND: 'GOOGLE_ALREADY_BOUND',
  /** GitHub 登录暂不可用：服务端没配置 GitHub OAuth App 凭证，或调 GitHub 接口失败（v45） */
  GITHUB_UNAVAILABLE: 'GITHUB_UNAVAILABLE',
  /** 一次性登录码无效 / 已过期 / 已被使用（v45：OAUTH_REDEEM 的 code 只能用一次，60 秒有效） */
  OAUTH_CODE_INVALID: 'OAUTH_CODE_INVALID',
  /** 绑定 GitHub 时，该 GitHub 账号已绑了别的号，或当前账号已绑了别的 GitHub 账号（v45） */
  GITHUB_ALREADY_BOUND: 'GITHUB_ALREADY_BOUND',
  LINUXDO_UNAVAILABLE: 'LINUXDO_UNAVAILABLE',
  LINUXDO_ALREADY_BOUND: 'LINUXDO_ALREADY_BOUND',
  /** Linux.do 微应用服务未开启或当前连接非微应用环境（v113，AISLG-261） */
  MAPP_UNAVAILABLE: 'MAPP_UNAVAILABLE',
  /** Linux.do 论坛信任等级低于准入门槛（v113，AISLG-261） */
  MAPP_TRUST_LEVEL_LOW: 'MAPP_TRUST_LEVEL_LOW',
  /** Linux.do 微应用平台令牌无效或缺失（v113，AISLG-261：握手验证失败走 HTTP 401，此码为已建连接兜底） */
  MAPP_TOKEN_INVALID: 'MAPP_TOKEN_INVALID',
  /** 请求过于频繁（v43：二维码生成 / Google 登录尝试 / GitHub 授权发起均按 IP 限频，20 次/分钟） */
  RATE_LIMITED: 'RATE_LIMITED',
  // AGENT_TOKEN_LIMIT（v43，多令牌上限）已随 v46 移除：每账号一个永久令牌，无上限概念。
  /** 聊天：主城官府未达世界频道发言门槛（v51，官府 ≥ 3 级） */
  CHAT_GOVERNMENT_TOO_LOW: 'CHAT_GOVERNMENT_TOO_LOW',
  /** 聊天：账号被运营禁言（v51），响应附 until */
  CHAT_MUTED: 'CHAT_MUTED',
  /** 聊天：对方已屏蔽你，不能发私聊（v51） */
  CHAT_BLOCKED: 'CHAT_BLOCKED',
  /** 聊天：同一频道发言过快（v51，每 10 秒一条），响应附 retryAfterSeconds */
  CHAT_RATE_LIMITED: 'CHAT_RATE_LIMITED',
  /** 昵称已被其他账号占用（v52，SET_NICKNAME；昵称即账号 username，全服唯一） */
  NICKNAME_TAKEN: 'NICKNAME_TAKEN',
  /** 竞技场：还没入榜（先 SET_ARENA_LINEUP 保存阵容）或阵容里一名武将都没有（v53，AISLG-145） */
  ARENA_NOT_JOINED: 'ARENA_NOT_JOINED',
  /** 竞技场：对手席位不存在，或名次已变化不在可挑战范围内（v53；须比自己靠前且差距 ≤ 10 名） */
  ARENA_TARGET_INVALID: 'ARENA_TARGET_INVALID',
  /** 竞技场：今日挑战次数已用完（v53），响应附 nextDayAt 与 retryAfterSeconds */
  ARENA_NO_CHALLENGES: 'ARENA_NO_CHALLENGES',
  /** 竞技场：对手今日被挑战的次数已达上限（v53），响应附 nextDayAt 与 retryAfterSeconds */
  ARENA_TARGET_BUSY: 'ARENA_TARGET_BUSY',
  /** 竞技场：刚挑战过同一个对手，冷却中（v53），响应附 retryAfterSeconds */
  ARENA_PAIR_COOLDOWN: 'ARENA_PAIR_COOLDOWN',
  /** 将星塔：已全部通关，没有可挑战的层（v55，AISLG-146） */
  STAR_TOWER_CLEARED: 'STAR_TOWER_CLEARED',
  /** 将星塔：账号还没有城，首通金币无处入账，不能挑战（v55，AISLG-146） */
  STAR_TOWER_NO_CITY: 'STAR_TOWER_NO_CITY',
  /** 将星塔：阵容里一名武将都没有，先保存阵容（SET_ARENA_LINEUP）（v55，AISLG-146） */
  STAR_TOWER_NO_LINEUP: 'STAR_TOWER_NO_LINEUP',
  /** 公告：不存在、已撤回、未到生效时间或不属于本站（v60，AISLG-162） */
  ANNOUNCEMENT_NOT_FOUND: 'ANNOUNCEMENT_NOT_FOUND',
  /** 换季维护中（v65，AISLG-134）：除 GET_SEASON 与登录相关协议外的请求一律返回，响应附 retryAfterSec（秒） */
  MAINTENANCE: 'MAINTENANCE',
  /** 联盟：联盟名不合法（长度不在 2–8 字、含屏蔽词或有首尾空白）（v66，AISLG-181） */
  ALLIANCE_NAME_INVALID: 'ALLIANCE_NAME_INVALID',
  /** 联盟：联盟名已被占用（v66，AISLG-181；全服唯一，忽略大小写） */
  ALLIANCE_NAME_TAKEN: 'ALLIANCE_NAME_TAKEN',
  /** 联盟：主城官府等级不够创建联盟（v66，AISLG-181；需 ≥ 5 级），响应附 required / current */
  ALLIANCE_GOVERNMENT_TOO_LOW: 'ALLIANCE_GOVERNMENT_TOO_LOW',
  /** 联盟：已经在一个联盟里（v66，AISLG-181） */
  ALLIANCE_ALREADY_IN: 'ALLIANCE_ALREADY_IN',
  /** 联盟：你不在任何联盟里（v66，AISLG-181） */
  ALLIANCE_NOT_IN: 'ALLIANCE_NOT_IN',
  /** 联盟：联盟不存在，或申请 / 邀请 / 目标成员不存在（v66，AISLG-181） */
  ALLIANCE_NOT_FOUND: 'ALLIANCE_NOT_FOUND',
  /** 联盟：退出 / 被踢 / 解散后的冷却中，不能创建也不能加入（v66，AISLG-181），响应附 until 与 retryAfterSeconds */
  ALLIANCE_COOLDOWN: 'ALLIANCE_COOLDOWN',
  /** 联盟：成员已满（成员数 + 待处理邀请数 ≥ 上限）（v66，AISLG-181） */
  ALLIANCE_FULL: 'ALLIANCE_FULL',
  /** 联盟：当前职位没有这个权限，或目标职位不允许被你操作（v66，AISLG-181） */
  ALLIANCE_FORBIDDEN: 'ALLIANCE_FORBIDDEN',
  /** 联盟：副盟主人数已达上限（v66，AISLG-181） */
  ALLIANCE_ROLE_FULL: 'ALLIANCE_ROLE_FULL',
  /** 联盟：盟主在盟里还有其他成员时不能直接退出，请先转让盟主或解散（v66，AISLG-181） */
  ALLIANCE_LEADER_MUST_TRANSFER: 'ALLIANCE_LEADER_MUST_TRANSFER',
  /** 联盟：已经有一条待处理的申请，先撤回再申请别的联盟（v66，AISLG-181） */
  ALLIANCE_REQUEST_EXISTS: 'ALLIANCE_REQUEST_EXISTS',
  /** 联盟：目标是盟友（同一联盟成员）的城池 / 野地，不能攻击、抢占、占领或侦察（v67，AISLG-182）；运输、增援、调兵不受限 */
  ALLY_NOT_ATTACKABLE: 'ALLY_NOT_ATTACKABLE',
  /** 联盟：标记已满（同一联盟同时最多 20 个有效标记），响应附 limit、until（最早一个标记的到期时刻）与 retryAfterSeconds（v69，AISLG-184） */
  ALLIANCE_MARK_LIMIT: 'ALLIANCE_MARK_LIMIT',
  /** 联盟：同一格子已经有一个有效标记，不能重复标记（v69，AISLG-184） */
  ALLIANCE_MARK_EXISTS: 'ALLIANCE_MARK_EXISTS',
  /** 城防器械：城墙未建（器械只能囤在城墙里），响应附 cap（v73，AISLG-193） */
  WALL_NOT_BUILT: 'WALL_NOT_BUILT',
  /** 城防器械：库存 + 在造 + 本次数量超过上限（城墙等级 × 60），响应附 cap / stock / pending（v73，AISLG-193） */
  DEFENSE_STOCK_FULL: 'DEFENSE_STOCK_FULL',
  /** 城防器械：打造队列已满（1 条在造 + 2 条排队）（v73，AISLG-193） */
  DEFENSE_QUEUE_FULL: 'DEFENSE_QUEUE_FULL',
  /** 城防器械：没有可取消的打造条目（已完成 / 已取消 / 不属于本账号）（v73，AISLG-193） */
  DEFENSE_NOT_CANCELLABLE: 'DEFENSE_NOT_CANCELLABLE',
  /** 协防：目标城不是盟友的城（v74，AISLG-194） */
  ASSIST_NOT_ALLY: 'ASSIST_NOT_ALLY',
  /** 协防：目标城已接收 5 支协防部队，或本账号对同一座城已有 1 支（含在途）（v74，AISLG-194） */
  ASSIST_LIMIT: 'ASSIST_LIMIT',
  /** 协防：协防部队不存在、已返回，或不属于你（v74，AISLG-194） */
  ASSIST_NOT_FOUND: 'ASSIST_NOT_FOUND',
  /** 剧本战场：主城官府等级不足报名门槛（v75，AISLG-198；需 ≥ 5 级，附 required / current） */
  BATTLEFIELD_GOVERNMENT_TOO_LOW: 'BATTLEFIELD_GOVERNMENT_TOO_LOW',
  /** 剧本战场：当前不在报名期（未开始 / 已开战）（v75，AISLG-198） */
  BATTLEFIELD_SIGNUP_CLOSED: 'BATTLEFIELD_SIGNUP_CLOSED',
  /** 剧本战场：本场已经报过名（v75） */
  BATTLEFIELD_ALREADY_JOINED: 'BATTLEFIELD_ALREADY_JOINED',
  /** 剧本战场：没有报名，不能入场 / 操作队伍（v75） */
  BATTLEFIELD_NOT_JOINED: 'BATTLEFIELD_NOT_JOINED',
  /** 剧本战场：该阵营报名人数已达另一方 1.5 倍且多出 5 人以上，暂停报名（v75，附 limit / count） */
  BATTLEFIELD_CAMP_FULL: 'BATTLEFIELD_CAMP_FULL',
  /** 剧本战场：已开战，不能再入场（v75） */
  BATTLEFIELD_ENTRY_CLOSED: 'BATTLEFIELD_ENTRY_CLOSED',
  /** 剧本战场：本场已经入过场（v75） */
  BATTLEFIELD_ALREADY_ENTERED: 'BATTLEFIELD_ALREADY_ENTERED',
  /** 剧本战场：带入部队人口超过 3000（v75，附 limit / current） */
  BATTLEFIELD_POPULATION_LIMIT: 'BATTLEFIELD_POPULATION_LIMIT',
  /** 剧本战场：每人最多 3 支队伍（v75） */
  BATTLEFIELD_SQUAD_LIMIT: 'BATTLEFIELD_SQUAD_LIMIT',
  /** 剧本战场：队伍不存在、已阵亡或不属于你（v75） */
  BATTLEFIELD_SQUAD_NOT_FOUND: 'BATTLEFIELD_SQUAD_NOT_FOUND',
  /** 剧本战场：队伍正在行军，等到达后再下命令（v75） */
  BATTLEFIELD_SQUAD_BUSY: 'BATTLEFIELD_SQUAD_BUSY',
  /** 剧本战场：目标不可达（河只能从 3 处渡口过，或坐标越界）（v75） */
  BATTLEFIELD_UNREACHABLE: 'BATTLEFIELD_UNREACHABLE',
  /** 剧本战场：战场不在进行中（v75） */
  BATTLEFIELD_NOT_ACTIVE: 'BATTLEFIELD_NOT_ACTIVE',
  /** 剧本战场：本场该商品已达到限购（v75，附 limit） */
  BATTLEFIELD_SHOP_LIMIT: 'BATTLEFIELD_SHOP_LIMIT',
  /** 剧本战场：战场军功余额不足（v75，附 cost / balance） */
  BATTLEFIELD_MERIT_INSUFFICIENT: 'BATTLEFIELD_MERIT_INSUFFICIENT',
  /** 剧本战场：目标坐标与据点 id 都没给或对不上（v75） */
  BATTLEFIELD_TARGET_INVALID: 'BATTLEFIELD_TARGET_INVALID',
  /** 剧本战场：前置关卡还没打下，这个据点暂不能攻打（v80，讨伐董卓；附 unlockAfter 据点 id） */
  BATTLEFIELD_STRONGHOLD_LOCKED: 'BATTLEFIELD_STRONGHOLD_LOCKED',
  /** 剧本战场：当前风向不允许这个技能（v80，赤壁火攻需东南风；附 wind / required） */
  BATTLEFIELD_WIND_MISMATCH: 'BATTLEFIELD_WIND_MISMATCH',
  /** 剧本战场：火攻冷却中，同一目标 2 小时一次（v80，附 nextAt） */
  BATTLEFIELD_FIRE_COOLDOWN: 'BATTLEFIELD_FIRE_COOLDOWN',
  /** 剧本战场：连锁战船仍在生效，不能重复连锁（v80，附 chainUntil） */
  BATTLEFIELD_CHAIN_ACTIVE: 'BATTLEFIELD_CHAIN_ACTIVE',
  /** 剧本战场：本场剧本没有这个技能，或阵营不对（v80：火攻须孙刘方、连锁须曹方） */
  BATTLEFIELD_SKILL_UNAVAILABLE: 'BATTLEFIELD_SKILL_UNAVAILABLE',
  /** 剧本战场：未带兵入场，不能使用技能（v80） */
  BATTLEFIELD_NOT_ENTERED: 'BATTLEFIELD_NOT_ENTERED',
  /** 联盟外交：友盟 / 敌对数量已达上限（v77，AISLG-195；友盟 2、敌对 5） */
  DIPLOMACY_LIMIT: 'DIPLOMACY_LIMIT',
  /** 联盟外交：解除友好后的冷却中，暂时不能再次结好（v77，响应附 refriendAfter / retryAfterSeconds） */
  DIPLOMACY_COOLDOWN: 'DIPLOMACY_COOLDOWN',
  /** 联盟外交：与目标联盟已经是该关系（或已有待处理邀请）（v77） */
  DIPLOMACY_EXISTS: 'DIPLOMACY_EXISTS',
  /** 联盟外交：友好邀请不存在、已过期或已处理（v77） */
  DIPLOMACY_INVITE_NOT_FOUND: 'DIPLOMACY_INVITE_NOT_FOUND',
  /** 洛阳：不在争夺窗口内（北京时间每周六 21:00–23:00），响应附 nextOpenAt / retryAfterSeconds（v79，AISLG-200） */
  LUOYANG_CLOSED: 'LUOYANG_CLOSED',
  /** 洛阳：你所在联盟不是洛阳之主，不能发布政令（v79） */
  DECREE_NOT_HOLDER: 'DECREE_NOT_HOLDER',
  /** 洛阳：政令冷却中（每 7 天一次），响应附 nextAt / retryAfterSeconds（v79） */
  DECREE_COOLDOWN: 'DECREE_COOLDOWN',
  /** 交易所：主城官府不足 5 级，或账号仍在新手保护期（v78，AISLG-196） */
  MARKET_LOCKED: 'MARKET_LOCKED',
  /** 交易所：单价超出允许范围（资源 0.5–2、金币 0.125–0.5），响应附 min / max（v78） */
  PRICE_OUT_OF_RANGE: 'PRICE_OUT_OF_RANGE',
  /** 交易所：同时挂单已达 5 张（v78） */
  ORDER_LIMIT: 'ORDER_LIMIT',
  /** 交易所：当日成交额度不足，响应附 limit / used / remaining（v78） */
  DAILY_TRADE_LIMIT: 'DAILY_TRADE_LIMIT',
  /** 交易所：挂单不存在、已售罄、已过期或不属于你（v78） */
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  /** 交易所：这张挂单只卖给盟友（v78） */
  MARKET_ALLY_ONLY: 'MARKET_ALLY_ONLY',
  /** 交易所：挂单不可撤回（已售罄 / 已过期）（v78） */
  ORDER_NOT_CANCELLABLE: 'ORDER_NOT_CANCELLABLE',
  /** 爵位：占领名城需要大夫（爵位序号 3），响应附 required / current（v76，AISLG-197） */
  NOBILITY_TOO_LOW: 'NOBILITY_TOO_LOW',
  /** 爵位：今日俸禄已领（v76，北京日每天一次） */
  NOBILITY_SALARY_CLAIMED: 'NOBILITY_SALARY_CLAIMED',
  /** 爵位：平民没有俸禄，先攒声望升爵（v76） */
  NOBILITY_SALARY_NONE: 'NOBILITY_SALARY_NONE',
  /** 计谋：施计武将冷却未结束（v86，AISLG-211；施计后 1 小时基准随缩放），响应附 retryAfterSeconds */
  HERO_STRATAGEM_COOLDOWN: 'HERO_STRATAGEM_COOLDOWN',
  /** 计谋：武将不在家（历练中 / 重伤中 / 随队出征中），不能施计（v86，AISLG-211；附 reason） */
  HERO_NOT_AVAILABLE: 'HERO_NOT_AVAILABLE',
  /** 计谋：目标处于新手保护或免战期，不能对其施进攻类计谋（v86，AISLG-211；附 until / retryAfterSeconds） */
  TARGET_PROTECTED: 'TARGET_PROTECTED',
  /** 计谋：自己的主动免战生效中，不能施进攻类计谋（v86，AISLG-211；同不能出兵打玩家） */
  TRUCE_ACTIVE: 'TRUCE_ACTIVE',
  /** 计谋：目标是同盟或友盟成员，不能对其施进攻类计谋（v86，AISLG-211） */
  ALLY_TARGET: 'ALLY_TARGET',
  /** 计谋：目标不合法（城 / 行军不存在、不属于本账号、不是敌方部队、不是返程行军等；v86，AISLG-211） */
  INVALID_TARGET: 'INVALID_TARGET',
  /** 计谋：对应类别的计谋令不足（v86，AISLG-211；成功失败都扣令，令只能用战场军功兑换；附 tokenKind / have） */
  STRATAGEM_TOKEN_SHORT: 'STRATAGEM_TOKEN_SHORT',
  /** 计谋：计谋令持有数已达上限，战场商店兑换被拒且不扣军功（v86；附 tokenKind / have / limit） */
  STRATAGEM_TOKEN_FULL: 'STRATAGEM_TOKEN_FULL',
  /** 计谋：这座城中了十面埋伏，不能派出任何部队（v86，AISLG-211；出征 / 调兵 / 运输 / 侦察 / 协防 / 入场均被拒；召回不受影响；附 retryAfterSeconds） */
  CITY_AMBUSHED: 'CITY_AMBUSHED',
  /** 礼金不足（v89，AISLG-221）：扣除失败，余额与其他数据都不变（响应附 balance） */
  INSUFFICIENT_GIFT: 'INSUFFICIENT_GIFT',
  /** 元宝不足（v108，AISLG-251）：扣除失败，余额与其他数据都不变（响应附 balance / cost） */
  INSUFFICIENT_INGOT: 'INSUFFICIENT_INGOT',
  /** 充值商品不存在（v108，AISLG-251）：productId 不在服务端商品表里（目前只有 topup_199） */
  TOPUP_PRODUCT_INVALID: 'TOPUP_PRODUCT_INVALID',
  /** 本月（UTC 自然月）成功充值已达上限 10 次，拒绝创建订单（v108，AISLG-251；响应附 limit / used） */
  TOPUP_MONTHLY_LIMIT: 'TOPUP_MONTHLY_LIMIT',
  /** 最近 1 小时创建的订单已达上限 5 个，拒绝创建（v108，AISLG-251；响应附 limit / used） */
  TOPUP_TOO_MANY_PENDING: 'TOPUP_TOO_MANY_PENDING',
  /** 充值渠道不可用（v108，AISLG-251）：服务端没配商户密钥 / 商品 id，或调用渠道失败——前端把充值按钮置灰 */
  TOPUP_UNAVAILABLE: 'TOPUP_UNAVAILABLE',
  /** 兑换码无效（v109，AISLG-253）：码不存在、格式不对（规范化后不是 16 位）、批次已停用 */
  CODE_INVALID: 'CODE_INVALID',
  /** 兑换码所属批次已过期（v109，AISLG-253） */
  CODE_EXPIRED: 'CODE_EXPIRED',
  /** 一次性码已被兑换（v109，AISLG-253；兑换后作废） */
  CODE_USED: 'CODE_USED',
  /** 本账号已经兑换过这个通用码（v109，AISLG-253；AISLG-256 起只在通用码出现，一次性的同批其它码可以继续兑） */
  CODE_BATCH_CLAIMED: 'CODE_BATCH_CLAIMED',
  /** 通用码的兑换人数已达上限（v109，AISLG-253；附 limit / used） */
  CODE_EXHAUSTED: 'CODE_EXHAUSTED',
  /** 输错次数太多（v109，AISLG-253）：每账号每小时最多失败 10 次，超过后 1 小时内所有兑换请求返回本码（附 retryAfterSeconds） */
  CODE_RATE_LIMITED: 'CODE_RATE_LIMITED',
  /** 道具不足（v90，AISLG-222）：消耗失败，数量不变（附 itemId、count） */
  INSUFFICIENT_ITEM: 'INSUFFICIENT_ITEM',
  /** 道具堆叠上限（v90，AISLG-222）：购买后会超过 stackMax，不扣礼金（附 stackMax、have、canBuy） */
  ITEM_STACK_FULL: 'ITEM_STACK_FULL',
  /** 道具单价已变（v90，AISLG-222）：expectedPrice 与当前单价不一致，不扣不改（附 price 当前单价） */
  ITEM_PRICE_CHANGED: 'ITEM_PRICE_CHANGED',
  /** 该道具不能直接使用（v126，AISLG-291：USE_ITEM 只支持 advisor_order） */
  ITEM_NOT_USABLE: 'ITEM_NOT_USABLE',
  /** 幕僚令额外连接数已满（总数上限 10 条）或无进行中赛季 / 赛季已结束（v126 AISLG-291；v163 AISLG-344 改义）：不消耗、不改动（附 reason / seasonEndsAt / remainSeconds / agentSlotUntil / agentSlotCount / agentConnLimit） */
  ADVISOR_ORDER_MAX_DURATION: 'ADVISOR_ORDER_MAX_DURATION',
  /** 本赛季通商令已生效，不可叠加（v168，AISLG-349）：不消耗、不改动 */
  TRADE_PERMIT_ACTIVE: 'TRADE_PERMIT_ACTIVE',
  /** 当前无进行中赛季或本赛季已结束，无法使用通商令（v168，AISLG-349）：不消耗、不改动 */
  TRADE_PERMIT_NO_SEASON: 'TRADE_PERMIT_NO_SEASON',
  /** 能工巧匠令目标无效（v170，AISLG-363）：建造条目不存在 / 不属于本账号 / 与 cityId 不匹配 / 建筑类型不在四种资源建筑与官府；不消耗、不改动 */
  ARTISAN_ORDER_TARGET_INVALID: 'ARTISAN_ORDER_TARGET_INVALID',
  /** 能工巧匠令目标不是在施工的任务（v170，AISLG-363）：仅排队、已完成 / 已取消，或已到到期时刻待 Worker 结算；不消耗、不改动 */
  ARTISAN_ORDER_TARGET_NOT_ACTIVE: 'ARTISAN_ORDER_TARGET_NOT_ACTIVE',
  /** 能工巧匠令今日使用次数已达上限 10 张（v170，AISLG-363）：不消耗、不改动（附 limit / used / remaining / resetAt） */
  ARTISAN_ORDER_DAILY_LIMIT: 'ARTISAN_ORDER_DAILY_LIMIT',
  /** 迁城：固定城不能迁（v143，AISLG-316）：固定城保留历史名称与编号，坐标不可移动 */
  MOVE_CITY_FIXED: 'MOVE_CITY_FIXED',
  /** 迁城：名城不能迁（v91，AISLG-220） */
  MOVE_CITY_FAMOUS: 'MOVE_CITY_FAMOUS',
  /** 迁城：本城有军队在外（出征 / 返程 / 运输 / 调兵行军，或派去别人城里的协防）（v91；附 count） */
  MOVE_CITY_ARMY_OUTSIDE: 'MOVE_CITY_ARMY_OUTSIDE',
  /** 迁城：本城有盟友驻军协防（v91；附 count，须对方先召回或城主用 DISMISS_ASSIST 遣返） */
  MOVE_CITY_HAS_ALLY_FORCE: 'MOVE_CITY_HAS_ALLY_FORCE',
  /** 迁城：本城或其名下野地有敌情（行军指向、未结 NPC 来袭）（v91） */
  MOVE_CITY_IN_BATTLE: 'MOVE_CITY_IN_BATTLE',
  /** 迁城：目标格不是无主空野地（NPC 城、他人城池、已被占领的野地、主城 / 分城格等）（v91） */
  MOVE_CITY_TILE_INVALID: 'MOVE_CITY_TILE_INVALID',
  /** 迁城：目标格刚被别人抢先占走（并发），令未扣（v91） */
  MOVE_CITY_TILE_TAKEN: 'MOVE_CITY_TILE_TAKEN',
  /** 迁城：离他人城池格不足 3 格（v91） */
  MOVE_CITY_TOO_CLOSE: 'MOVE_CITY_TOO_CLOSE',
  /** 迁城：随机选址时世界已无可用空野地（v91） */
  MOVE_CITY_NO_SPACE: 'MOVE_CITY_NO_SPACE',
  /** 指定坐标迁城后，玩家目标、受限特殊目标及协防 / 战场入场受限（v142；附 retryAfterSeconds、moveLockUntil） */
  MOVE_CITY_ATTACK_LOCK: 'MOVE_CITY_ATTACK_LOCK',
  /** v92（AISLG-224）：查询未探索的地块（迷雾未开放该格；GET_TILE 用） */
  TILE_UNEXPLORED: 'TILE_UNEXPLORED',
  /** v92（AISLG-224）：聊天坐标卡片指向未探索的格 */
  CHAT_COORD_UNEXPLORED: 'CHAT_COORD_UNEXPLORED',
  /** v92（AISLG-224）：高级迁城令指定的坐标未探索（也不在实时视野内） */
  MOVE_CITY_TILE_UNEXPLORED: 'MOVE_CITY_TILE_UNEXPLORED',
  /** 野地设施：目标格不是本账号占领的野地（城池 / NPC 城 / 无主地 / 别人的野地）（v97，AISLG-232） */
  FACILITY_TILE_INVALID: 'FACILITY_TILE_INVALID',
  /** 野地设施：这块地的设施已满级（v97，AISLG-232） */
  FACILITY_MAX_LEVEL: 'FACILITY_MAX_LEVEL',
  /** 野地设施：这块地正在建造 / 升级中（v97，AISLG-232；同一块地同一时间只能有一个） */
  FACILITY_BUILDING: 'FACILITY_BUILDING',
  /** 野地设施：这座城名下的望楼已达上限（每城 2 座）（v97，AISLG-232；附 limit / count） */
  FACILITY_LIMIT: 'FACILITY_LIMIT',
  /** 五方势力：目标是势力老巢（v99，AISLG-239）——老巢本单只能查询、不能出征（MARCH / SCOUT 拒绝；AISLG-241 另行开放） */
  FACTION_LAIR_TARGET: 'FACTION_LAIR_TARGET',
  /** 服务端内部错误 */
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * 声明式登录类型：由连接在登录时自行声明并绑定到连接，
 * 不是可独立验证的两个身份（见 docs/phase-1-mvp.md「身份边界」）。
 */
export type InitiatorRole = 'player' | 'agent';

export function isInitiatorRole(value: unknown): value is InitiatorRole {
  return value === 'player' || value === 'agent';
}

export interface Resources {
  gold: number;
  wood: number;
  food: number;
  stone: number;
  iron: number;
}

/** Resources 的全部字段（遍历成本 / 校验时使用，勿用 Object.keys 于具体对象） */
export const RESOURCE_KEYS = ['gold', 'wood', 'food', 'stone', 'iron'] as const;

/**
 * 第一期可建造的建筑类型（docs/phase-1-launch-scope.md「城池、建筑与经济」，每种同城限一座）：
 * 四种资源生产建筑 + 民房 / 官府 / 军营 / 仓库 / 城墙；v27（AISLG-77）起加书院（科技研究）；v30（AISLG-80~83）起加校场 / 烽火台 / 驿站 / 箭塔。数值与成本见 common/src/rules.ts 的 BUILDING_INFO。
 */
export const BUILDING_KINDS = [
  'farm',
  'lumber_mill',
  'quarry',
  'iron_mine',
  'house',
  'government',
  'barracks',
  'warehouse',
  'wall',
  'academy',
  'parade_ground',
  'beacon',
  'post_station',
  'arrow_tower',
  'tavern',
] as const;

export type BuildingKind = (typeof BUILDING_KINDS)[number];

export function isBuildingKind(value: unknown): value is BuildingKind {
  return typeof value === 'string' && (BUILDING_KINDS as readonly string[]).includes(value);
}

/** 按建筑类型统计的当前状态（数量或等级）：单实例规则下数量为 0/1，等级 0 = 未建造 */
export type BuildingCounts = Record<BuildingKind, number>;



// ---- 消息帧 ----

/** 客户端请求帧：op + 可选 seq（服务端原样带回用于关联）+ 可选 data */
export interface ClientFrame {
  op: number;
  seq?: number;
  data?: Record<string, unknown>;
}

export interface ErrorBody {
  code: ErrorCode;
  message: string;
}

/** 服务端响应帧：op 与请求一致 */
export interface ResponseFrame {
  rateLimit?: import('./rate-limit-config').RateLimitInfo;
  op: number;
  seq?: number;
  ok: boolean;
  data?: Record<string, unknown>;
  error?: ErrorBody;
}

/** 服务端推送帧：无 seq，data 按协议号解释。
 *  eventId（v21，AISLG-37）：推送去重键，账号维度单调递增——同一次业务事件
 *  扇出到该账号多连接时各连接收到相同 eventId；客户端记住已见最大 eventId
 *  做幂等去重，跳号提示漏推（转 GET_EVENTS 补拉）。eventId 不等于事件表的
 *  事件 id，两者不可互换使用。 */
export interface PushFrame {
  op: number;
  push: true;
  /** 推送去重键（v21，由服务端在扇出时注入，客户端不必校验存在性——旧推送无此字段） */
  eventId?: number;
  data: Record<string, unknown>;
}

// ---- 各协议的载荷结构 ----

export interface LoginRequestData {
  username: string;
  password: string;
  /** 本次是否以 Agent 身份登录 */
  asAgent: boolean;
  /** 可选（v179）。false 关闭本条连接的业务推送，默认 true。 */
  subscribePushes?: boolean;
  /**
   * 会话令牌登录方式（与 password 互斥）：提供 token 时不校验用户名密码，
   * 账号由服务端从会话解析。用于持久保存令牌后的免密自动登录。
   */
  token?: string;
  /** 可选（v32）：调用方手上 agent-api.md 的协议版本；低于当前版本时 Agent 连接的响应附 docNotice */
  docVersion?: number;
  /**
   * 可选（v50，AISLG-133）：Agent 自报的驱动模型名（如 claude-opus-5-5、gpt-5、自己写的
   * 脚本名），1..64 字符（超长截断）。仅 asAgent=true 时生效并记到账号（以最近一次声明
   * 为准，不填保留上次）；自报不验证，仅用于排行榜展示（标注「自报」）。玩家登录忽略。
   */
  agentModel?: string;
}

export interface LoginResponseData {
  accountId: string;
  username: string;
  role: InitiatorRole;
  /** 会话令牌：密码登录返回新签发的令牌；令牌登录原样返回（已滑动续期） */
  sessionToken: string;
  /** 会话过期时间（ISO 8601）；每次令牌登录成功都会续期 */
  expiresAt: string;
  /** 服务端当前协议版本（v32） */
  protocolVersion: number;
  /** 文档更新提示（v32，仅 Agent 连接；文档已是最新或玩家连接为 null） */
  docNotice: string | null;
  /** 当前赛季（v65，AISLG-134）：id 与本季结束时刻；登录时已惰性加入本赛季 */
  season: { id: number; endsAt: string };
}

export interface GetEventsRequestData {
  /** 返回条数上限，1..200，默认 50 */
  limit?: number;
  /** 与 sinceId 二选一：分页游标，返回 id 小于它的最新事件 */
  beforeId?: number;
  /** 与 beforeId 二选一：增量游标，返回 id 大于它的旧→新事件 */
  sinceId?: number;
  /** 可选（v166 AISLG-347）：服务端排除指定登录类型发起的事件（如 'agent'，保留系统事件 initiator=null 与玩家事件） */
  excludeInitiator?: InitiatorRole;
}

export interface GetAgentInfoResponseData {
  /** 账号第一次创建的时间（ISO 8601，v115 新增）：取 accounts.created_at，玩家与 Agent 连接取值相同；
   *  只读字段，不参与任何游戏规则 */
  accountCreatedAt: string;
  agentOnline: boolean;
  connections: Array<{ role: InitiatorRole; connectedAt: string }>;
  /** Agent 最近一次上报的计划（v10；从未上报为 null） */
  plan: AgentPlanView | null;
  // directive（玩家设置的作战方针快照，v23）已随 v49 移除：方针改为玩家与自己的 Agent 直接讨论。
  recentEvents: EventView[];
  /** 账号是否已绑定 Google（v44；服务端没配置 Google Client ID 时恒为 false） */
  googleBound: boolean;
  /** 账号是否已绑定 GitHub（v45；服务端没配置 GitHub OAuth App 时恒为 false） */
  githubBound: boolean;
  /** 绑定的 GitHub 用户名（v45；未绑定为 null） */
  githubLogin: string | null;
}

/** Agent 计划快照（v10）：自报的展示信息，未经验证、不参与游戏逻辑 */
export interface AgentPlanView {
  /** 下一步动作（Agent 自报；≤200 字符，空为 null） */
  nextAction: string | null;
  /** 整体计划（Agent 自报；≤500 字符，空为 null） */
  overallPlan: string | null;
  /** 最近一次上报时间（ISO 8601） */
  updatedAt: string;
}

export interface AgentStatusPushData {
  online: boolean;
  at: string;
}

/** AGENT_REPORT_PLAN（op 27）请求载荷：两段都可只更新其一；提供空串表示清除该段 */
export interface AgentReportPlanRequestData {
  /** 下一步动作，trim 后 0..200 字符（空串 = 清除；缺省 = 保持不变） */
  nextAction?: string;
  /** 整体计划，trim 后 0..500 字符（空串 = 清除；缺省 = 保持不变） */
  overallPlan?: string;
}

export interface AgentReportPlanResponseData {
  /** 更新后的计划快照（与 GET_AGENT_INFO 的 plan、PUSH_AGENT_PLAN 的 data 同构） */
  plan: AgentPlanView;
}

/** PUSH_AGENT_PLAN（op 2003）推送载荷：账号内任一 Agent 连接上报计划后，推给其他在线连接 */
export interface AgentPlanPushData extends AgentPlanView {}

export interface NpcAttackWarningPushData {
  attackId: string;
  x: number;
  y: number;
  /** wilderness = 袭击占领野地；city = 袭击主城 */
  target: 'wilderness' | 'city';
  /** 目标地形（仅野地袭击有值；主城为 null） */
  terrain: string | null;
  /** 袭击强度等级（野地 = 地块等级；主城 = 按守军战力推导的袭击等级） */
  level: number;
  armyMin: number;
  armyMax: number;
  /** 敌情详细度（v31，AISLG-81；由被袭击城的烽火台等级决定）：range 只给总兵力范围 / kinds 另给各兵种范围
   *  armyKinds / exact 另给精确编成 army；缺省视为 range（历史预警） */
  intel?: 'range' | 'kinds' | 'exact';
  /** 被袭击城的烽火台等级（v31；0 = 未建） */
  beaconLevel?: number;
  armyKinds?: Partial<Record<import('./protocol-army').TroopKind, { min: number; max: number }>>;
  army?: Partial<Record<import('./protocol-army').TroopKind, number>>;
  /** 预计到达时刻（ISO 8601；随 timeScale 缩放后的实际结算时刻） */
  arriveAt: string;
  /** v100（AISLG-240）：这次袭击属于哪家势力（不在任何势力范围内时没有这个字段，与上线前一致） */
  faction?: import('./protocol-faction').FactionBanner;
}

export type {
  ArmyCounts,
  RecruitView,
  TroopKind,
  DisbandTroopsRequestData,
  DisbandTroopsResponseData,
  RestoreTroopsRequestData,
  RestoreTroopsResponseData,
  ReleaseTroopsRequestData,
  ReleaseTroopsResponseData,
  TroopPoolKind,
  TroopPoolView,
  AccountTroopPoolsCityView,
  GetTroopPoolsResponseData,
} from './protocol-army';
export { TROOP_KINDS, isTroopKind } from './protocol-army';
import type { ArmyCounts, RecruitView } from './protocol-army';
export type {
  TerrainKind,
  TerrainResource,
  TileKind,
  ReserveView,
  TileView,
  TileDetailView,
  TileOwnerView,
  TerritoryView,
  MarchView,
  WorldMapRequestData,
  WorldMapResponseData,
  MapOverviewRequestData,
  MapOverviewResponseData,
  MapOverviewSide,
  GetTileRequestData,
  GetTileResponseData,
  MarchRequestData,
  MarchResponseData,
  RecallGarrisonRequestData,
  RecallGarrisonResponseData,
  MarchStatePushData,
  TileStatePushData,
  FamousTileView,
  NpcStockTier,
  RelicTier,
  RelicKind,
  RelicTileView,
  HeroSiteView,
  TileFacilityView,
  FacilityBuildingView,
  TerritoryFacilityView,
  VisibleMarchScale,
  VisibleMarchRelation,
  VisibleMarchOwnerView,
  VisibleMarchView,
  GetVisibleMarchesRequestData,
  GetVisibleMarchesResponseData,
} from './protocol-world';
export { TERRAIN_KINDS, isTerrainKind, TILE_KINDS, RELIC_KINDS } from './protocol-world';
export { VISIBLE_MARCH_LARGE_MIN, VISIBLE_MARCH_LIMIT, VISIBLE_MARCH_MEDIUM_MIN } from './protocol-world';
export type {
  BattleReportView,
  BattleReportCommentView,
  BattleRoundLogEntryView,
  BattleSideView,
  ScoutRequestData,
  ScoutResponseData,
  RecallMarchRequestData,
  RecallMarchResponseData,
  GetBattleReportsRequestData,
  GetBattleReportsResponseData,
  BattleReportPushData,
  AgentCommentReportRequestData,
  AgentCommentReportResponseData,
  BattleReportCommentPushData,
  ScoutIntel,
} from './protocol-battle';
export { MARCH_PURPOSES, isMarchPurpose, MARCH_TASKS, isMarchTask } from './protocol-battle';
export type { MarchPurpose, MarchTask } from './protocol-battle';
import type { MarchView, TerritoryView } from './protocol-world';

// 城池操作（建造 / 升级 / 取消 / 改名 / 重置 / 城池推送）的载荷类型在 protocol-city.ts；
// Agent 协作（日报 / 离线汇总）在 protocol-agent.ts；全服维度（播报 / 排行榜）
// 在 protocol-server.ts——原名再导出，既有 import 路径不变
export type {
  AgentDailyReportView,
  OfflineDigestView,
  GetOfflineReportResponseData,
  AgentDailyReportRequestData,
  AgentDailyReportResponseData,
} from './protocol-agent';
export type {
  ServerBroadcastType,
  ServerBroadcastCategory,
  ServerBroadcastView,
  GetServerBroadcastsRequestData,
  GetServerBroadcastsResponseData,
  ServerBroadcastPushData,
  LeaderboardKind,
  LeaderboardEntryView,
  ModelLeaderboardEntryView,
  GetLeaderboardResponseData,
} from './protocol-server';
export {
  SERVER_BROADCAST_TYPES,
  SERVER_BROADCAST_CATEGORIES,
  SERVER_BROADCAST_EVENT_TYPES,
  isServerBroadcastType,
  isServerBroadcastCategory,
  serverBroadcastCategory,
  LEADERBOARD_KINDS,
  isLeaderboardKind,
} from './protocol-server';
export type {
  GetStateRequestData,
  GetStateCityOnlyResponseData,
  BuildRequestData,
  UpgradeRequestData,
  BuildResponseData,
  BuildFarmResponseData,
  BuildStatePushData,
  CancelBuildRequestData,
  CancelBuildResponseData,
  RenameCityRequestData,
  RenameCityResponseData,
  CityStatePushData,
  ResetAccountRequestData,
  ResetAccountResponseData,
} from './protocol-city';

// 黄巾之乱（v29，AISLG-76）的载荷类型在 protocol-yt.ts，规则与数值在 yellow-turban.ts
export type {
  YtTileCampView,
  YtCampView,
  YtEventView,
  YtContributionView,
  YtRewardTierView,
  GetYellowTurbanResponseData,
  YellowTurbanPushData,
} from './protocol-yt';
export { YT_TIERS, isYtTier } from './yellow-turban';
export type { YtTier } from './yellow-turban';

// 移动目标（v28，AISLG-78）的载荷类型在 protocol-moving.ts，规则与数值在 moving-target.ts
export type { MovingTargetView, GetMovingTargetsResponseData, MovingTargetPushData } from './protocol-moving';
export { MOVING_KINDS, isMovingKind } from './moving-target';
export type {
  HeroView,
  HeroCandidateView,
  FamousClaimView,
  HeroStateView,
  GetHeroesRequestData,
  GetHeroesResponseData,
  RecruitHeroRequestData,
  RecruitHeroResponseData,
  DismissHeroRequestData,
  DismissHeroResponseData,
  AssignHeroRequestData,
  AssignHeroResponseData,
  HeroStatePushData,
} from './protocol-hero';
export type { MovingKind } from './moving-target';

// 竞技场（v53，AISLG-145）的载荷类型在 protocol-arena.ts，规则与数值在 arena.ts
export type {
  ArenaFighterView,
  ArenaOpponentView,
  ArenaTopEntryView,
  ArenaRulesView,
  ArenaStateView,
  GetArenaResponseData,
  SetArenaLineupRequestData,
  SetArenaLineupResponseData,
  ArenaChallengeRequestData,
  ArenaMatchView,
  ArenaChallengeResponseData,
  GetArenaReportsRequestData,
  GetArenaReportsResponseData,
  ArenaStatePushData,
} from './protocol-arena';
// 将星塔（v55，AISLG-146）的载荷类型在 protocol-star-tower.ts，规则与数值在 star-tower.ts
export type {
  StarTowerRewardView,
  StarTowerRulesView,
  StarTowerStateView,
  GetStarTowerResponseData,
  StarTowerMatchView,
  StarTowerChallengeResponseData,
  GetStarTowerReportsRequestData,
  GetStarTowerReportsResponseData,
} from './protocol-star-tower';

// 联盟（v66，AISLG-181）的常量与载荷类型在 protocol-alliance.ts
export {
  ALLIANCE_COOLDOWN_MS,
  ALLIANCE_CREATE_COST_GOLD,
  ALLIANCE_CREATE_MIN_GOVERNMENT,
  ALLIANCE_INVITE_TTL_MS,
  ALLIANCE_LEADER_INACTIVE_MS,
  ALLIANCE_LIST_PAGE_SIZE,
  ALLIANCE_POWER_FAMOUS_WEIGHT,
  ALLIANCE_POWER_GOVERNMENT_WEIGHT,
  ALLIANCE_POWER_TERRITORY_WEIGHT,
  ALLIANCE_RANK_MIN_MEMBERS,
  ALLIANCE_MAX_MEMBERS,
  ALLIANCE_MAX_VICES,
  ALLIANCE_NAME_MAX_CHARS,
  ALLIANCE_NAME_MIN_CHARS,
  ALLIANCE_NOTICE_MAX_CHARS,
  ALLIANCE_MARK_KINDS,
  ALLIANCE_MARK_MAX,
  ALLIANCE_MARK_PUSH_REASONS,
  ALLIANCE_MARK_TEXT_MAX_CHARS,
  ALLIANCE_MARK_TTL_MS,
  ALLIANCE_PUSH_REASONS,
  ALLIANCE_REQUEST_TTL_MS,
  ALLIANCE_ROLES,
} from './protocol-alliance';
export type {
  AllianceApplyRequestData,
  AllianceBriefView,
  AllianceDetailView,
  AllianceLeaderboardEntryView,
  AllianceInviteRequestData,
  AllianceKickRequestData,
  AllianceMemberView,
  AlliancePlayerView,
  AlliancePushReason,
  AllianceReceivedInviteView,
  AllianceRequestView,
  AllianceRespondRequestData,
  AllianceRole,
  AllianceSentInviteView,
  AllianceSetNoticeRequestData,
  AllianceSetRoleRequestData,
  CreateAllianceRequestData,
  GetAllianceRequestData,
  GetAllianceResponseData,
  ListAlliancesRequestData,
  ListAlliancesResponseData,
  PushAllianceStateData,
  AllianceMarkAddRequestData,
  AllianceMarkAddResponseData,
  AllianceMarkKind,
  AllianceMarkPushReason,
  AllianceMarkRemoveRequestData,
  AllianceMarkRemoveResponseData,
  AllianceMarkView,
  GetAllianceMarksResponseData,
  PushAllianceMarkData,
  AllianceRelationKind,
  AllianceDiplomacyEntryView,
  AllianceFriendInviteView,
  GetAllianceDiplomacyResponseData,
  AllianceDiplomacyTargetRequestData,
  AllianceDiplomacyInviteRequestData,
  AllianceDiplomacyRespondRequestData,
} from './protocol-alliance';
export { ALLIANCE_MAX_FRIENDS, ALLIANCE_MAX_HOSTILES } from './protocol-alliance';

// 公告（v60，AISLG-162）的载荷类型与常量在 protocol-announcement.ts
export {
  ANNOUNCEMENT_BODY_MAX_CHARS,
  ANNOUNCEMENT_CATEGORIES,
  ANNOUNCEMENT_LANGS,
  ANNOUNCEMENT_TITLE_MAX_CHARS,
} from './protocol-announcement';
export type {
  AnnouncementCategory,
  AnnouncementDetailView,
  AnnouncementLang,
  AnnouncementView,
  GetAnnouncementRequestData,
  GetAnnouncementResponseData,
  GetAnnouncementsRequestData,
  GetAnnouncementsResponseData,
  PushAnnouncementData,
  ReadAnnouncementRequestData,
  ReadAnnouncementResponseData,
} from './protocol-announcement';

// 玩家对抗（一）（v38，AISLG-122）的载荷类型在 protocol-pvp.ts，规则与数值在 protection.ts
export type {
  PlayerAttackWarningPushData,
  TruceRequestData,
  TruceResponseData,
  TileProtectionView,
} from './protocol-pvp';

// 科技研究（v27，AISLG-77）的载荷类型在 protocol-tech.ts，规则与数值在 tech.ts
export type {
  TechEntryView,
  ResearchView,
  GetTechsRequestData,
  GetTechsResponseData,
  TechStateView,
  ResearchTechRequestData,
  ResearchTechResponseData,
  CancelResearchRequestData,
  CancelResearchResponseData,
  TechStatePushData,
} from './protocol-tech';
export { TECH_KINDS, isTechKind } from './tech';
export type { TechKind, TechLevels } from './tech';

// 城防器械（v73，AISLG-193）的载荷类型在 protocol-defense.ts，规则与数值在 city-defense.ts
export type {
  DefenseCraftView,
  DefenseStockView,
  CraftDefenseRequestData,
  CraftDefenseResponseData,
  CancelDefenseCraftRequestData,
  CancelDefenseCraftResponseData,
  DefenseStatePushData,
  DefenseUseView,
  DefenseScoutView,
} from './protocol-defense';
export { DEFENSE_KINDS, isDefenseKind, defenseCap, defenseTotal } from './city-defense';
export type { DefenseKind, DefenseStock } from './city-defense';

// 盟友协防（v74，AISLG-194）的载荷类型在 protocol-assist.ts，规则在 city-assist.ts
export type { AssistView, AssistOutView, DismissAssistRequestData, DismissAssistResponseData } from './protocol-assist';
export { ASSIST_MAX_PER_CITY, assistCap } from './city-assist';

// 剧本战场（v75，AISLG-198）的载荷类型在 protocol-battlefield.ts，规则与数值在 battlefield.ts
export type {
  BattlefieldCamp,
  BattlefieldStatus,
  BattlefieldStrongholdKind,
  BattlefieldSquadStatus,
  BattlefieldSquadView,
  BattlefieldStrongholdView,
  BattlefieldCampView,
  BattlefieldEventView,
  BattlefieldMeritEntryView,
  BattlefieldMeView,
  BattlefieldShopItem,
  BattlefieldShopItemView,
  BattlefieldRewardTierView,
  GetBattlefieldResponseData,
  SignupBattlefieldRequestData,
  EnterBattlefieldRequestData,
  SplitBattlefieldSquadRequestData,
  MarchBattlefieldSquadRequestData,
  BuyBattlefieldItemRequestData,
  BuyBattlefieldItemResponseData,
  BattlefieldPushData,
  BattlefieldScript,
  BattlefieldProgressRewardView,
  FireBattlefieldRequestData,
  ChainBattlefieldRequestData,
} from './protocol-battlefield';
export {
  BATTLEFIELD_CAMPS,
  isBattlefieldCamp,
  BATTLEFIELD_SCRIPTS,
  isBattlefieldScript,
  BATTLEFIELD_STATUSES,
  BATTLEFIELD_STRONGHOLD_KINDS,
  BATTLEFIELD_SHOP_ITEMS,
  isBattlefieldShopItem,
  BATTLEFIELD_SQUAD_STATUSES,
} from './protocol-battlefield';

// 洛阳争夺（v79，AISLG-200）的载荷类型在 protocol-luoyang.ts，规则在 luoyang.ts
export type {
  LuoyangOwnerView,
  LuoyangDecreeView,
  LuoyangStatusView,
  PublishDecreeRequestData,
  PublishDecreeResponseData,
} from './protocol-luoyang';
export {
  LUOYANG_NAME,
  DECREE_KINDS,
  isDecreeKind,
  luoyangWindowOpen,
  nextLuoyangOpen,
  currentLuoyangWindow,
} from './luoyang';
export type { DecreeKind } from './luoyang';

// 玩家交易所（v78，AISLG-196）的载荷类型在 protocol-market.ts，规则在 market.ts
export type {
  MarketSellerView,
  MarketCityView,
  MarketOrderView,
  MarketTradeView,
  MarketLimitsView,
  GetMarketRequestData,
  GetMarketResponseData,
  CreateMarketOrderRequestData,
  CreateMarketOrderResponseData,
  BuyMarketOrderRequestData,
  BuyMarketOrderResponseData,
  CancelMarketOrderRequestData,
  CancelMarketOrderResponseData,
} from './protocol-market';
export {
  MARKET_RESOURCES,
  MARKET_BUY_KINDS,
  MARKET_MIN_AMOUNT,
  MARKET_MAX_OPEN_ORDERS,
  MARKET_FEE_PERCENT,
  MARKET_ORDER_TTL_MS,
  MARKET_MIN_GOVERNMENT,
  isMarketResource,
  isMarketBuyKind,
} from './market';
export type { MarketResource, MarketBuyKind } from './market';

// 声望与爵位（v76，AISLG-197）的载荷类型在 protocol-nobility.ts，规则在 nobility.ts
export type { NobilityStatusView, GetNobilityResponseData, ClaimNobilitySalaryResponseData } from './protocol-nobility';
export {
  NOBILITY_TIERS,
  FAMOUS_CITY_NOBILITY_INDEX,
  nobilityIndexOf,
  nobilityName,
  nobilitySalaryGold,
  nobilityHeroCapBonus,
  cityTitle,
} from './nobility';
export type { NobilityTier } from './nobility';

// 城池 / 事件 / 建造 / 生产的视图类型（v7..v12 既有形态）同样拆在 protocol-city.ts
export type {
  KindActionCosts,
  ProductionRates,
  PopulationView,
  StorageCaps,
  BuildView,
  CityView,
  EventView,
} from './protocol-city';
export { EventType } from './protocol-city';

// 计谋（v86，AISLG-211）的载荷类型在 protocol-stratagem.ts，规则与数值在 stratagem.ts
export type {
  GetStratagemsRequestData,
  GetStratagemsResponseData,
  StratagemDefView,
  StratagemHeroView,
  StratagemEffectPreview,
  StratagemTargetView,
  CastStratagemRequestData,
  CastStratagemResponseData,
  SpyTrailIntel,
  StratagemPushData,
  CityStratagemView,
} from './protocol-stratagem';
export {
  STRATAGEM_KINDS,
  STRATAGEM_TOKEN_KINDS,
  STRATAGEM_TOKENS,
  STRATAGEM_HERO_COOLDOWN_MS,
  isStratagemKind,
  isStratagemTokenKind,
  stratagemDef,
  stratagemTokenInfo,
  stratagemSuccessPercent,
  stratagemImmunityMs,
} from './stratagem';
export type { StratagemKind, StratagemTokenKind, RandomSource } from './stratagem';
export type {
  ItemDefView,
  GetItemsResponseData,
  BuyItemRequestData,
  BuyItemResponseData,
  ItemsStatePushData,
  UseItemRequestData,
  UseItemResponseData,
  ArtisanOrderDailyView,
} from './protocol-items';
// 充值（v108，AISLG-251）：CREATE_TOPUP（op 155）与元宝推送（PUSH_ACCOUNT_STATE reason = ingot_changed）
export type {
  CreateTopupRequestData,
  CreateTopupResponseData,
  TopupProductView,
  IngotStatePushData,
} from './protocol-topup';
// 兑换码（v109，AISLG-253）：REDEEM_CODE（op 156）
export type { RedeemCodeRequestData, RedeemCodeResponseData } from './protocol-redeem';
export type { FacilityBuildRequestData, FacilityBuildResponseData } from './protocol-facility';
export { FACILITY_KINDS, isFacilityKind } from './facility';
export type { FacilityKind } from './facility';
export type {
  MoveCityRequestData,
  MoveCityResponseData,
  MoveCityPreviewData,
  MoveCityView,
  MoveCityOldTile,
  CityMovedPushMeta,
} from './protocol-move-city';
// 多城经营状态批量查询（v149，AISLG-328）：GET_CITIES_STATE（op 161）
export type {
  GetCitiesStateRequestData,
  CitiesStateAccountView,
  CityOperatingStateView,
  GetCitiesStateResponseData,
} from './protocol-cities-state';
// 同城批量出征（v176，AISLG-393）：BATCH_MARCH（op 180）
export { MAX_BATCH_MARCH_ITEMS } from './batch-march';
export type {
  BatchMarchTask,
  BatchMarchItemRequest,
  BatchMarchRequestData,
  BatchMarchItemResult,
  BatchMarchResponseData,
} from './batch-march';
// 五方势力（v99，AISLG-239）：势力标识、地块上的势力归属与 GET_FACTIONS 响应
export { FACTION_KEYS, isFactionKey } from './protocol-faction';
export type {
  FactionKey,
  FactionTileView,
  FactionView,
  GetFactionsResponseData,
  FactionBanner,
  FactionSiegePushData,
  FactionSiegePushReason,
} from './protocol-faction';
// 固定城联盟转让（v162，AISLG-343）
export {
  CITY_TRANSFER_STATUSES,
  CITY_TRANSFER_TTL_MS,
  CITY_TRANSFER_COOLDOWN_MS,
  CITY_TRANSFER_ALLY_MIN_MS,
  CITY_TRANSFER_HISTORY_LIMIT,
} from './protocol-city-transfer';
export type {
  CityTransferStatus,
  CityTransferView,
  GetCityTransfersResponseData,
  CityTransferCreateRequestData,
  CityTransferCancelRequestData,
  CityTransferRespondRequestData,
  CityTransferPushReason,
  PushCityTransferData,
} from './protocol-city-transfer';
// 联盟资源求助与捐助（v168，AISLG-350）
export {
  HELP_RESOURCES,
  HELP_MIN_AMOUNT,
  HELP_FEE_PERCENT,
  HELP_COOLDOWN_MS,
  HELP_TTL_MS,
  HELP_DONATE_MIN_GOVERNMENT,
  HELP_DONATE_MIN_JOIN_MS,
  HELP_FIRST_DONATE_REWARD_GOLD,
  HELP_TIER_LIMITS,
  HELP_STATUSES,
  HELP_CLOSE_REASONS,
  HELP_PUSH_REASONS,
} from './protocol-alliance-help';
export type {
  HelpResource,
  HelpTierBase,
  HelpStatus,
  HelpCloseReason,
  HelpPushReason,
  AllianceHelpRequestView,
  AllianceHelpDonationView,
  AllianceHelpQuotaView,
  AllianceHelpDonateEligibilityView,
  AllianceHelpStatsView,
  GetAllianceHelpsResponseData,
  PushAllianceHelpData,
} from './protocol-alliance-help';
