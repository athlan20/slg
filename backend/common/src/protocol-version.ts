// 协议版本与变更历史（从 protocol.ts 拆出以控制单文件行数；对外语义不变）。
// 协议的对外文档由 protocol-doc*.ts 清单生成（npm run gen:api-doc → docs/agent-api.*）。
/**
 * 协议版本：对外协议内容每次变化（新增/废弃协议号、字段、错误码）时 +1。
 * 兼容策略「只加不改」见 docs/agent-api.md「版本与兼容」。
 * v2：LOGIN 新增 token 令牌登录变体与 sessionToken/expiresAt 响应字段，
 * 新增 LOGOUT 协议与 SESSION_INVALID 错误码。
 * v3：新增 BUILD 协议（按建筑类型发起建造，四种资源生产建筑）；
 * Resources 新增 stone / iron；CityView 新增 buildings / production 字段。
 * BUILD_FARM（op 20）保留为 kind=farm 的兼容入口。
 * v4：建造队列——BUILD 在有在建时不再直接失败，而是入队（排队上限内）；
 * BuildView.status 新增 'queued'（此时 dueAt 为 null）；CityView 新增 queue 字段
 * （在建 + 排队，按顺序）；推送 reason 新增 'build_queued'；新增错误码 QUEUE_FULL
 * 与事件类型 build_queued。BUILD_IN_PROGRESS 不再由 BUILD 返回（保留错误码定义）。
 * v5：建筑单实例 + 等级——每种建筑同城唯一（重复建造返回 BUILDING_EXISTS）；
 * 新增 UPGRADE 协议（升级到下一等级，与建造共用队列）；CityView 新增 levels
 * （各类型当前等级，0 = 未建），buildings 语义保持为数量（0/1）；BuildView.level
 * 为目标等级（建造恒为 1，升级为当前 + 1）；新增错误码 BUILDING_NOT_BUILT /
 * BUILDING_LEVEL_MAX。
 * v6：CityView 新增 costs——每种建筑「下一步动作」的成本（未建为建造成本，
 * 已建未满级为升级成本，满级均为 null），供客户端在发起前展示与预判不足。
 * v7（docs/phase-1-launch-scope.md「城池、建筑与经济」）：建筑从四种扩展为九种
 * （新增 house 民房 / government 官府 / barracks 军营 / warehouse 仓库 / wall 城墙）；
 * 新增 CANCEL_BUILD（取消排队条目并返还成本）、RENAME_CITY（城池改名）协议
 * 与 PUSH_CITY_STATE 推送；CityView 新增 level（城池数字等级）、population（人口现状）、
 * storage（储量上限）字段，production 新增 gold（官府产金）；BuildView.status
 * 新增 'cancelled'；新增错误码 BUILD_NOT_CANCELLABLE 与事件 build_cancelled / city_renamed。
 * v8（2026-09-27 规则确认）：移除 DEMOLISH 协议与 building_demolished 事件、对应
 * PUSH_CITY_STATE reason 与错误码 BUILDING_IN_QUEUE——一期不提供建筑拆除；v7 未对外
 * 发布（仅工作区迭代），直接移除不构成兼容问题。人口上限改为 100 × 民房等级 ×
 * (等级 + 1)（无民房为 0）、增速 10/小时；储量上限改为四资源各自 10000 + 基础小时
 * 产量 × 100、金币固定 100 万（storage 视图新增 gold 字段）；仓库不再提高储量上限
 * （改为后续战斗玩法的防掠夺保护），storage 语义由「仓储上限」改为「储量上限」。
 * v9：新增 RESET_ACCOUNT——一键把账号的全部游戏数据重置为开号初始状态
 * （城池资源/等级/名称、建筑、建造队列与历史、人口、事件流；会话凭证保留），
 * 请求须带 confirm=true 防误触，且仅限玩家连接调用（Agent 连接返回 AGENT_FORBIDDEN；
 * 基于连接自报 role 的协议级限制，不是可验证的安全边界，见「身份边界」）；新增事件
 * account_reset、错误码 AGENT_FORBIDDEN，PUSH_CITY_STATE 新增 reason 'account_reset'。
 * v10：新增 AGENT_REPORT_PLAN（op 27，仅 Agent 连接）——Agent 上报「下一步动作
 * nextAction」与「整体计划 overallPlan」两段自报文本（空串清除、缺省保持不变），
 * 服务端保存账号最新快照；GET_AGENT_INFO 新增 plan 字段，变更经新推送
 * PUSH_AGENT_PLAN（op 2003）通知在线连接；RESET_ACCOUNT 同时清空计划。
 * 计划是未验证的展示信息，只用于托管监控，不参与任何游戏逻辑。
 * v11：军营征兵与城墙守城加成接入。新增 RECRUIT（op 28，按兵种征募 1..100，消耗
 * 资源与人口，军营等级解锁兵种）与 CANCEL_RECRUIT（op 29，取消排队条目并全额返还
 * 资源与人口）；征兵队列独立于建造队列（1 征募中 + 2 排队，占位）；新推送
 * PUSH_RECRUIT_STATE（op 2004）与事件 recruit_*；CityView 新增 army（城内驻军）、
 * recruitQueue（征兵队列）、defenseBonus（城墙守城加成，占位 = 城墙等级 × 5%）；
 * 新增错误码 TROOP_NOT_AVAILABLE / INSUFFICIENT_POPULATION / RECRUIT_QUEUE_FULL /
 * RECRUIT_NOT_CANCELLABLE。军队耗粮与战斗结算（含守城加成的消费方）随战斗玩法设计。
 * v12：世界地图、野地与 NPC 城池上线（范围文档「世界地图、野地与 NPC」）。新增
 * GET_WORLD_MAP（op 30）、GET_TILE（op 31）、MARCH（op 32，从主城出征）与
 * RECALL_GARRISON（op 33，撤回占领野地的驻军，撤回即放弃占领）；新推送 PUSH_MARCH_STATE
 * （op 2005）与 PUSH_TILE_STATE（op 2006）；事件新增 march_* / wilderness_* /
 * npc_city_occupied / npc_raid；CityView 新增
 * marches（进行中行军）与 territory（占领野地），production 计入野地占领加成与驻军
 * 采集；GET_STATE 响应新增 cities（账号全部城池坐标）；新增错误码 TARGET_NOT_ATTACKABLE
 * / INSUFFICIENT_TROOPS / TILE_NOT_OCCUPIED。战斗结算为占位的总战力对比（battle.ts）。
 * v13（范围文档「征兵、行军与战斗」）：战斗升级为多回合推进结构（battle.ts：速度 /
 * 射程 / 互斥判定链 / 城墙防御加成，全部数值占位）；野地原住守军与 NPC 袭击改为
 * 真实编成。新增 SCOUT（op 34，斥候侦察，产出情报并返程）、RECALL_MARCH（op 35，
 * 行军途中撤回）、GET_BATTLE_REPORTS（op 36，战报查询）与 PUSH_BATTLE_REPORT
 * （op 2007，战报生成推送）；MARCH 支持目标为本账号分城（调兵，不战斗）与按编队
 * 最慢兵种的行军速度；MarchView.purpose 新增 'scout' / 'transfer'；GET_TILE 的
 * NPC 城池详情（npc 字段）改为需侦察：未侦察返回 null，已侦察返回最近一次侦察
 * 快照（新增 scoutedAt 字段）——v12 未对外发布，语义调整不构成兼容问题（对齐 v8
 * 移除 DEMOLISH 的先例）；新增错误码 MARCH_NOT_RECALLABLE。
 * v14：军队持续耗粮接入。CityView 新增 armyFoodUsePerHour（全军小时耗粮：城内驻军
 * 1 倍 + 行军中/野地驻军 2 倍，单兵 foodUse 见兵种表，占位数值未经评审）；粮的懒结算
 * 改为净产量（production.food − armyFoodUsePerHour，production.food 语义不变仍为毛产量），
 * 粮食扣到 0 为止：断粮仅停止增长，部队不解散、不记负债。其余四种资源结算不受影响。
 * v15（AISLG-2 战斗与耗粮数值评审定稿）：战斗结算语义调整——行动顺序改为全体兵堆
 * 按速度降序分档、同速档同时结算（互无先手差）；兵堆保留余伤（不足单兵生命的伤害
 * 累计折算，伤害不再按下限取整）；攻城守方「据墙待敌」：城墙位（战场终端）守方
 * 受击减免、敌方逼近时原地等待、够不到且敌方全部驻足时才出城迎击（离墙失减伤，
 * 修复守方纯近战被远程无风险压制的结构问题）；回合耗尽战败的幸存部队撤回出发城
 * （march_completed 的 battle_lost 详情新增 returning 字段 = 返程行军 id 或 null；
 * 攻方全灭时幸存为 0、无返程）。兵种属性 / 判定链概率 / 战场长度（120）/ 城墙减伤
 * （每级 5%）等数值经固定种子批量模拟评审定稿（评审记录 docs/battle-calibration.md）；
 * 耗粮数值评审通过、维持 v14 量级。协议字段只加不改（战报结构不变，endReason 的
 * round_limit 语义补充为「攻方未能突破，幸存部队撤回」）。
 * v16（AISLG-4 仓库防掠夺保护与掠夺结算）：MARCH 新增可选 data.task（'plunder' 掠夺 /
 * 'occupy' 占领，缺省 'plunder'——对 v15 及以前不带 task 的请求是已确认的破坏性语义
 * 变更：旧式不带 task 的出征将从「战斗并占领」变为「掠夺」）。MarchView.purpose 新增
 * 'plunder' / 'occupy' / 'reinforce'（增援自有野地不再记 'attack'）；'attack' 仅保留给
 * 升级前已发出的在途行军结算（legacy 战利品：金币 + 地形资源、NPC 全额库存并占领）。
 * 野地掠夺：胜利仅得地形资源 250×等级（无金币），按幸存部队负重（Σ 数量×单兵 carry，
 * 新增兵种属性 carry）装填并立即入账出发城，不改归属、幸存部队返程；成功掠夺的地块
 * 进入 24 小时冷却（world_tiles.plundered_at，GET_TILE 新增 tile.plunderedAt 下发；
 * MARCH 发起时校验并返回新错误码 PLUNDER_COOLDOWN，在途到达仍战斗但资源为零）。
 * 野地占领：无一次性战利品；该城占领野地数低于官府等级时改归属、幸存驻守并获得
 * 持续加成，发起时初核（新错误码 TERRITORY_LIMIT）、到达复核（超限则胜利后返程，
 * 事件记录 occupied=false / denial=TERRITORY_LIMIT）。NPC 城池本期仅开放掠夺（task=
 * 'occupy' 返回新错误码 TASK_INVALID_FOR_TARGET）：按负重从持久化库存扣减四资源、
 * 金币不可掠夺、库存不再生。仓库保护规则落地共用层（保护量 4000×等级、四资源固定
 * 均分各 1000×等级）；玩家城池仍不可攻击（TARGET_NOT_ATTACKABLE），仓库保护的真实
 * 消费方随玩家对抗阶段接入。march_completed 事件新增 outcome 'plunder_won' 与
 * task / carry / occupied / denial 字段；占位值与评审曲线见 docs/battle-calibration.md
 * v16 一节（npm run calibrate:plunder）。
 * v17（线上 v16 回归 AISLG-11/12/15/16）：非法帧响应形态明确——INVALID_MESSAGE 响应
 * 帧 op 恒为 0，帧内可解析出数字 seq 时原样回带（此前不回带，客户端无法对账）；
 * op 非整数（如 21.5）从 UNKNOWN_OP 改判 INVALID_MESSAGE，不再把非整数原样回显进
 * 响应帧。GET_WORLD_MAP 的 w/h 语义明确为「1..20 的整数，非法或越界视为未提供、取
 * 缺省 10，不做钳制放大」（实现侧魔法上限 40 与文档 20 不一致，统一为 MAX_MAP_WINDOW；
 * 起点坐标仍按世界边界钳制）。GET_STATE 的 city.territory[].garrison 修复为恒 number
 * （sum 聚合的 int8 被 node-postgres 解析成字符串导致有驻军时变 string，AISLG-11；
 * 文档语义不变，属实现对齐修复）。NPC 城池的 tiles[].garrison / tile.garrison 修复为
 * 侦察门控（AISLG-14）：未侦察为 0（与 garrisonDetail 全 0、npc=null、scoutedAt=null
 * 一致；此前未经侦察即返回真实驻军总数，与侦察设计冲突），已侦察为最近一次侦察快照的
 * 总数；GET_WORLD_MAP / GET_TILE / PUSH_TILE_STATE 三条路径一致（查询联表请求账号的
 * scout_intel）。野地与玩家城池的驻军保持实时可见（设计不变）。
 * v18（AISLG-21 战斗信息透明度）：公开七兵种单兵战斗属性表（hp/atk/def/speed/range/
 * marchSpeed，生成器直引战斗引擎定稿常量 TROOP_STATS）——agent-api.md 新增「兵种与
 * 战斗属性」一节、agent-api.json 新增 manifest.troops。战斗算法的公式细节从对外文档
 * 移除（伤害公式、判定链数值与顺序、城墙减伤比例、战场长度、回合上限值），术语表
 * 「战斗」与 city.defenseBonus 改为定性描述——机制可见、公式不可见（产品决策）。
 * 参考战力定位降级为「规模粗估、不构成胜负预测」（nativePower 与 GET_TILE 的 Agent
 * 提示改道：兵种属性表 + 侦察快照 + 战报复盘）。战斗结算行为与战报结构无任何变化。
 * 另补文档缺口（AISLG-22）：city.population 写明「current ≥ cap 停止增长」的既定规则
 * （新号 50/0 不增长、建民房后恢复），仅文档澄清，行为不变。
 * v19（设计中数值评审 AISLG-17/18/19/20/22）：经济与野地数值校准——人口上限 =
 * 50 + 100×民房等级×(等级+1)（无民房基线 50，新号 50/50 满编，不再出现 50/0）；
 * 人口增速 = 10×民房等级×(等级+1)/小时（无民房为 0，升民房同时改善上限与增速）；
 * 官府产金 10 → 100×等级/小时；新增金矿地形 gold_mine（占领加成 100×等级/小时产金，
 * plunder 奖励池为空——金币仍全局不可掠夺，只可占领生息）；其余地形占领加成 ×10
 * （60~120/等级/小时）与驻军采集 0.1 → 1×等级×兵力/小时；野地掠夺奖励池 250 →
 * 1500×等级（legacy 在途 attack 战利品维持 250×等级不变）；NPC 袭击默认间隔
 * 5 分钟 → 30 分钟。协议面只加不改：tiles[].terrain / tile.terrain 新增取值
 * 'gold_mine'，tile.wilderness.resource / territory[].resource 新增取值 'gold'；
 * growthPerHour / bonusRate / 奖励池等为数值变化，字段结构不变。
 * v20（AISLG-38 全局时间缩放）：运行时开关 time_scale（settings 表，API 与 Worker
 * 共享、缓存 TTL 刷新、切换无需重启；默认 50，设 1 恢复正常节奏）——耗时类数值
 * = 基准 ÷ scale（钳 1 秒下限）：建造/升级（基准 60s×等级）、征兵（基准各兵种
 * unitSeconds）、行军（基准 15s/格）、掠夺冷却（基准 24h）、NPC 袭击间隔（基准
 * 30min）；速率类 = 基准 × scale：城池产出（productionPerHour 聚合出口）、人口
 * 增长（growthPerHour）、军队耗粮（armyFoodUsePerHour，与产出同幅保持经济关系）。
 * 只作用于新发起的任务与下一次惰性结算，存量 due_at 不重算。协议消息结构无变化，
 * 各时长/速率字段的「实际值」语义随配置变化，文档数值为未加速基准（scale=1）。
 * v21（线上回归 AISLG-27/23/35 + 再开批 AISLG-28~37 数值与协议演进）：
 * ——实现对齐修复（AISLG-27）：征兵队列激活事件（recruit_started 且
 * detail.fromQueue=true）的 detail 补齐 cost / population——文档 v11 起即承诺
 * 「征兵开始/入队含 { troop, count, cost, population }（队列激活时另含 fromQueue:
 * true）」，此前激活路径漏带两字段（build_started 激活事件一直正确），字段只加不改。
 * ——文档勘误（AISLG-23/35，行为不变）：术语表「仓储上限」公式更正为「对应资源
 * 建筑产量（不含无建筑的 100/h 基础产量与野地占领加成）× 100」；MARCH task=occupy
 * 段删除过期残留「当前为 1」。
 * ——经济与袭击数值（AISLG-28/31，再开批设计方案）：野地占领加成改为「固定基线 +
 * 等级 × 每级增量」（Lv1 合计 = v19 同值 60~120/h，高等级收敛，低等级不再有负收益
 * 区间）；NPC 袭击间隔 30 → 120 分钟、袭击编成 义兵 15×等级 + 弓箭兵 2×等级
 * → 义兵 10×等级 + 弓箭兵 1×等级（参考战力 40×等级 → 25×等级，编成公式对文档
 * 公开并给出防御口径 ≥ 4×编成战力）；掠夺奖励池加入金币——野地池 = 地形资源
 * 750×等级 + 金币 250×等级（金矿保持空池）、NPC 城持久化库存含金币，装填顺序
 * 粮→木→石→铁 → 金→粮→木→石→铁；开局资源 5000×5 → 800×5。
 * ——NPC 袭击目标池扩展（AISLG-32 方案 A）：袭击目标 = 已占领野地（80%）+ 官府
 * ≥ 2 的玩家主城（20%）：主城袭击走守城战（城墙 defenseBonus 生效，战报新增
 * kind='city_raid'），攻破后按被掠城仓库保护结算掠夺（可掠量 = max(0, 存量 −
 * 1000×仓库等级/资源)，金币不享受保护；plunder.ts 新增 cityPlunderPool）——城墙
 * 与仓库两个占位建筑自此有真实消费方；事件 npc_raid 新增 target / level 字段
 * （主城被掠另含 loot）。
 * ——战报口径字段（AISLG-33/30，只加不改）：BattleSideView 新增 units（总单位数）、
 * totalHp（总血量）、avgRange（编成平均射程，1 位小数），读取时按 troops 汇总、
 * 历史战报同样下发；文档新增「编队指南」与「伤害→减员」定性口径。
 * ——推送可观测性（AISLG-37，只加不改）：所有 PUSH_* 帧新增顶层 eventId（账号
 * 维度单调递增，同一次扇出各连接同值，客户端按已见最大 id 幂等去重）； 
 * PUSH_AGENT_STATUS 改为 online 翻转才推送并新增 connectionCount 字段。
 * ——文档显式化（AISLG-36/34）：BUILD / UPGRADE / RECRUIT 等失败响应说明统一注明
 * 「data 仅含 city，无成功载荷字段，先判 ok」，补齐多个 op 的失败示例；city.buildings
 * / city.farms 标注 DEPRECATED（v3 遗留），说明 city.level 与 levels.government 关系。
 * v22（AISLG-40~43 线上 v21 回归批次）：主城袭击强度锚点从官府等级换到守军战力
 * （level = clamp(ceil(守军战力/25), max(1, 官府/2), 官府等级)）+ 攻破后免战期
 * （cities.truce_until = 2×袭击基准间隔÷timeScale，免战内不入目标池、CityView 新增
 * city.truceUntil、npc_raid 事件 detail 附 truceUntil）；储量上限随全局缩放
 * （storageCaps × timeScale，含金币上限——填满时长恢复基准 100h/2500h，AISLG-41）；
 * UPGRADE 新增可选 toLevel 连续升级（整链按各级公式价预扣、占 1 个队列位、Worker
 * 逐级推进 build.level、build_completed 每级一条；BuildView 新增 toLevel、响应附
 * chain 计划，builds 表新增 to_level 列）；资源 / 人口不足与掠夺冷却的失败响应新增
 * shortfall + retryAfterSeconds（BUILD/UPGRADE/RECRUIT/EXCHANGE/MANCH PLUNDER_COOLDOWN，
 * 按当前净产量 / 增速 / 冷却截止推导，等满重发必然成功）；新增 EXCHANGE（op 37）
 * 集市兑换（四资源按 4:1 换金，AISLG-42 满级后的可持续资源出口）与
 * resource_exchanged 事件。修复 AISLG-39：征兵时长的 1 秒下限从单兵层级改到批次
 * 总时长（max(1, 单兵基准 × 数量 ÷ time_scale)），与建造路径同模型——高缩放比下
 * 批量征兵不再被逐兵钳 1 秒拖慢数倍。
 * v22 补丁（AISLG-38 复核，消息结构不变、不 bump）：行军与升级同样改为「先算总时长
 * 再 ÷ time_scale、钳 1 秒」——此前行军按每格先钳 1 秒再乘格数（scale ≥ 8 时每格恒
 * 1 秒，50 倍速实际只有 15 倍、10 倍速反而偏快）、升级按每级先取整再乘等级；免战时长
 * 在 NPC_RAID_INTERVAL_MS 显式覆盖时不再二次缩放。Agent API 文档示例改按未加速基准
 * 渲染（此前产量 / 储量 / 行军示例被默认 50 倍放大，与文档声明不符）。
 * v22 补丁 2（AISLG-51，消息结构不变、不 bump）：行军结算推送去重——march_resolved 的
 * notify 直推与水位线轮询双路覆盖同一条结算，此前各广播一次生成两个 eventId，客户端
 * 按 eventId 去重会把一次到达 / 返程当成两次；现同一 (marchId, resolved_at) 只广播一次。
 * v23（AISLG-49 战报射程口径 + 二期批次 AISLG-52~62）：
 * ——战报射程口径（AISLG-49，只加不改）：BattleSideView 新增 maxRange（编成单兵射程
 * 最大值）与 rangedUnits（射程 > 近战基准 10 的单位数，当前即弓箭兵），读取时按
 * troops 汇总、历史战报同样补齐；avgRange 字段说明明确「数量加权平均会被近战稀释，
 * 不代表克制关系」。
 * ——侦察报告可见（AISLG-62，前端为主）：GET_TILE 的 tile.scoutedAt 由「仅 NPC 城池」
 * 扩展为「任意侦察过的地块」都返回（字段原本就有，语义补全，无新增字段）。
 * ——Agent 作战方针（AISLG-52）：新增 SET_AGENT_DIRECTIVE（op 38，仅玩家连接；stance
 * 四选一 + minTroops 出征最低兵力 + note 补充说明，三段独立更新）与推送
 * PUSH_AGENT_DIRECTIVE（op 2008，推给账号全部在线连接含 Agent）；agent_directives 表
 * 保存账号级快照，GET_AGENT_INFO 新增 directive 字段；服务端只存储与转发，不校验
 * Agent 是否照做。RESET_ACCOUNT 一并清空。
 * ——战报 Agent 点评（AISLG-53）：新增 AGENT_COMMENT_REPORT（op 39，仅 Agent 连接；
 * reportId + text 1..200，一份战报最新一条、重写覆盖）与推送
 * PUSH_BATTLE_REPORT_COMMENT（op 2009）；battle_reports 新增 agent_comment /
 * agent_commented_at 列，BattleReportView 新增 comment 字段（读取时合并，历史战报
 * 为 null）。
 * ——离线日报（AISLG-54）：新增 GET_OFFLINE_REPORT（op 41）与 AGENT_DAILY_REPORT
 * （op 40，仅 Agent 连接，1..500 字重写覆盖）；accounts 新增 last_online_at（玩家的
 * 最后一条玩家连接断开时写入），离线数字汇总按该时刻从事件流统计（收获 / 战斗 /
 * 减员 / NPC 袭击 / 失地 / 仓库水位），Agent 日报平时写好、上线直读。
 * ——NPC 城库存档位（AISLG-55，只加不改）：TileView 新增 npcStockTier（rich >60% /
 * normal 20%–60% / low <20% / empty 已空，相对该城初始库存；非 NPC 城为 null），
 * GET_WORLD_MAP / GET_TILE / PUSH_TILE_STATE 三条路径一致；只给档位不给精确数值，
 * 精确库存仍走 SCOUT。
 * ——NPC 袭击预警（AISLG-57）：袭击改为「发起（固定编成）→ 预警提前量 = 袭击基准
 * 间隔的 1/8（缩放后约 15 分钟）→ 到达结算」两阶段；新增 npc_attacks 表、事件
 * npc_attack_warning 与推送 PUSH_NPC_ATTACK_WARNING（op 2010，兵力给 ±20% 范围）；
 * 预警期间增援的部队在到达结算时一并参战，目标被召回 / 易主 / 免战则袭击作废。
 * ——野地连片加成（AISLG-59，数值不变仅新增口径字段）：territoryRates 按同地形 +
 * 上下左右相邻的连通块加成（3–4 块 +10% / ≥5 块 +20%，逐块取整），产量即算即得、
 * 占领 / 失守自动重算；CityView.territory[] 新增 clusterSize / clusterBonusPercent。
 * ——全服播报（AISLG-60）：新增 GET_SERVER_BROADCASTS（op 42）与
 * PUSH_SERVER_BROADCAST（op 2011，全服广播）；server_broadcasts / win_streaks 表，
 * 当前四类大事（NPC 城掠空 / 金矿首占 / 主城被攻破 / 1 小时内连胜 5 场），
 * 全服每分钟最多 3 条、超出丢弃，断线重连可查最近若干条。
 * ——全服排行榜（AISLG-61）：新增 GET_LEADERBOARD（op 43；power 综合战力 /
 * territory 领地数量 / plunder 累计掠夺量三榜，前 50 名 + 我的名次）；Worker 每
 * 10 分钟整榜重算快照（leaderboard_snapshots），accounts 新增 plunder_total 台账
 * （掠夺入账时累加四资源合计，重置清零）；agentOnline 按查询时刻连接实时标注。
 * v24（AISLG-48 野地难度 + AISLG-58 城池等级与分城）：
 * ——野地守军新曲线（AISLG-48，数值变更，字段不变）：开局五资源 800 → 2000；野地原住
 * 守军 Lv1–2 纯义兵 8×等级、Lv3 起义兵 6×等级 + 弓箭兵(等级−2)，每块在基准上按坐标
 * 固定 ±20% 浮动（侦察可见具体数量）；战后守军存量落库（native_garrison_state），
 * 每小时惰性恢复基准的 25%（随时间缩放），占领后作废、失守回到野地重新满编；
 * tile.nativePower 随之按当前存量计算。文档新增「野地进攻口径」表（战斗引擎固定种子
 * 模拟生成：推荐兵力 2 倍 / 3 倍、胜率、期望净收益），数值调整后随文档重新生成。
 * ——城池等级 = 官府等级（AISLG-58）：CityView.level / cities[].level 不再恒为 1。
 * ——多城操作（AISLG-58，只加不改）：GET_STATE / BUILD / UPGRADE / RENAME_CITY / RECRUIT /
 * EXCHANGE / MARCH / SCOUT 新增可选 data.cityId（缺省主城，非本账号的城 INVALID_PARAMS）；
 * CANCEL_BUILD / CANCEL_RECRUIT 按条目所属城池定位；BuildView / RecruitView 新增 cityId；
 * GET_STATE 响应新增 branch { count, limit, minGovernment }。分城各自独立结算资源 / 人口 /
 * 仓储 / 队列 / 驻军；调兵并入目标分城的 city_army（不再落地块驻军）。
 * ——占领 NPC 城变分城（AISLG-58）：MARCH task=occupy 对 NPC 城池放行（不再返回
 * TASK_INVALID_FOR_TARGET）：主城官府 ≥ 3 级、分城数 < floor(主城官府 ÷ 3)、目标等级 ≤
 * 出发城官府等级，新增错误码 GOVERNMENT_TOO_LOW / BRANCH_LIMIT / TARGET_LEVEL_TOO_HIGH；
 * 到达时 Worker 复核（不满足则不转城、幸存部队返程，battle_won 事件记 denial），成功后
 * 分城接收 NPC 城的建筑与剩余库存、幸存部队进城驻守。
 * ——名城（AISLG-56，只加不改）：全图 8 座 Lv3 NPC 城原地升格为名城（famous_cities 登记
 * + NPC 快照 famous 标记，不重生成地图）。TileView 新增 famous { name, stage, bonusPercent,
 * recoversAt }；两阶段攻打：外围阶段出征打外围驻军（无战利品，清空后进入城守阶段，
 * battle_won 含 stage='outer' / outerCleared / recoversAt），城守阶段限时内（6 小时 ÷
 * 时间缩放，超时外围恢复满编，惰性推导）攻城守——plunder 掠夺库存、occupy 占领变分城
 * （以名城命名，cities.famous_name 标记，该城产量 +20%，CityView 新增 famousName /
 * productionBonusPercent）；外围未清时 occupy 返回新错误码 OUTER_NOT_CLEARED。守军 =
 * 同级普通 NPC 城 × 3（外围与城守各 × 1.5）。侦察名城按当前阶段给守军 / 城墙口径，
 * ScoutIntel 新增可选 famous { name, stage }。
 * v25（AISLG-71 建造时长下发，只加不改）：city.costs（KindActionCosts）每类型新增
 * buildSeconds / upgradeSeconds（秒，按当前全局时间缩放折算后的单级时长；null 语义
 * 与对应成本字段一致），供客户端在建筑详情里展示「建造 / 升级要多久」，不必本地
 * 镜像时长公式。
 * v26（AISLG-79 自有城池间运输，只加不改）：MARCH 新增 task='transport' 与必填 cargo
 * （{gold,wood,food,stone,iron} 非负整数，总量 ≥ 1 且 ≤ 编队负重）；目标只能是本账号另一座城
 * （其余 TASK_INVALID_FOR_TARGET）。发起即扣出发城资源，到达后货物即时入账目标城（不钳
 * 储量上限），部队自动返程；撤回 / 目标失效时货物随部队带回出发城。MarchView 新增
 * cargo（运输及其返程行军为 Resources，其余 null）、purpose 新增 'transport'；新增错误码
 * CARGO_OVER_CAPACITY；事件 march_completed 新增 outcome='transported'（出发城）与
 * 'transport_received'（目标城）。marches 表新增 cargo 列。
 * v27（AISLG-77 科技研究，只加不改）：新增建筑 academy 书院（BUILD / UPGRADE 的 kind 取值、
 * CityView.levels / buildings 键集扩为十种）；新增 GET_TECHS（op 44）/ RESEARCH_TECH（op 45）/
 * CANCEL_RESEARCH（op 46）与推送 PUSH_TECH_STATE（op 2012）；GET_TECHS / RESEARCH_TECH 支持
 * 可选 cityId（指定用哪座城的书院）。科技账号共享、同一时间只研究一项：6 项（farming 农耕 /
 * carrying 负重 / marching 行军 / storage 储存 / scouting 侦察 / defense 城防），每项最高
 * 10 级，第 N 级要求发起城书院 ≥ N 级；成本 = 基础 × N、耗时 = 建造基准 × 2 × N（随
 * 全局时间缩放）。效果：农耕 / 储存每级 +5% 四资源产量 / 储量上限（已计入 CityView.production /
 * storage）、负重 / 行军每级 +5%（掠夺与运输负重、出征 / 侦察 / 返程行军时长）、城防每级
 * +1% 主城守城减伤（已计入 defenseBonus）、侦察决定情报详细度（ScoutIntel 新增 detail /
 * garrisonTotal，TileDetailView.npc 新增 scoutDetail / garrisonTotal：Lv0–2 只给总兵力约数、
 * Lv3–5 兵种近似、Lv6+ 精确——对既有侦察结果的精度是收紧）。CityView 新增 techs（账号科技
 * 等级）。新增错误码 TECH_LEVEL_MAX / RESEARCH_IN_PROGRESS / ACADEMY_TOO_LOW /
 * RESEARCH_NOT_CANCELLABLE，事件 research_started / research_completed / research_cancelled；
 * account_techs / tech_research 表，RESET_ACCOUNT 一并清空。
 * v28（AISLG-78 移动目标，只加不改）：地图上周期性刷出沿固定路线移动、过时消失的流寇与运粮商队。
 * 新增 GET_MOVING_TARGETS（op 47：位置 / 公开路线与时刻表 / 守军与携带量的大致范围）与全服推送
 * PUSH_MOVING_TARGET_STATE（op 2013：spawned / defeated / expired）；MARCH 新增可选 targetId
 * 截击——(x, y) 须是目标路线上尚未过去的格，到达时目标在该格或相邻格才接战，否则扑空返程；
 * MarchView 新增 targetId、purpose 新增 'intercept'；战报 kind 新增 'intercept'，未接战结果
 * （扑空 / 目标消失）contact='missed'|'gone' 且 endReason='no_contact'；新增错误码
 * MOVING_TARGET_GONE、事件 bandit_plundered（流寇路过玩家野地掠夺）与 march_completed 的
 * outcome=intercepted / intercept_lost / intercept_missed / intercept_gone；moving_targets 表、
 * marches.target_id 列。存在时长基准 6 小时、数量随活跃玩家数（24 小时内登录）调整。
 * v29（AISLG-76 黄巾之乱，只加不改）：全服共同清剿的周期事件（基准每 3 天起事、48 小时时限）：起事（营地按
 * 活跃玩家数定数量、小 / 中 / 大三档对应野地 Lv3 / 6 / 9）→ 坐大（每 6 小时升一档、大营每 3 小时向 40 格内
 * 玩家发兵，走既有 NPC 来袭预警）→ 清剿（MARCH 掠夺任务打营地、战后存量每小时恢复 25%、按负重掉落）→ 清掉
 * 80% 后出现张角老巢（外围 + 城守两段）→ 收场（老巢被打掉或到时限，没清完的营地散成流寇，接 AISLG-78；
 * 按歼敌贡献名次发奖）。新增 GET_YELLOW_TURBAN（op 48）与全服推送 PUSH_YELLOW_TURBAN_STATE（op 2014）；
 * TileView 新增 camp（地块上的营地 / 老巢信息）；战报 kind 新增 'yellow_turban'；全服播报新增 yt_started /
 * yt_grown / yt_boss / yt_boss_first_kill / yt_finished（必达、不受每分钟限频）；事件 yt_reward、
 * march_completed 的 outcome=camp_won / camp_lost / boss_outer_cleared / boss_won；yt_events / yt_camps /
 * yt_contrib 表。营地格 MARCH task=occupy 返回 TASK_INVALID_FOR_TARGET。
 * v30（AISLG-80 校场 + AISLG-81 烽火台 + AISLG-82 箭塔 + AISLG-83 驿站，只加不改）：新增四种建筑
 * parade_ground / beacon / post_station / arrow_tower（BUILD / UPGRADE 的 kind、CityView.levels /
 * buildings 键集扩为十四种）。校场：本城同时在外部队数（行军中含返程 + 驻守野地，不计城内驻军）≤
 * 校场等级（未建按 1），MARCH / SCOUT 超限返回新错误码 DEPLOY_LIMIT（上线前已在外的部队不受影响），
 * CityView 新增 deploy { count, limit }。烽火台：NPC 来袭预警提前量每级 +10%（10 级翻倍）、敌情 0–2 级
 * 兵力范围 / 3–5 级各兵种范围 / 6+ 级精确——PUSH_NPC_ATTACK_WARNING 新增 intel / beaconLevel /
 * armyKinds / army（对被袭击城即预警所属城，含黄巾大营的进攻）。驿站：自己城池之间的调兵 / 运输
 * （含运输返程）行军速度按出发城驿站等级每级 +10%。箭塔：守城战（NPC 袭击主城）城墙位上不会被消灭的
 * 远程单位，每回合固定伤害 150 × 等级、射程 45 + 5 × 等级；CityView 新增 tower { damage, range } | null，
 * 战报新增 towerDamage 与 roundLog[].towerDamage（数值校准见 docs/battle-calibration.md）。
 * v31（AISLG-85 建筑等级上限 10 → 20，只加不改）：MAX_BUILDING_LEVEL 改为 20，UPGRADE toLevel 上限、
 * BUILDING_LEVEL_MAX 口径随之；升级成本与耗时的倍数由「× 当前等级」改为 upgradeLevelFactor：1~9 级仍为 L
 * （前期成本 / 耗时不变），L ≥ 10 时 = 9 × 1.3^(L − 9)（Worker 排队激活 SQL 同公式）；城墙减伤前 10 级每级
 * +5%、11~20 级每级 +2%（city.defenseBonus 随之，20 级 = 70，加城防科技满 +10 = 80 < 引擎封顶 90）。
 * v32（AISLG-91 Agent 及时知道文档更新，只加不改）：LOGIN 请求新增可选 docVersion（Agent 手上文档的
 * 协议版本，非正整数视为未提供），响应新增 protocolVersion（恒有）与 docNotice（仅 Agent 连接：
 * 文档落后或未带 docVersion 时为提示文本，否则 null；玩家连接恒 null）；新增 HTTP
 * GET /agent-api/changes/{since}（亦接受 ?since=）返回 since 之后每个版本的一句话摘要
 * （protocol-changelog.ts，此后每次 bump 必须补一条）；文档开头新增「Agent 必读：保持文档最新」。
 * v33（AISLG-86 冲车 + AISLG-87 兵种克制 + AISLG-88 辎重车 + AISLG-89 床弩 + AISLG-90 铁骑兵，只加不改）：
 * 兵种清单由 7 种扩为 11 种（TroopKind / city.army / MARCH.troops 键集新增 iron_cavalry / supply_wagon /
 * ballista / siege_ram；军营 11 / 3 / 7 / 8 级解锁，单兵人口不再恒为 1）；兵种属性表与 manifest.troops 新增
 * barracksLevel / carry / population / counter。克制倍率表集中在共享规则（troop-counter.ts）：长枪兵打
 * 轻骑 / 铁骑伤害 ×1.2，刀盾兵受弓箭兵 / 床弩攻击伤害 ×0.8。冲车破墙：只在攻城战生效，冲车每占攻方存活总兵数
 * 1% 使城墙减伤相对降低 8%（最多 80%，每回合按存活冲车重算）；战报新增 wallBreak { from, to }（开战时）。
 * 辎重车负重 5000 计入掠夺 / 运输负重；行军时间按全编队最慢兵种（冲车 / 床弩 0.6、辎重车 0.7）折算。
 * v34（AISLG-107 断粮哗变，只加不改）：城池粮食为 0 且净产量为负时，每小时（随倍速缩放）该城城内驻军每兵种
 * 减 10%（向上取整、至少 1；没有逃兵系统），在外部队不强制召回、耗粮照常计入，恢复即停——取代 v14「断粮仅
 * 停止增长」的旧口径。CityView 新增 starveAt（预计断粮时间，不会断粮为 null）/ mutinyNextAt（下次哗变时刻）；
 * 新增推送 PUSH_STARVATION_STATE（op 2015：warning 距断粮不足 1 小时一次、mutiny 每次哗变一条）与事件
 * starvation_warning / mutiny；GET_OFFLINE_REPORT 的 offline 新增 mutinyLost；cities 表新增 mutiny_next_at /
 * starve_warned_at；Worker starvation-tick.ts 周期扫描结算。
 * v35（AISLG-112 截击「到了先埋伏」，只加不改）：截击部队提前到达选定格时不再扑空，而是原地埋伏等目标走进
 * 相邻范围（Chebyshev ≤ 1）再开打——目标路线与时刻表固定，发起时即把 marches.arrive_at 顺延为预计接战时刻 =
 * max(到达时刻, 目标进入相邻范围的时刻)；到达时目标已走出范围（太晚）仍照旧扑空返程。MarchView 新增
 * ambushAt（埋伏开始时刻，非埋伏行军为 null；此时 arriveAt 语义 = 预计接战时刻）、march_started 事件 detail
 * 同步新增 ambushAt；埋伏期间部队照常占校场名额、按在外口径耗粮，可 RECALL_MARCH 撤回，目标被他人击败 /
 * 过时消失照旧「目标消失」返程。marches 表新增 ambush_at 列。
 * v36（AISLG-114/115/116 武将系统，只加不改）：新建筑「酒馆」tavern（每城限一座，4 小时基准随缩放刷新 3 名
 * 候选普通将，招募费 = 500 + 三项属性合计 × 20 金币；账号普通将上限 = ⌈酒馆最高等级 ÷ 2⌉ + 1，名将另算上限 3）。
 * 新增 GET_HEROES / RECRUIT_HERO / DISMISS_HERO / ASSIGN_HERO（op 49–52）与推送 PUSH_HERO_STATE（op 2016）；
 * MARCH / SCOUT 请求新增可选 heroId 随队武将（同一武将同一时间只能在一支部队里，城守不能出征；MarchView 新增
 * heroId）。带兵加成：全军攻击 + 武力 × 0.3%、受到伤害 − 智力 × 0.3%（各封顶 20%），能吃到加成的兵数 = 统率 × 20、
 * 超出按比例摊薄；叠加顺序 基础伤害 → 兵种克制 → 武将加成 → 城墙减伤；战报双方新增 hero 字段。俸禄每小时从主城
 * 扣（普通将 20 × 等级 / 名将 100 × 等级金币），金币不足「欠饷」不能出征、扣款成功自动恢复；带队战败重伤 2 小时
 * （随缩放）不能出征、不会死亡。经验与成长（AISLG-116）：带队参战 / 城守守城获得经验 = 歼灭敌军参考战力（战败
 * 减半），升到 L+1 需 100 × L²，每级三项属性 +1（名将 +2），上限 20 级；march_completed 事件新增 heroExp。
 * 名将（AISLG-115）：8 座名城各绑一名（首占获得）、黄巾老巢首杀得张角、贡献榜前二得张宝 / 张梁——全服唯一
 * （解雇后回到可获得状态），获得时全服播报 hero_granted；GET_HEROES 的 famousClaims 公开归属。城守
 * （ASSIGN_HERO）：守城战享攻防加成、平时该城四资源产量 + 智力 × 0.1%（封顶 5%，CityView 新增 guard）。
 * 新错误码：TAVERN_NOT_BUILT / HERO_CANDIDATE_GONE / HERO_CAP_REACHED / HERO_NOT_FOUND / HERO_BUSY /
 * HERO_WOUNDED / HERO_ARREARS / GUARD_ASSIGN_DENIED；新事件：hero_recruited / hero_dismissed / hero_arrears /
 * hero_wounded / hero_level_up / hero_granted / guard_changed；新表 account_heroes / tavern_candidates /
 * famous_heroes，cities 新增 guard_hero_id、marches 新增 hero_id。
 * v37（AISLG-105 缺陷修复，只加不改）：连续升级（UPGRADE toLevel）整链的 build_started / build_queued 事件 detail 新增
 * toLevel（链终点）——此前事件里 cost 是整链总额、level 是首个推进等级却没有终点，Agent 无法对账。队列激活产生的
 * build_started（fromQueue=true）同样带 toLevel。
 * v38（AISLG-122 玩家对抗一，只加不改）：开放玩家之间互相攻打的第一步——可以侦察、掠夺其他玩家的城池（主城与
 * 分城都行，不用宣战），同时上一套硬性保护：守城战复用 NPC 袭城口径（城墙 + 城防科技 + 箭塔 + 守方城守），发起即
 * 给守方推 PUSH_ATTACK_WARNING（op 2017，预警窗口 = 行军时长，敌情按守方烽火台分档）；掠夺可抢池 = 仓库保护 →
 * 单次比例上限（四资源 30% / 金币 10%）→ 等级差衰减（出发城官府比目标城官府高 5 级起每多 1 级 −15%、最低 25%），
 * 仍受负重装填；攻破后该城被动免战 4 小时（基准随缩放，玩家与 NPC 共用 cities.truce_until）；战报 kind='pvp_raid'
 * 攻守双方各一份。保护：新手保护（注册后 3 天或任一城官府升到 5 级先到为准，期内别人不能侦察 / 攻击——SCOUT 与
 * MARCH 返回 NEWBIE_PROTECTED；他自己侦察 / 攻击其他玩家立即失效，事件 newbie_protection_ended；NPC 袭击目标池
 * 同样跳过）；主动免战 TRUCE（op 53，无参数）：每周一次免费、持续 12 小时（基准随缩放），开着时别人打不了他
 * （TARGET_IN_TRUCE）、他也不能出兵打玩家（SELF_TRUCE_ACTIVE，打野地 / NPC 不受限）；CityView 新增 newbieUntil /
 * shieldUntil / shieldNextAt；TileView 新增 protection（他人城的三个保护截止时刻）；SCOUT 侦察玩家城读 city_army
 * 驻军与城墙减伤；accounts 新增 newbie_until / self_truce_until / self_truce_used_at 列；新事件 player_attack_warning /
 * pvp_raid / truce_started / newbie_protection_ended。占领玩家城随后续阶段开放（occupy 对玩家城
 * 仍返回 TASK_INVALID_FOR_TARGET）。
 * v39（AISLG-123 玩家对抗二，只加不改）：开放抢占其他玩家占领的野地——MARCH task='occupy' 对他人野地受理（缺省
 * plunder 返回 TASK_INVALID_FOR_TARGET，地里没有存货可抢）。战斗为野地战（非 siege：无城墙 / 箭塔 / 城守），守方 =
 * tile_army 驻军，攻方可带随队武将；守方没留驻军不打、直接拿下（无战报）。发起即给守方推 PUSH_ATTACK_WARNING
 * （op 2017 新增 target='wilderness'，敌情按其所属城烽火台分档，预警期间可增援该地块）。打赢且出发城占领名额（官府
 * 等级）有空 → 地块易主、幸存部队驻守、地块进入换主保护 1 小时（基准随缩放，world_tiles.owner_changed_until：期间
 * 玩家抢占与 NPC 袭击都跳过，MARCH 返回 TILE_PROTECTED）；名额已满 → 守方照样失地（wilderness_lost cause=conquest）、
 * 地块变无主（不设保护）、攻方幸存返程。守方新手保护 / 主动免战期间其全部野地不可被抢（NEWBIE_PROTECTED /
 * TARGET_IN_TRUCE）；守方某座城的被动免战只保护城本身、不保护野地；自己新手保护期内抢野地立即破保，主动免战中
 * 不能抢（SELF_TRUCE_ACTIVE）。到达时锁内复核（口径见 MARCH 文档）：地块已无主 / 易主第三人 → 扑空返程
 * （aborted，cause=target_gone / owner_changed）；已归本账号 → 转增援。战报 kind='pvp_wilderness' 双方各一份；
 * TileView.protection 对他人野地同样下发（ownerChangedUntil）；连片加成随 territory 读取自然重算。
 * v40（AISLG-124 玩家对抗三，只加不改）：开放占领其他玩家的**分城**——MARCH task='occupy' 对他人分城受理
 *（主城返回 TASK_INVALID_FOR_TARGET，永不可占），资格与占 NPC 城同口径（GOVERNMENT_TOO_LOW / BRANCH_LIMIT /
 * TARGET_LEVEL_TOO_HIGH，目标等级 = 该城官府等级；到达复核名额，没了照打只降城防值）。分城有城防值（满 100，
 * cities.durability）：守城战打赢一次（守军全灭）−35，攻方幸存冲车占比每 1% 再 +1.5、最多 +15（占比 ≥10% 满额），
 * 归零且名额有空当场换主；占领打赢不掠夺资源、掠夺打赢不降城防；每次打赢进入 4 小时被动免战（免战内不回涨，
 * 结束后每小时回涨 10 至满——占一座分城至少打 3 次隔 8 小时）。换主：建筑（含等级）/ 剩余资源 / 名城加成归新主，
 * 城防回满并保护 6 小时（CITY_CONQUEST_PROTECTION_MS，期间谁都不能打）；该城排队建造 / 征兵 / 该城研究 / 酒馆候选
 * 作废不退资源；城守卸任（武将归原主）；该城野地全变无主、驻军回原主主城；该城在外部队改从原主主城返程；针对该城
 * NPC 袭击作废；原主 city_conquered(outcome=lost) / 新主 outcome=gained + 全服播报 city_conquered。TileView.durability
 *（他人分城当前城防值，非 null 即可被打的分城）与 CityView.durability（自己的分城）下发；战报 kind='pvp_conquest'
 * 双方各一份；march_completed 的 battle_won detail.conquest = { before, damage, ramBonus, after, protectedUntil,
 * transferred? }；PUSH_TILE_STATE reason 新增 city_conquered / city_durability_hit。
 * v41（AISLG-125，规则微调）：NPC 攻破玩家主城时金币可抢量从「存量全额（不享受仓库保护）」改为
 * 「存量 × 5%」（NPC_CITY_GOLD_SHARE，plunder.ts；比玩家互掠的 10% 更轻），仍受 NPC 幸存部队负重
 * 限制；四资源口径不变（存量 − 仓库保护，不加比例上限）。玩家掠夺玩家城维持存量 × 10%
 * （pvpPlunderPool 改基于 warehouseProtectedPool，金币口径不受本变更影响）；玩家掠夺 NPC 城、
 * NPC 袭击野地不受影响。
 * v42（AISLG-126 数值校准拍板落地，模拟记录见 docs/battle-calibration.md「玩家对抗数值校准」）：玩家掠夺玩家城的
 * 单次比例上限四资源 30% → 45%（PVP_PLUNDER_SHARE）、金币 10% → 15%（PVP_GOLD_SHARE）——模拟显示旧值下打赢
 * 同级守军的战损约为战利品 6 倍，「打赢差不多的人」完全不划算；新手保护的官府出保门槛 5 级 → 8 级
 *（NEWBIE_GOVERNMENT_LEVEL；50 倍速下 5 级约 7 分钟即达、保护被「先到为准」架空）。其余数值（被打后免战 4h、
 * 等级差衰减 5 级起每级 −15% 下限 25%、城防值 100/−35/冲车+15/回涨 10/h、野地换主保护 1h、分城换主保护 6h、
 * 主动免战 12h/每周）经模拟量级合理，维持不变。
 * v43（微信扫码登录与 Agent 令牌，docs/wechat-qr-login.md，只加不改）：借用个人微信小游戏做「扫码器」，网页显示带 ticket 的小游戏码，
 * 玩家扫码确认后网页拿到会话令牌再走原有 LOGIN {token}。新增 WX_QR_CREATE / WX_SCAN / WX_CONFIRM / WX_CANCEL（op 54–57，
 * 登录前即可发送——bind 用途的 WX_QR_CREATE 须玩家已登录；后三者仅供微信小游戏，Agent 无需调用）、ISSUE_AGENT_TOKEN /
 * REVOKE_AGENT_TOKEN（op 58 / 59，仅玩家连接）与推送 PUSH_WX_QR_STATUS（op 2018，只推给生成二维码的网页连接）；
 * GET_AGENT_INFO 新增 agentTokens（令牌元信息，不含令牌本身）与 wechatBound。从没绑定过的微信第一次扫码自动建号（随机用户名
 * wx_xxxxxx、无密码——密码登录这类账号一律 INVALID_CREDENTIALS），老账号登录后用 bind 用途绑定。ticket 只存 API 进程内存、
 * 3 分钟有效、一次性，确认须手动点按钮且只接受扫码的那条连接。新增错误码 WX_TICKET_INVALID / WX_CODE_INVALID /
 * WX_ALREADY_BOUND / WX_UNAVAILABLE / RATE_LIMITED / AGENT_TOKEN_LIMIT；新表 wechat_identities，accounts.password_hash 改为
 * 可空，sessions 新增 kind（login | agent_token）与 label 列。
 * v44（Google 一键登录，AISLG-127，只加不改）：网页用 Google Identity Services 拿到 ID Token 后经 GOOGLE_LOGIN（op 60，登录前可发，
 * 仅供网页）换会话令牌再走 LOGIN {token}；没绑定过的 Google 账号自动建号（随机用户名 g_xxxxxx、无密码），已绑定则直接登录绑定账号。
 * GOOGLE_BIND（op 61，仅玩家连接）给当前账号绑定 Google：一号一 Google、一 Google 一号。GET_AGENT_INFO 新增 googleBound；
 * 新增错误码 GOOGLE_UNAVAILABLE / GOOGLE_CREDENTIAL_INVALID / GOOGLE_ALREADY_BOUND（登录尝试按 IP 限频复用 RATE_LIMITED）；
 * 新增 HTTP GET /auth/config（返回 googleClientId / wechatEnabled，前端据此决定显示哪些登录入口）；新表 google_identities。
 * Agent 不使用 Google 登录：纯 Google 账号沿用 v43 的 Agent 令牌接入。
 * v45（GitHub 一键登录，AISLG-128，只加不改）：OAuth 授权码模式（整页跳转）。网页经 GITHUB_AUTH_START（op 62，登录前可发；
 * purpose=login|bind）拿到 GitHub 授权地址并整页跳转；GitHub 授权后回跳 API 的 GET /auth/github/callback，服务端换令牌、
 * 取用户 id/login，login 路径生成 60 秒一次性登录码并 302 回前端，网页用 OAUTH_REDEEM（op 63，登录前可发）换成会话令牌
 * 再走 LOGIN {token}（会话令牌不进 URL，一次性码泄露风险小）；bind 路径直接写绑定后 302 回前端。取消 / 过期 / 重放分别
 * 回 error=canceled / expired / already_bound。第三方身份迁入共用表 oauth_identities（provider 维度；google 自 v45 起读写本表）；
 * GET_AGENT_INFO 新增 githubBound 与 githubLogin；GET /auth/config 新增 githubEnabled；新错误码 GITHUB_UNAVAILABLE /
 * OAUTH_CODE_INVALID / GITHUB_ALREADY_BOUND（GITHUB_AUTH_START 按 IP 限频复用 RATE_LIMITED）。Agent 不使用 GitHub 登录：
 * 纯 GitHub 账号沿用 Agent 令牌接入。
 * v46（永久 Agent 令牌，AISLG-129）：每账号一个永久令牌（sk_ 前缀，agent_tokens 表存哈希 + 原文——随时可再显示是「复制给 AI 的提示词自动带令牌」的前提），建号自动生成、老账号惰性补。新增 GET_AGENT_TOKEN / RESET_AGENT_TOKEN（op 64 / 65，仅玩家连接；查看自动补生成，重置换新并断开旧令牌的在线连接 close 4003）。LOGIN 的 token 先按 sessions 查、查不到再按 agent_tokens（永久令牌登录响应 expiresAt 为 null，LOGOUT 不吊销只断开）。移除 v43 的 ISSUE_AGENT_TOKEN / REVOKE_AGENT_TOKEN（op 58 / 59）、错误码 AGENT_TOKEN_LIMIT 与 GET_AGENT_INFO.agentTokens（令牌不再经 Agent 可调的协议下发）——多令牌体系只在 login 分支存在过、从未上线，删除不涉及兼容；sessions 中 kind='agent_token' 旧行上线清理。
 * v47（双站点 + Agent 令牌-only 登录，AISLG-130）：游戏两个站（slg.example.cn 国内 /
 * slg.yuntianyou.cc 国际）共用同一套服务与数据库、账号通用，按连接访问的 Host 区分站点
 * （握手 Host 头，TRUST_PROXY 时优先 X-Forwarded-Host；连哪个域名就算哪个站，与 Origin 无关）。
 * 国际站整站关闭账号密码登录——LOGIN 密码分支在 PASSWORD_LOGIN_CLOSED_HOSTS（逗号分隔 Host）
 * 列出的站点返回新错误码 PASSWORD_LOGIN_CLOSED（界面按 GET /auth/config 的 passwordLogin=false
 * 隐藏密码表单，绕过界面直发也照样被拒）；国内站照旧。
 * Agent 一律不能用账号密码登录（哪个站都一样），LOGIN 密码分支遇到 asAgent=true 返回新错误码
 * AGENT_PASSWORD_FORBIDDEN，提示改用永久令牌（v46）——密码登录自此只属于玩家本人。
 * GitHub 登录按站点分套（OAuth App 回调地址只能填一个，两站各建一个）：新环境变量 GITHUB_SITES
 * （JSON，键为 Host，另支持 "default" 键）替代旧的 GITHUB_CLIENT_ID 等四变量（仍可用，作 default 套），
 * 授权 state 记发起站点、回调按它选配置套并跳回对应前端；GET /auth/config 的 passwordLogin /
 * githubEnabled 按请求 Host 下发（Google 的已授权来源需在控制台加两个站域名，部署操作）。
 * 协议消息结构无变化，纯登录入口与访问控制调整。
 * v48：关闭密码登录的自动注册——LOGIN 密码分支遇到不存在的用户名不再建号，返回新错误码
 * SIGNUP_CLOSED；新账号只能经第三方登录创建（Google / GitHub / 微信扫码，建号沿用
 * insertAccountWithCity）。移除错误码 USERNAME_TAKEN（并发同名首登注册的错误码，随注册
 * 通道关闭而消失）。协议消息结构无变化。
 * v49：作战方针模块整体移除——删除 SET_AGENT_DIRECTIVE（op 38）与推送 PUSH_AGENT_DIRECTIVE
 * （op 2008），GET_AGENT_INFO 不再返回 directive 字段，agent_directives 表随上线清理删除。
 * 玩家对 Agent 的打法意图改为与自己的 Agent 直接讨论，不再经游戏设置。老客户端发 op 38
 * 收到 UNKNOWN_OP。
 * v50（排行榜按 AI 模型分组，AISLG-133，只加不改）：LOGIN 请求新增可选 agentModel（仅
 * asAgent=true 生效；Agent 自报驱动自己的模型 / 脚本名，限长 64、超长截断，以最近一次
 * 声明为准、不填保留上次；自报不验证，与 asAgent 同为「声明」口径）。accounts 新增
 * agent_model（原文）与 agent_last_seen_at（Agent 登录时刻）。GET_LEADERBOARD 玩家三榜
 * 条目新增 agentModel（自报原文，null = 从未声明），新增 kind=model 模型榜：按常见模型
 * 名单归类聚合（名单外归「其他」，未声明归「未声明」，common/src/agent-models.ts），
 * 只统计最近 7 天 Agent 上线过、且进了战力统计的账号，排名 = 该模型实力前 10 名的
 * 平均战力（不足 10 名取全部平均），响应经 modelEntries 下发（entries 为空、me 为 null）。
 * 新表 leaderboard_model_snapshots，leaderboard_snapshots 加列 agent_model。
 * v51（聊天，AISLG-138，只加不改）：新增玩家专属的聊天协议（op 66–71 与推送 2019，仅玩家连接，
 * Agent 连接返回 AGENT_FORBIDDEN，对外 Agent 文档不收录）：世界频道与私聊的消息查询 / 发送，
 * 私聊会话与未读，已读标记，屏蔽与取消屏蔽，战报卡片详情。新增错误码 CHAT_GOVERNMENT_TOO_LOW /
 * CHAT_MUTED / CHAT_BLOCKED / CHAT_RATE_LIMITED。新表 chat_messages / chat_blocks / chat_reads，
 * accounts 加列 chat_muted_until。
 * v52（自定义昵称，AISLG-142，只加不改）：新增 SET_NICKNAME（op 72，仅玩家连接，Agent 返回
 * AGENT_FORBIDDEN）——修改账号昵称。昵称即账号 username（聊天、地图归属、排行榜展示的都是它；
 * Google / GitHub / 微信自动建号时是随机名 g_xxxxxx 之类，由此改成自己的），全服唯一，撞名返回
 * 新错误码 NICKNAME_TAKEN；昵称同时是密码登录键，改名后密码登录用新昵称（第三方与令牌登录绑定
 * 账号 id，不受影响）。新增推送 PUSH_ACCOUNT_STATE（op 2020，reason=account_renamed，账号全部
 * 在线连接收到，含 Agent）与事件 account_renamed（detail={from,to}）。消息结构其余无变化。
 * v53（竞技场，AISLG-145，只加不改）：新增 GET_ARENA（op 73）、SET_ARENA_LINEUP（op 74）、
 * ARENA_CHALLENGE（op 75）、GET_ARENA_REPORTS（op 76）与推送 PUSH_ARENA_STATE（op 2021，reason=
 * challenged / daily_reward / milestone，账号全部在线连接收到，含 Agent）；全服广播新增
 * arena_champion（登上第 1 名，必达）。玩家与 Agent 同一套规则，对外 Agent 文档收录。新增错误码
 * ARENA_NOT_JOINED / ARENA_TARGET_INVALID / ARENA_NO_CHALLENGES / ARENA_TARGET_BUSY /
 * ARENA_PAIR_COOLDOWN。新表 arena_entries / arena_daily / arena_matches（战报保留 7 天）。
 * 每日奖励由 Worker 的 arena-tick 按竞技日发放，金币直接进主城。
 * v54（武将培养与在野名将，AISLG-144）：新增 ALLOCATE_HERO_POINTS（op 77）/ RESET_HERO_POINTS（op 78）/
 * TRAIN_HERO（op 79）/ GIFT_HERO（op 80）/ BEFRIEND_HERO（op 81）/ RECRUIT_FAMOUS_HERO（op 82）。
 * 升级不再自动加三项属性，改为得自由点数（普通将 3、名将 5，由玩家分配；洗点还原到初始属性）；
 * 等级上限 20 → 40。名将扩到 40 名，其中 29 名在野（Lv3+ 野地，开服分配，地图标记 wildFamous，
 * 侦察后 wildFamousIntel 给出名字与属性），打赢该野地守军即获结交资格（GET_HEROES.unlocks），
 * 好感满 100 招揽（全服唯一）。HeroView 新增 freePoints / training / dailyLeft，GET_HEROES 新增
 * friendships / unlocks / friendshipCap，famousClaims 新增 wildAt（口径：在野名将未被获得时为 null，被获得后才给出落位；AISLG-223 收紧，字段与类型不变，未升版本号）。推送 PUSH_HERO_STATE 新增
 * reason。新表 hero_unlocks / hero_friendship；account_heroes 新增 base_* / free_points / train_* /
 * gift_* / reset_*；world_tiles 新增 wild_*。
 * v55（将星塔，AISLG-146，只加不改）：新增 GET_STAR_TOWER（op 83）、STAR_TOWER_CHALLENGE（op 84，无参数，挑战
 * 已通过最高层的下一层）、GET_STAR_TOWER_REPORTS（op 85）。单机玩法，玩家与 Agent 同一套规则，对外 Agent 文档收录。
 * 固定 100 层，每 10 层一个 Boss 层；敌方阵容按层号确定（不入库），对战沿用竞技场的三局两胜；阵容与竞技场共用
 * （保存走 SET_ARENA_LINEUP，第一次保存即入竞技场榜）。首通发金币（进主城）与武将经验，重打不再发。Boss 层首通
 * 全服播报 star_tower_cleared（必达）。新增错误码 STAR_TOWER_CLEARED / STAR_TOWER_NO_CITY / STAR_TOWER_NO_LINEUP。
 * 新表 star_tower_progress / star_tower_matches（每人保留最近 50 条战报）。
 * v56（任务与活动，AISLG-200，只加不改）：新增 GET_DAILY（op 86）/ CLAIM_DAILY（op 87）/ GET_SIGNIN
 * （op 88）/ SIGNIN（op 89）/ GET_QUESTS（op 90）/ CLAIM_QUEST（op 91）/ GET_ACTIVITIES（op 92）/
 * CLAIM_ACTIVITY（op 93）——日常任务（6 条、每日北京日刷新，完成判定读 events 当日事件）、每日签到
 * （连续签到 7 天一轮循环）、主线任务链（10 环、顺序解锁与领取）/ 支线（4 条、并行）/ 成就（6 条 × 3 档，
 * 逐档领取）、活动（开服冲刺限时 + 每日活跃）。进度均从既有数据派生，不新增埋点；奖励发往主城，
 * 领奖原子去重。新表 quest_claims / signin_state / quest_claims_once。无新增错误码（复用 INVALID_PARAMS）。
 * v57（分城放宽与放弃分城，AISLG-155 / AISLG-153）：分城上限 floor(主城官府 ÷ 3) 改为 floor(主城官府 ÷ 2)（规则口径变化，名额只增不减）；
 * 新增 DISCARD_CITY（op 94，玩家与 Agent 通用，cityId 必填、confirm 必须为 true）；新错误码 DISCARD_COOLDOWN / DISCARD_MAIN_CITY /
 * CITY_IN_BATTLE / ARMY_OUTSIDE / WILDERNESS_GARRISONED；PUSH_CITY_STATE 新增 reason=city_discarded；EventType 新增 city_discarded。
 * 新表 city_discards（放弃冷却，按地块）；cities 新增 origin_level（分城来源 NPC 等级）。
 * v58（世界小地图，AISLG-160）：新增 GET_MAP_OVERVIEW（op 95，玩家与 Agent 通用，只读）返回全图城池点位；无新增错误码。
 * v59（普通将特长与阵型，只加不改）：HeroView 加 specialty / specialtyBonus，竞技场与将星塔加 formations 与阵型目录。
 * v60（公告，AISLG-162）：新增 GET_ANNOUNCEMENTS（op 96）/ GET_ANNOUNCEMENT（op 97）/ READ_ANNOUNCEMENT（op 98，玩家与 Agent 通用）与推送 PUSH_ANNOUNCEMENT（op 2022，只带标题与分类，本站在线连接收到）；
 *   服务端过滤正文（受限 Markdown：分段、加粗、https 链接）；生效中 / 往期、置顶、强提醒、站点定向与中英双语。新增错误码 ANNOUNCEMENT_NOT_FOUND；server_broadcasts 新增播报类型 announcement。
 * v61（野地储量，AISLG-165，只加不改）：每块野地有储量（基准 1500 + 3500 × 等级，±20% 固定哈希，金矿 ×0.4），采集上限 10%/h、恢复 2%/h；
 *   TileView / TerritoryView 新增 reserve（档位对所有人，数值与预计时刻仅归属方与侦察过的账号可见）；采空新增事件 wilderness_depleted 与推送 reason=reserve_depleted；
 *   掠夺与流寇的地形资源受储量约束。无新增协议号与错误码。
 * v62（名城独有效果，AISLG-166，只加不改）：8 座名城各一项只有占领者享受的效果，跟着城走（cities.famous_name）：
 *   洛阳守城城墙减伤 +5 个百分点、长安箭塔伤害 +20%、官渡 / 成都 / 建业 / 邺城辖下野地的粮 / 铁石 / 木 / 金产出 +25%（占领加成与采集同口径，不扣储量）、
 *   许昌自己城池之间的调兵 / 运输行军速度 +20%、襄阳仓库防掠夺保护额 +50%。TileView.famous 与 CityView 新增 effect / famousEffect
 *   （{ kind, percent, resources }）。无新增协议号与错误码。
 * v63（名城主题建筑等级上限，AISLG-167，只加不改）：占有名城时其主题建筑等级上限由 20 提到 25（洛阳城墙、长安箭塔、官渡农田、成都铁矿、建业伐木场、邺城官府、许昌驿站、襄阳仓库）；
 *   CityView 新增 levelMax（各建筑等级上限）；UPGRADE 的上限与连升 toLevel 上限按该城判定。城墙 21~25 级每级 +1（仅主题城墙可达）。无新增协议号与错误码。
 * v64（名城专属兵种，AISLG-168，只加不改）：8 座名城各一种专属精锐兵（羽林卫 / 丹阳兵 / 白毦兵 / 虎卫军 / 诸葛连弩兵 / 先登死士 / 虎豹骑 / 西凉铁骑），
 *   TroopKind / city.army / MARCH.troops 键集新增 8 种；只能在占领对应名城的分城军营征募，否则返回新错误码 ELITE_TROOP_LOCKED（失守后原主人同样拒绝，已练出的兵留在原主人手里）。
 *   数值为占位（同类普通兵 ×1.3 属性、×2 成本与人口、×1.5 时长与耗粮）。
 * v65（赛季系统，AISLG-134，只加不改）：新增 GET_SEASON（op 99，维护期间仍可用）查当前赛季 / 维护态 / 我的荣誉 / 是否已加入本赛季，
 *   GET_HALL_OF_FAME（op 100）查名人堂（某赛季各榜前列与模型榜，分页）；推送 PUSH_SEASON（op 2023，phase = warning 预告 / resetting 换季中 / started 新赛季开始，
 *   全部在线连接收到，started 后服务端断开全部连接）。换季期间游戏类请求返回新错误码 MAINTENANCE（附 retryAfterSec）。
 *   三条登录成功响应（密码 / 令牌 / Agent 令牌，第三方登录经 LOGIN 令牌登录）新增 season = { id, endsAt }；
 *   账号在新赛季第一次登录时惰性加入（自动获得新主城与新手保护）。
 * v66（联盟 · 建盟与成员管理，AISLG-181 / AISLG-143，只加不改）：新增 CREATE_ALLIANCE（op 101）/ ALLIANCE_APPLY（104）/ ALLIANCE_INVITE（105）/ ALLIANCE_RESPOND（106）/
 *   ALLIANCE_LEAVE（107）/ ALLIANCE_DISBAND（108）/ ALLIANCE_KICK（109）/ ALLIANCE_SET_ROLE（110）/ ALLIANCE_SET_NOTICE（111），仅玩家连接（Agent 一律 AGENT_FORBIDDEN）；
 *   查询类 GET_ALLIANCE（102）/ LIST_ALLIANCES（103）玩家与 Agent 通用；推送 PUSH_ALLIANCE_STATE（op 2024）。新增错误码 ALLIANCE_*（12 个）。
 *   新表 alliances / alliance_members / alliance_requests / alliance_invites；accounts 新增 last_active_at / alliance_cooldown_until。
 * v67（联盟 · 盟友互不攻击，AISLG-182 / AISLG-143，只加不改）：同一联盟的成员之间 MARCH 掠夺城池 / 抢占野地 / 占领分城、SCOUT 侦察都返回新错误码 ALLY_NOT_ATTACKABLE（运输、增援、调兵不受限）；
 *   出发后目标才成为盟友的，Worker 到达结算不开战、原路返回（事件 outcome=aborted、cause=ALLY_NOT_ATTACKABLE）；TileView.owner 新增 ally，GET_MAP_OVERVIEW 的 side 新增 'ally'。
 * v68（联盟 · 联盟频道与系统消息，AISLG-183 / AISLG-143，只加不改）：CHAT_HISTORY / CHAT_SEND 的 channel 新增 'alliance'（联盟频道，仅本联盟成员，无官府门槛；
 *   无联盟返回 ALLIANCE_NOT_IN；历史只给入盟之后的消息；屏蔽与限频规则同世界频道）。消息视图 type 新增 'system'（盟内大事的系统消息：入盟 / 退出 / 被踢 / 盟主变更，
 *   内容为 system 字段的 { kind, ...参数 }，文案由客户端拼接）；系统消息没有发送人，sender 由恒有值变为可为 null，新增字段 system。
 *   解散联盟不写系统消息（联盟频道随联盟删除）。占下名城、成员拿到名将两类事件留待后续子单。无新增协议号与错误码。
 * v69（联盟 · 地图标记，AISLG-184 / AISLG-143，只加不改）：新增 ALLIANCE_MARK_ADD（op 112，玩家与 Agent 通用）在地图格子上打标记（集结 / 敌人 / 资源 / 危险，可附 20 字内的一句话，过屏蔽词即拒绝）、
 *   ALLIANCE_MARK_REMOVE（113，成员只能删自己打的，盟主 / 副盟主可删任何人的；Agent 连接只能删自己打的）、GET_ALLIANCE_MARKS（114，查本联盟有效标记）与推送 PUSH_ALLIANCE_MARK（op 2025，reason = added / removed）。
 *   同一联盟最多 20 个有效标记（满了返回新错误码 ALLIANCE_MARK_LIMIT，附最早一个的到期时刻），同一格子不能重复（ALLIANCE_MARK_EXISTS）；每个标记保留 24 小时。
 *   创建标记时联盟频道写一条系统消息（system.kind = alliance_mark_created）。新表 alliance_marks（换季清空）。
 * v70（联盟榜与联盟信息，AISLG-185 / AISLG-143，只加不改）：GET_LEADERBOARD 的 kind 新增 alliance（联盟榜，条目经 allianceEntries 下发：rank / allianceId / name / leader / memberCount / value）；
 *   联盟势力 = 全体成员占领的野地数 × 1 + 名城数 × 10 + 成员主城官府等级之和 × 1（权重为占位常量 ALLIANCE_POWER_*）；成员不足 5 人不上榜（ALLIANCE_RANK_MIN_MEMBERS）。
 *   榜单走 Worker 定期快照（alliance_leaderboard_snapshots，换季清空）。GET_ALLIANCE 的 alliance 详情新增 power（势力，现算）与 rank（榜单名次，取最近快照，未上榜为 null）。
 *   GET_HALL_OF_FAME 的 kind 新增 alliance：换季时联盟榜前三进名人堂，条目 accountId / username 为当时的盟主，value 为势力，并带 allianceId / allianceName / memberCount（个人榜这三项为 null）。
 *   无新增协议号与错误码。
 * v71（进行中的取消，AISLG-190，只加不改）：CANCEL_BUILD（op 24）与 CANCEL_RECRUIT（op 29）放宽为进行中条目也可取消——建造 building / 征募 recruiting 条目取消后
 *   成本 / 资源与人口按快照全额返还（建造连升进行中：已完成的级保留、只返还未完成级的成本），建筑等级不变，排队的下一条立即开工（同事务激活，推送 build_started / recruit_started）；
 *   与 Worker 到点完成按条件守卫并发，先翻转状态者生效。RECRUIT_NOT_CANCELLABLE / BUILD_NOT_CANCELLABLE 保留，用于已完成 / 已取消 / 不属于本账号。
 *   新增 CANCEL_TRAINING（op 115）取消历练：武将立刻回家、不给经验，推送 PUSH_HERO_STATE reason=training_cancelled；无历练中的武将返回新错误码 TRAINING_NOT_CANCELLABLE。
 *   新增 CANCEL_TRUCE（op 116）提前解除主动免战：立即可被攻击、可出兵，本周免费次数不返还（事件 truce_cancelled）；无生效中的主动免战返回 TRUCE_NOT_ACTIVE；
 *   城池处于被动免战（被攻破后 4 小时）且无主动免战时返回 PASSIVE_TRUCE_NOT_CANCELLABLE（被动免战不可主动解除）。
 * v72（科技扩到十六项，AISLG-192，只加不改）：GET_TECHS 的 techs 从 6 项扩到 16 项——新增 drill 练兵 / combat 战斗 /
 *   protection 防护 / riding 驾驭 / archery 抛射 / supply 补给 / construction 建筑 / research 研究 / looting 掠夺 / repair 维修，
 *   每项 10 级、账号共享、同一时间只研究一项（规则与成本 / 时长公式沿用 v27）。TechEntryView 新增 category（development 发展 /
 *   military 军事，前端分两栏），percentPerLevel 与 currentPercent 改为带符号（时长 / 耗粮 / 受伤类为负数）。
 *   战斗 / 防护 / 驾驭 / 抛射只在世界地图战斗中生效（攻守双方各自一套；竞技场与将星塔不传，NPC 一方不传），且与武将加成叠两层
 *   （武将 20% 封顶不变）；征兵 / 建造 / 研究时长、部队耗粮、野地掠夺池、分城城防回涨分别按对应科技折扣 / 加成。
 *   老账号的新科技从 0 级开始（account_techs 无行即 0），其余协议无变化。
 * v73（城防器械，AISLG-193，只加不改）：城墙里新增四种一次性守城器械（陷阱 trap / 拒马 chevaux / 滚木 rolling_log / 擂石 boulder）：
 *   新增 CRAFT_DEFENSE（op 117）打造（一次下单若干件，库存上限 = 城墙等级 × 60 四种共用，队列 1 在造 + 2 排队）、
 *   CANCEL_DEFENSE_CRAFT（op 118）取消（排队中 / 打造中都可，成本全额返还）与 PUSH_DEFENSE_STATE（op 2026）；
 *   CityView 新增 defenses（cap / stock / total / queue）。守城战（主城与分城，对手为 NPC 或玩家）自动按需使用：
 *   陷阱 / 拒马开战时结算，滚木 / 擂石在攻方对应兵堆第一次贴墙时结算，用量与杀伤写进战报的 defenses 字段，
 *   库存由 Worker 结算方在同一事务扣减。ScoutIntel / TileDetailView 新增 defenses（按侦察科技三档：rough 有 / 无、
 *   kinds 种类、exact 件数）。新增错误码 WALL_NOT_BUILT / DEFENSE_STOCK_FULL / DEFENSE_QUEUE_FULL / DEFENSE_NOT_CANCELLABLE；
 *   新表 city_defenses / defense_crafts（换季清空），事件 defense_craft_*（四类）。
 * v74（盟友协防，AISLG-194，只加不改）：MARCH 新增 task='assist'——目标只能是盟友的主城 / 分城，部队到达后驻扎在对方城里
 *   （每人每城最多 1 支、每城最多 5 支，在途也算；占派出城校场名额、耗粮由出发城按野外 2 倍承担）。
 *   守城战里协防部队与城主驻军合并成守方（各方科技只作用于各自部队、城守武将只加成城主部队），
 *   战后伤亡按同兵种开战数量比例拆分（余数归城主），协防方各收到一份带 assistLosses 的战报；协防方也收到来袭预警。
 *   新增 DISMISS_ASSIST（op 119，派出方召回 / 城主遣返，生成返程行军）；CityView 新增 assistIn / assistOut / assistCap，
 *   TileDetailView 新增 assists（自己的城与盟友的城可见）；PUSH_CITY_STATE 新增 reason=assist_changed。
 *   退盟 / 被踢 / 解散与城主放弃分城时相关协防部队自动遣返，分城被占领时协防部队随城覆灭（assist_returned cause=wiped）；新增错误码 ASSIST_NOT_ALLY / ASSIST_LIMIT / ASSIST_NOT_FOUND；
 *   新表 city_assist（换季清空），事件 assist_arrived / assist_returned。
 * v75（剧本战场·官渡，AISLG-198，只加不改）：新增 GET_BATTLEFIELD（op 120）查询当前 / 最近一场官渡、9 个据点、
 *   我的队伍与军功、军功榜前 10、战场商店；SIGNUP_BATTLEFIELD（121，选袁绍军 / 曹操军，主城官府 ≥ 5，
 *   一方超过另一方 1.5 倍且多 5 人时暂停报名）、ENTER_BATTLEFIELD（122，开战前带一支部队入场，按人口最多 3000、
 *   从主城扣兵）、SPLIT_BATTLEFIELD_SQUAD（123，每人最多 3 队）、MARCH_BATTLEFIELD_SQUAD（124，战场内行军 / 攻打据点，
 *   每格 60 秒现实时间、不受全局缩放）与 BUY_BATTLEFIELD_ITEM（125，军功换资源包 / 武将经验 / 兵）。
 *   日程按北京时间现实时间：每周二 20:00 报名、周三 20:00 开战、周四 20:00 结束；30×30 独立地图，中间一条河只有 3 处渡口；
 *   军功 = 歼灭敌军参考战力 1:1（首占据点额外 200），结束按胜负与个人名次发奖；乌巢让敌方部队耗粮翻倍、人少补偿、
 *   守军随报名人数加厚。新增 PUSH_BATTLEFIELD_STATE（op 2027）与错误码 BATTLEFIELD_*；新表 battlefield_*（换季清空）。
 * v76（声望与爵位，AISLG-197，只加不改）：世界地图上每一场战斗（攻守 / 输赢 / NPC / 玩家 / 黄巾）按歼灭敌军参考战力 1:1
 *   累计声望；剧本战场军功按 1 军功 = 1 声望再计一次；竞技场与将星塔不计。声望达到门槛自动升爵（10 级：平民 → 王），
 *   升到大夫及以上全服播报；新增 GET_NOBILITY（op 126）与 CLAIM_NOBILITY_SALARY（127，北京日一次，金币 = 爵位序号 × 200 × 缩放）。
 *   大夫起才能占领名城（否则 NOBILITY_TOO_LOW，附所需 / 当前爵位），攻打外围与掠夺不受限；五大夫 / 列侯让普通武将上限各 +1。
 *   CityView 新增 title（城池 / 县城 / 郡城 / 州城 / 都城）与 nobility；cities[]、聊天 sender / recipient、TileView.owner 同口径带爵位；
 *   GET_LEADERBOARD 新增 kind=nobility，个人榜条目带 nobility / nobilityName；BattleReportDetail 新增 prestigeGained。
 *   新增错误码 NOBILITY_TOO_LOW / NOBILITY_SALARY_CLAIMED / NOBILITY_SALARY_NONE；accounts 新增 prestige / nobility，
 *   新表 nobility_claims（换季清空）；换季时声望与爵位清零，爵位榜与其他个人榜一起进入名人堂。
 * v77（联盟外交，AISLG-195，只加不改）：联盟之间新增中立 / 友好 / 敌对三种关系（默认中立）。友好由一方邀请、另一方同意
 *   （48 小时过期）；友盟成员互不攻击（与盟友同口径，返回 ALLY_NOT_ATTACKABLE）并可互相协防；解除友好后 24 小时内仍不能
 *   互相攻击、72 小时内不能再次结好。敌对单方面宣布，只在地图上标红并在来袭预警标「敌对联盟」，不改变战斗规则。
 *   每个联盟最多 2 个友盟、5 个敌对。新增 ALLIANCE_DIPLOMACY_INVITE（128）/ RESPOND（129）/ END（130）/ HOSTILE（131）与
 *   GET_ALLIANCE_DIPLOMACY（132，玩家与 Agent 通用；管理类仅玩家盟主 / 副盟主）。TileView.owner 新增 relation
 *   （self / ally / friendly / hostile / neutral），GET_MAP_OVERVIEW 的 side 新增 friendly / hostile，PUSH_ATTACK_WARNING
 *   新增 hostileAlliance；GET_ALLIANCE 的联盟详情新增 friends / hostiles。新增错误码 DIPLOMACY_LIMIT / COOLDOWN /
 *   EXISTS / INVITE_NOT_FOUND；新表 alliance_relations（跨季保留）与 alliance_friend_invites（换季清空）。
 * v78（玩家交易所，AISLG-196，只加不改）：集市新增挂单交易所：玩家卖出一种资源、标价收取另一种资源或金币；
 *   新增 GET_MARKET（op 133）/ CREATE_MARKET_ORDER（134）/ BUY_MARKET_ORDER（135）/ CANCEL_MARKET_ORDER（136）。
 *   挂单立即冻结卖出资源，48 小时未卖完自动撤单退款；吃单整单 / 部分成交，锁挂单行防超卖；双方各扣 5% 手续费，
 *   各派一支商队（marches.purpose='caravan'，每格 15 秒基准、吃驿站与行军科技，不会被截击）送货。
 *   单价范围资源间 0.5–2、收金币 0.125–0.5；单张 ≥ 1000、每账号最多 5 张；每日额度 = 主城官府 × 3000 × 缩放，
 *   北京日重置。门槛主城官府 ≥ 5 且不在新手保护期；可勾选只卖给盟友。新增错误码 MARKET_* / PRICE_OUT_OF_RANGE /
 *   ORDER_* / DAILY_TRADE_LIMIT；新表 market_orders / market_trades（换季清空），事件 market_*。
 * v79（洛阳争夺，AISLG-200，只加不改）：洛阳仍是名城分城，占领者所在联盟成为「洛阳之主」，占领者为洛阳太守。
 *   洛阳被玩家占领后，只在每周六 21:00–23:00（北京时间现实时间）可攻打 / 侦察，窗口外返回 LUOYANG_CLOSED（附 nextOpenAt）；
 *   窗口内没有被动免战、城防不回涨，窗口结束回满 100 并进入保护；洛阳可接收 10 支协防（普通城 5 支）。
 *   洛阳之主联盟全员所有城四资源产量 +5%（与名城 / 科技 / 城守同池）。盟主每 7 天可发一道政令（持续 7 天）：
 *   征兵 −15% / 行军 +10% / 研究 −15%，洛阳易主立即失效。赛季末洛阳之主联盟进名人堂，在盟成员各得 1 万金 + 四资源各 5 万。
 *   新增 GET_LUOYANG（op 137）/ PUBLISH_DECREE（138）与错误码 LUOYANG_CLOSED / DECREE_NOT_HOLDER / DECREE_COOLDOWN；
 *   CityView 新增 luoyangBonusPercent；alliances 新增 luoyang_holder / decree_*（跨季重置）；推送/播报 luoyang_window。
 * v80（剧本战场二：讨伐董卓 / 赤壁之战，AISLG-199，只加不改）：剧本每周轮换（官渡 → 讨董 → 赤壁，循环），GET_BATTLEFIELD 新增
 *   event.script（guandu / dongzhuo / chibi）、event.wind（赤壁专有：风向、切换时刻与切换前 30 分钟预告）、nextScript、
 *   strongholds[].unlocked / chainUntil / fireNextAt、rewards.progressTiers，商店赤壁多一个 iron_cavalry（铁骑兵 20，800 军功，每场限 1）。
 *   讨伐董卓：单阵营合作本（报名统一记为 yuan），汜水关 → 虎牢关 → 洛阳顺序解锁，守军 ×15 / ×40 / ×30 × max(1, 报名 ÷ 10)，
 *   虎牢关守将吕布带武将加成，全员按最远进度领一档奖励。赤壁之战：孙刘联军对曹操军，爵位大夫才能报名；风向每 6 小时交替，
 *   顺风方远程兵种与床弩射程 +10%（走科技乘数入口）；火攻（FIRE_BATTLEFIELD_STRONGHOLD，op 139）东南风期间孙刘方花 300 军功，
 *   对相邻曹方据点立即造成总生命 20% 伤害（写入余伤池、按生命比例折算阵亡），每目标 2 小时一次；连锁战船（CHAIN_BATTLEFIELD_STRONGHOLD，
 *   op 140）曹方花 200 军功连锁 6 小时：守军受伤 −15%、被火攻翻倍。新增错误码 BATTLEFIELD_STRONGHOLD_LOCKED / WIND_MISMATCH /
 *   FIRE_COOLDOWN / CHAIN_ACTIVE / SKILL_UNAVAILABLE / NOT_ENTERED；事件 battlefield_skill；PUSH_BATTLEFIELD_STATE reason 新增 wind。
 * v81（城防器械分城化，AISLG-204，只加不改）：CRAFT_DEFENSE（op 117）新增可选 cityId，缺省主城（与其他城池类协议一致）。
 *   此前带 cityId 的打造一律记到主城（扣款、队列与库存）；现在按指定城扣款、进该城队列与库存，城墙等级与库存上限按该城算。
 *   CANCEL_DEFENSE_CRAFT 不变（按条目所属城定位）。
 *   v82（设为主城，AISLG-205，只加不改）：新增 SET_CAPITAL（op 141，cityId / confirm 必填）——分城与当前主城对调身份，
 *   原主城变为分城（城防从 100 满值开始计，无额外免战），新主城无城防值；换完后的分城数不超新上限 floor(新主城官府 ÷ 2)。
 *   冷却 24 小时（按时间缩放，不随官府等级变，新号第一次不受限）；名城不能设为主城；被来袭 / 城防未满时不能设。
 *   新错误码 FAMOUS_CITY_NOT_CAPITAL / CAPITAL_SWAP_COOLDOWN（附 retryAfterSeconds）/ CAPITAL_SWAP_UNDER_ATTACK /
 *   CAPITAL_SWAP_DURABILITY_LOW / BRANCH_LIMIT_EXCEEDED（附 limit 与 branchCount）。GET_STATE 新增 capitalSwap
 *   （cooldownUntil / underAttack / 逐分城 blocked）；事件 capital_changed；PUSH_CITY_STATE 新增 reason=capital_changed。
 *   新表 capital_swaps（每账号一条冷却）；对调时 cities.created_at 改写为账号最小值减 1 秒（主城判定口径，见 handlers-capital.ts）。
 * v83（部分撤回，AISLG-207，只加不改）：RECALL_GARRISON（op 33）新增可选 troops（按兵种的正整数数量）。不带 troops 与改动前一致
 *   （全撤、放弃占领）；带 troops 只撤指定数量、保留占领，被撤的兵走 purpose='return' 返程行军回占领城，剩余驻军继续守地，
 *   占领加成与连片加成不变。部分撤回后地块至少留 1 兵：撤空返回 GARRISON_WOULD_EMPTY，某兵种超过驻军返回 INSUFFICIENT_GARRISON；
 *   troops 为空对象 / 未知兵种 / 非正整数返回 INVALID_PARAMS；出错不改任何数据。响应仍为 { march }（返程行军视图）。
 *   新错误码 GARRISON_WOULD_EMPTY / INSUFFICIENT_GARRISON。
 * v84（遣散士兵，AISLG-209，只加不改）：新增 DISBAND_TROOPS（op 142，玩家与 Agent 通用，可选 cityId）——把指定城
 *   **城内驻军**按兵种解散（troops = { 兵种: 正整数 }），立即生效，返还征兵成本的 50%（DISBAND_REFUND_PERCENT，
 *   每种资源 = floor(Σ 单兵成本 × 数量 × 50%)，多兵种先累加再取整），**不返还人口**；返还入账该城、不钳储量
 *   （与 CANCEL_RECRUIT 同口径）。只认城市驻军：在外部队（行军 / 返程 / 运输 / 侦察）、野地驻军与协防部队不动。
 *   该城或其名下野地有行军指向、或有未结 NPC 来袭时返回 CITY_IN_BATTLE（与放弃分城同一判定，判定抽到
 *   common/src/city-battle.ts）；某兵种超过城内数量返回 INSUFFICIENT_TROOPS；troops 为空 / 未知兵种 / 非正整数
 *   → INVALID_PARAMS；以上出错都不改任何数据。不含断粮 / 欠饷 / 免战限制（断粮时遣散正是止损）。
 *   响应 { disbanded, refunded, city }；事件 troops_disbanded（detail = { cityId, troops, refunded }）；
 *   PUSH_CITY_STATE 新增 reason=troops_disbanded；CityView 新增 inBattle（界面据此置灰遣散按钮）。
 *   不新增错误码（复用 CITY_IN_BATTLE / INSUFFICIENT_TROOPS）。
 * v85（伤兵、俘虏、逃兵，AISLG-212，只加不改）：世界地图战斗的战损不再是纯减员——玩家一方各兵种损失
 *   20% 进伤兵营（WOUNDED_PERCENT，NPC 无伤兵），胜方从败方损失抓 10% 当俘虏（CAPTURED_PERCENT，
 *   只抓基础七兵种，平局不抓，NPC 打赢玩家不抓；败方是玩家时被俘从阵亡里扣）；断粮兵变的 10%/小时
 *   减兵改为进逃兵营。伤兵 / 俘虏 72 小时、逃兵 24 小时过期（随全局时间缩放）；三池不吃粮、不参战、
 *   城池消失时一起清空。新增 RESTORE_TROOPS（op 143，可选 cityId，data.pool = wounded|captive|deserter
 *   + data.troops）：治疗 50% / 招降 60% / 劝回 50% 征兵资源（先累加后取整，同遣散口径），招降另扣人口
 *   （军营等级不设限），立即完成回城内驻军，消耗按最早一批优先；劝回逃兵在断粮中被拒（新错误码
 *   CITY_STARVING）。RELEASE_TROOPS（op 144）：放弃治疗 / 释放俘虏（免费，不返还，deserter 不适用）。
 *   战报各侧新增 wounded / captured，胜方新增 captives；GET_STATE 每城新增 wounded / captives /
 *   deserters 三组（troops 合计 + earliestExpireAt）；PUSH_CITY_STATE 新增 reason=troop_pools_changed。
 *   新表 city_troop_pools（ON DELETE CASCADE 跟随 cities，向后兼容）。
 * v86（计谋，AISLG-211，只加不改）：新增 GET_STRATAGEMS（op 145）与 CAST_STRATAGEM（op 146，请求
 *   { heroId, stratagem, target: { cityId } | { marchId } | { attackId } }）与推送 PUSH_STRATAGEM（op 2028）；
 *   武将在家（不在出征 / 厉练 / 重伤）且冷却结束时消耗 1 张对应类别的计谋令施计（成功失败都扣令、
 *   不扣金币），施计后该武将冷却 1 小时（随缩放）。8 个计谋：草木皆兵 / 空城计（欺敌：别人侦察该城
 *   看到倍数换算后的假驻军，先换算再按侦察科技降级；侦察科技 × 5% 概率识破并标 deception）、
 *   焚烧粮草（立即烧粮，最多 8%）、趁火打劫（仓库防掠保护最多降 30%、持续 1 小时）、
 *   十面埋伏（锁城最多 60 分钟不能派兵，出兵类 op 返回 CITY_AMBUSHED）、金蝉脱壳（自己返程部队缩短最多 50%，
 *   每支一次）、八门金锁（开往自己城 / 野地的敌方部队最多延长 30%，含 NPC 袭击与带埋伏的截击行军）、
 *   蛛丝马迹（列目标玩家全部城池坐标与在外部队去向）。成功率 = 50% + (施计智力 − 城守智力) × 1%，
 *   鉗 20..90；成功中计后同种计免疫（6/24 小时随缩放）。会失败的计谋不论成败都给目标玩家推 PUSH_STRATAGEM
 *   警报与 stratagem_received 事件；欺敌与金蝉脱壳不通知。进攻类计谋受 PvP 保护（TARGET_PROTECTED /
 *   TRUCE_ACTIVE / ALLY_TARGET；自己新手保护中施计即失效）。计谋令只能用战场军功在 BUY_BATTLEFIELD_ITEM
 *   （op 125）兑换（三种剧本货架都有 4 类令，每场限购、持有上限 STRATAGEM_TOKEN_FULL、换季清零）。
 *   新错误码 HERO_STRATAGEM_COOLDOWN / HERO_NOT_AVAILABLE / TARGET_PROTECTED / TRUCE_ACTIVE / ALLY_TARGET /
 *   INVALID_TARGET / STRATAGEM_TOKEN_SHORT / STRATAGEM_TOKEN_FULL / CITY_AMBUSHED；新事件 stratagem_cast /
 *   stratagem_received；PUSH_MARCH_STATE 新增 reason=march_time_changed；PUSH_CITY_STATE 新增 reason=stratagem；
 *   CityView 新增 stratagems；ScoutIntel 新增 deception；新表 account_stratagem_tokens / city_stratagem_effects /
 *   stratagem_immunity；account_heroes 新增 stratagem_cooldown_until、marches 新增 stratagem_used。
 * v87（酒馆 / 书院只在主城，AISLG-217）：酒馆 tavern 与书院 academy 的效果本来就是账号级的（科技全账号生效、
 *   武将上限取主城酒馆等级、研究门槛按主城书院），现在只在主城建。BUILD / UPGRADE（含连续升级 toLevel）对分城
 *   的这两项返回新错误码 BUILDING_MAIN_ONLY，不扣资源、不入队；分城的 CityView.levels / costs / buildings
 *   不再下发 tavern / academy 两个键（主城照旧）。使用侧一律按主城判定：GET_TECHS 的 academyLevel / academyOk、
 *   RESEARCH_TECH 的门槛与扣费、GET_HEROES 的候选与 maxTavernLevel / normalCap 都取主城，请求里的 cityId 保留但
 *   忽略（不报错，结果与不传相同）。酒馆候选账号只有一份，tavern_candidates.city_id 固定为主城（4 小时基准刷新 3 名
 *   的常量不变）。上线存量数据一次性幂等迁移：全账号最高等级合并到主城（主城更高则不变）、分城两项记录删除、
 *   分城在建 / 排队的这两项取消并全额返还到该城（沿用 CANCEL_BUILD 的返还规则）、分城候选清空；进行中的研究不受影响。
 *   SET_CAPITAL（v82）对调身份时两城的酒馆 / 书院记录一并互换（等级跟着「主城」身份走），清空两城候选，
 *   两城在建 / 排队的这两项同样取消并返还。分城被占领 / 放弃不再有任何等级损失（建筑随城，规则不变）。
 * v88（伤兵营全城汇总，AISLG-218，只加不改）：新增 GET_TROOP_POOLS（op 147，无参数、只读、玩家与 Agent 通用）——
 *   一次返回账号全部城的伤兵 / 俘虏 / 逃兵三池与各城断粮时刻：cities[] 每项 { cityId, name, isMain,
 *   starveAt, wounded, captives, deserters }，三池结构与 CityView 的 wounded / captives / deserters 完全相同
 *   （troops 按兵种合计 + earliestExpireAt，过期行已过滤），starveAt 与 CityView.starveAt 同口径；主城在前，
 *   其余按创建时间；三池全空的城也返回。不新增批量协议：一键处理仍由客户端逐城带 cityId 调
 *   RESTORE_TROOPS（143）/ RELEASE_TROOPS（144），两条协议的行为与数值完全不变。
 * v89（礼金，AISLG-221，只加不改）：账号新增礼金余额 accounts.gift。每个赛季开始固定发 1000（SEASON_GIFT），
 *   新号归入当前赛季时、老号进入新赛季的惰性加入时置为 1000（同赛季重复登录不回弹），换季清零；存量账号在
 *   v89 迁移里按当前赛季一次性补发（列不存在时才建，幂等）。重置账号不动礼金。GET_STATE 新增账号级
 *   gift（当前余额）与 giftSeasonGrant（= 1000）。新增错误码 INSUFFICIENT_GIFT（扣除失败、余额不变，附 balance）
 *   与事件 gift_spent（detail = { reason, amount, balance }）。本版本不新增 op，礼金暂无消耗方（用途见 AISLG-222）。
 * v90（道具，AISLG-222，只加不改）：新增道具背包 user_items（每账号每种道具一行数量，换季随 RESET 表清空）、
 *   道具配置 ITEM_DEFS（迁城令 50 礼金 / 高级迁城令 100 礼金，堆叠上限 99；代码常量，不进数据库）。新增 GET_ITEMS（op 148，
 *   背包 items、目录 catalog、礼金 gift）与 BUY_ITEM（op 149，礼金买道具，必须带 expectedPrice；单价不一致返回 ITEM_PRICE_CHANGED）；
 *   GET_STATE 新增 items；PUSH_ACCOUNT_STATE（op 2020）新增 reason = items_changed（带 items 与 gift）。新增错误码
 *   INSUFFICIENT_ITEM / ITEM_STACK_FULL / ITEM_PRICE_CHANGED 与事件 item_granted / item_used / item_bought。
 *   公共函数 grantItem / consumeItem 在 common/src/items-db.ts（仅事务内调用）；消耗由各玩法 op 自己调用（迁城令由 AISLG-220 的 MOVE_CITY 消耗）。
 * v91（城池迁移，AISLG-220，只加不改）：新增 MOVE_CITY（op 150）：把账号名下的一座城（主城或分城，名城除外）迁到空野地。
 *   mode = random（消耗 1 张迁城令 city_order，系统按注册落位同一算法选址）或 pointing（消耗 1 张高级迁城令 city_order_adv，
 *   指定 x / y，目标须为无主空野地，离他人城池格 ≥ 3）；执行须 confirm = true，preview = true 只预览（条件不满足同样返回错误码）。
 *   拦截顺序：名城 MOVE_CITY_FAMOUS → 本城军队在外 MOVE_CITY_ARMY_OUTSIDE → 盟友驻军 MOVE_CITY_HAS_ALLY_FORCE → 战乱 MOVE_CITY_IN_BATTLE
 *   → 目标格 MOVE_CITY_TILE_INVALID / MOVE_CITY_TOO_CLOSE / MOVE_CITY_NO_SPACE → 令不足 INSUFFICIENT_ITEM → 并发抢格 MOVE_CITY_TILE_TAKEN。
 *   旧格：主城 → 空野地（地形保留、等级重抽）；分城 → 回归 NPC 城（等级 = origin_level，并写放弃冷却 city_discards）。
 *   pointing 迁后 12 小时（随时间缩放）内这座城的掠夺 / 占领 / 侦察 / 派协防返回 MOVE_CITY_ATTACK_LOCK（附 retryAfterSeconds），
 *   运输、调兵、增援自己名下野地不受限；random 迁城无此限制。城池行新增 move_lock_until。
 *   GET_STATE 新增 moveCity（逐城 reasons / moveLockUntil，与 random / pointing 两种令的持有数）。
 *   事件 city_moved；PUSH_CITY_STATE reason = city_moved（带 from / to）与 PUSH_TILE_STATE reason = city_moved（新旧两格）。
 *   新增 9 个错误码 MOVE_CITY_*（FAMOUS / ARMY_OUTSIDE / HAS_ALLY_FORCE / IN_BATTLE / TILE_INVALID / TILE_TAKEN / TOO_CLOSE / NO_SPACE / ATTACK_LOCK）。
 * v92（AISLG-224，战争迷雾）：未探索的地块对玩家与 Agent 不可见（开关 fog_enabled 默认关闭）。新增推送 PUSH_EXPLORATION_REPORT（op 2029）与事件 exploration_report；新错误码 TILE_UNEXPLORED / CHAT_COORD_UNEXPLORED / MOVE_CITY_TILE_UNEXPLORED（随各协议落地）。
 * v93（AISLG-227，战争迷雾的遗迹与探索）：只加不改。地图新增遗迹（200 处，普通 / 稀有 / 传说，8 个种类）与 8 位一线在野名将的名将处所：
 *   TileView 新增 relic（{ tier, kind }，已探索 / 视野内且未领取才有）与 heroSite（{ name, hero, claimed }，已探索 / 视野内才有），
 *   迷雾关闭时两者恒为 null；FamousTileView 新增 firstExplorer（迷雾开启时给首探者用户名，尚无人首探为 null，关闭时缺省）。
 *   行军到达遗迹格（掠夺 / 占领 / 增援 / 侦察，盲打被拒的 fog_denied 除外）即领取，奖励发到主城，每账号每北京日最多 2 处。
 *   名城首探（8 座）与名将处所首探（8 处）各全服唯一，首探奖励与全服播报见 docs。
 *   小地图 MapOverviewSide 新增 relic / hero_site / hero_site_claimed。
 *   探索榜 GET_LEADERBOARD kind = exploration（数值为已探索区块数，前端按 ÷100 显示百分比）；HALL_KINDS 同步新增 exploration。
 *   新增事件 relic_claimed / famous_first_explored / hero_site_first_explored；新增全服播报 famous_first_explored / hero_site_first_explored / legendary_relic_claimed（必达，不带坐标）。
 *   探索简报 exploration_report 新增 relics（按种类计数）与 cells 中的 relic 坐标。
 *   随机落城、随机迁城跳过未领取的遗迹格；高级迁城令指定遗迹格返回 MOVE_CITY_TILE_INVALID。
 *   开关 fog_enabled 关闭时以上全部不显示、不领取、不记首探；探索榜返回空。
 * v94（名将忠诚度与被俘，AISLG-228，只加不改）：只有 29 位在野名将有忠诚度（招揽 / 上线迁移时为 100，每 24 小时 −10 从招揽时刻起算，赏赐 +10，欠饷每小时 −1，忠诚度 0 下野，30 及以下提醒一次）。玩家打玩家战败时：攻方随队名将 / 守城失守的城守名将可能被俘（概率 5% + (100 − 忠诚度) × 0.25%，每账号 7 天最多 1 名），囚禁 24 小时，期间不能出征 / 侦察 / 任城守 / 历练 / 赏赐 / 解雇 / 加点 / 洗点 / 施计（新错误码 HERO_CAPTURED）。主人用新增 RANSOM_HERO（op 151）赎回：赎金 2000 × 等级从主城扣，胜方主城收 50%；超时未赎回则下野，胜方得结交资格。GET_HEROES 的 heroes[] 新增 loyalty 与 captive；新错误码 HERO_NOT_CAPTURED；新事件 hero_left / hero_captured / hero_ransomed / hero_loyalty_low；全服播报新增 hero_left / hero_captured；PUSH_HERO_STATE reason 新增 loyalty_changed / captured / ransomed / left。新表 hero_capture_limits（换季清空）；account_heroes 新增 loyalty / loyalty_at / loyalty_warned / loyalty_arrears_at / captured_by / captured_until。
 * v95（AISLG-226，只加不改）：TileOwnerView 新增 canAssist（tiles[].owner、GET_TILE 等占领者视图）：本账号现在能否向该占领者协防。
 *   同联盟或友盟（relation 行为 friendly）为 true；自己、解除友好后 24 小时冷却期（relation 仍显示 friendly，只为不能互打）、中立、敌对均为 false，
 *   与 MARCH task=assist 的校验（ASSIST_NOT_ALLY）口径一致。relation 与其它字段语义不变。
 * v96（视野内的他人部队上图，AISLG-230，只加不改）：新增 GET_VISIBLE_MARCHES（op 152），请求 data.x / y / w / h
 *   含义与限制同 GET_WORLD_MAP（窗口最大 20×20，缺省以主城为中心）。返回 { serverTime, marches[] }，每项
 *   { id, x, y, vx, vy, returning, scale, owner: { username, allianceName, relation } }：
 *   id 为行军 id（与来袭预警的 marchId 匹配），位置保留 1 位小数，vx / vy 为每秒格数（只供图标平滑移动）。
 *   上图的部队须是其他账号、status = marching、当前位置（四舍五入到整格）在查看者自己的实时视野内，
 *   且 fog_enabled 开启（关闭时返回空数组，不报错、不碰迷雾表）。盟友视野不共享；自己的部队、侦察
 *   （purpose=scout 或编队只有斥候，去程返程都算）、已过 ambush_at 的埋伏、已到达的部队、剧本战场小队不上图。
 *   规模档位 scale = small（1–499）/ medium（500–4 999）/ large（5 000+）；relation = ally / friendly /
 *   hostile / neutral，与地块 owner.relation 同口径（解除友好冷却期内算 friendly）；allianceName 无联盟为 null。
 *   最多返回离窗口中心最近的 50 支。**不下发**出发城、目标格、出发 / 到达时间、精确兵力、兵种、将领与任务类型。
 *   玩家与 Agent 同一接口、同一套裁剪；服务端在本进程内存里缓存全服在途部队的位置快照（3 秒过期）。
 * v97（野地设施·望楼，AISLG-232，只加不改）：新增 FACILITY_BUILD（op 153，请求 { x, y }）——在自己**已占领的野地**上
 *   建望楼，没盖过就新建 1 级、盖过就升一级（最高 3 级）。视野半径 1 / 2 / 3 级 = 6 / 8 / 10 格（切比雪夫，**取代**
 *   野地原来的 3 格、不叠加），花费 金 / 木 / 石 300·200·100 / 600·400·200 / 900·600·300，基准耗时 120 / 240 / 360 秒
 *   （÷ time_scale，不低于 1 秒，不吃「建筑」科技折扣）；望楼不占城池建造队列，自带计时（Worker 到期完成）。
 *   每块地最多一座、每座城名下最多 2 座；资源从占着这块地的那座城扣。
 *   city.territory[] 每项新增 facility（{ kind: 'watchtower', level, visionRadius, building: { toLevel, finishAt } | null } | null），
 *   TileView 新增 facility（{ kind, level } | null，别人看到的版本、不含进度），TileDetailView 新增 facilityBuilding
 *   （只有主人能看到进度）；新事件 facility_completed / facility_lost，PUSH_TILE_STATE 新增 reason facility_completed
 *   （望楼随野地毁掉时不单独推，那一格另有 wilderness_lost）。
 *   野地易主、所属分城易主或被放弃、召回驻军放弃占领、账号重置时望楼一并毁掉（不转给新主人、不退资源）。
 *   新错误码 FACILITY_TILE_INVALID / FACILITY_MAX_LEVEL / FACILITY_BUILDING / FACILITY_LIMIT（资源不足沿用 INSUFFICIENT_RESOURCES）。
 *   新表 wilderness_facilities（换季清空）；fog_seen 新增 facility_level（上次看到的望楼等级，向后兼容）。
 *   迷雾开关 fog_enabled 关闭时望楼仍可建，但不产生视野效果。
 *   同批的丘陵视野（AISLG-233）只改取值、不加字段、不升版本：占领的丘陵野地视野 +2（没望楼 3 → 5，
 *   1 / 2 / 3 级望楼 6 / 8 / 10 → 8 / 10 / 12），上限 12；主城 / 分城 / 行军中的部队即使脚下是丘陵也不加成。
 * v98（长期不活跃账号的野地收回，AISLG-238，只加不改）：本人和 Agent 都 7 天没上线（阈值现实时间，
 *   不随 time_scale 变化，与盟主自动转让同一个 7 天）的账号，Worker 每小时扫一轮，把名下（所有城合计）
 *   野地一次全部收回：地块变无主（当前储量不重置、不设换主保护，其他玩家可立即占领），驻军直接回到
 *   这块地所属的城（不走行军、不损失），地上的望楼毁掉（不退资源）。主城 / 分城与城内资源兵力不受影响；
 *   已收回的地不退还，玩家回来后新占的地需再连续 7 天不活跃才会被收回；收完后重复扫描不再产生事件。
 *   wilderness_lost 的 detail.cause 新增 inactive（与 facility_lost 的 cause 同名取值）；离线日报
 *   offline 新增 wildernessInactiveLost（离线期间因长期未上线被收回的野地数，与 wildernessLost 分开计）。
 *   无新增 op / 推送号 / 错误码，现有客户端无需改动。
 * v99（五方势力骨架，AISLG-239，只加不改）：地图四角与中央放五方势力——凉州军（韩遂，(80,80)）、乌桓（蹋顿，(920,80)）、
 *   南蛮（孟获，(80,920)）、山越（费栈，(920,920)）、黑山军（张燕，(500,500)）。老巢是独立的新地块（kind 仍是 wilderness、
 *   不可出征、不占名城），周围 5 格内不放玩家（注册落位 claimCityTile 与迁城都避开）。势力范围是以老巢为中心的方块，
 *   半径按本季实际天数变大（第 1~7 天 100、8~14 天 150、15~21 天 200、22 天起 250，不随 time_scale 变化），
 *   重叠格归离老巢更近的一家（距离相同按上述顺序）。开季时老巢周围 25 格内的 NPC 城全部归该势力，
 *   之后每家每 6 小时（随缩放）在当前范围内随机吞一座无主 NPC 城；名城 / 玩家城 / 已被吞的城不吞。
 *   势力城仍是 NPC 城，守军与可掠夺库存是同等级普通 NPC 城的 1.5 倍（写在 npc 快照上，掠夺 / 占领 / 侦察三条路径同时生效），
 *   玩家占下后不再属于势力。新增 GET_FACTIONS（op 154，只读、玩家与 Agent 通用）：五家的名称 / 首领 / 老巢坐标 /
 *   当前半径 / 持城数；TileView 新增 faction（{ key, name, nameEn, isLair }，迷雾里已探索但不在视野内为 null）。
 *   新错误码 FACTION_LAIR_TARGET（MARCH / SCOUT 打老巢被拒）；新全服播报 faction_expanded（半径扩大，每周最多一次）。
 *   总开关 faction_enabled 存 settings、默认关闭：关闭时行为与上线前完全一致（不放老巢、不吞城、地块无归属、
 *   落位与迁城不避开老巢、GET_FACTIONS 返回 enabled=false）；打算跟换季一起上线——世界重新生成时才放老巢。
 *   新表 factions（换季清空）+ world_tiles.faction_lair 列；本张单只做势力本身：不出兵打玩家、不围攻（AISLG-240）、
 *   老巢不可攻打（AISLG-241）。
 * v100（势力出兵：袭击打旗号 + 围攻吞分城，AISLG-240，只加不改；开关 faction_enabled 关闭时行为与上线前一致）：
 *   一、势力范围内的 NPC 袭击打上旗号——发起频率（全服仍每 120 分钟一次）与目标选择都不变，只是落在某家
 *   势力范围内的这次袭击记下势力与出发老巢：npc_attacks 新增 faction / from_x / from_y（可空），
 *   npc_attack_warning 事件与 PUSH_NPC_ATTACK_WARNING 推送新增 faction（{ key, name, nameEn }）与 lair，
 *   npc_raid 事件与战报里的袭击方改成「南蛮袭击部队」，如「南蛮来袭」；范围外的袭击与上线前完全一样。
 *   黄巾之乱不受影响。
 *   二、围攻玩家分城：本季满 7 天后（第 8 天起），每家势力在自己范围内选离老巢最近的玩家分城围攻——
 *   每家同一时间最多围 1 座、同一座城 6 小时最多打一次、打输（守方守住）后 24 小时内不再打这座城；
 *   每家每周最多吞 2 座玩家分城（一周按本季第 8、15、22 天起算），一季五家合计最多 30 座。
 *   主城、名城分城（含洛阳）、目标在新手保护 / 主动免战 / 被动免战中的城都不入池，目标失效（免战、
 *   已易主、迁走、变主城）时本次围攻作废、不战斗。以上时长都是基准时长，随 time_scale 缩放；
 *   满 7 天与每周界按本季真实天数算，不随缩放。
 *   围城军战力 = 该分城官府等级 × 倍率（第 8~14 天 100、15~21 天 150、22 天起 200），编成按 3 级 NPC 城
 *   守军的比例缩放（义兵 100 : 刀盾 30 : 弓箭 40 : 轻骑 12，不带冲车）；战斗走守城战（城墙 / 箭塔 /
 *   城防器械 / 城守 / 协防全部生效）。每次围攻提前 60 分钟预警（吃烽火台提前量加成，敌情详细度同样按
 *   烽火台等级分档，与来袭预警同一套），被围城的主人与驻扎在该城的协防方都收到。势力打赢（全灭守军）
 *   扣 35 城防、这座城进入 4 小时被动免战、不掠夺资源；城防归零时城被吞。
 *   三、城被吞后（与玩家换主基本一致）：建筑与等级留在城里、剩余资源变成这座城的可掠夺库存、排队中的
 *   建造 / 征兵 / 研究作废不退资源、城守卸任（武将仍归原主人）、名下野地变无主（望楼按现有规则毁掉、
 *   驻军回原主人主城）、驻军回原主人主城、在外部队改从原主人主城返程、指向这座城的运输 / 调兵到达时
 *   按现有失效路径返回、协防部队返回各自的城、针对这座城的 NPC 袭击与别家的围攻作废。地块变成归属该势力
 *   的 NPC 城（npc 快照带 faction，守军 = 围城军编成与战力，不再乘势力城的 1.5 倍），任何玩家都能按占领
 *   NPC 城的流程打下它（官府门槛、分城名额照旧）并接收建筑与库存；原主人腾出分城名额、收到失城事件与
 *   全服播报，**不写放弃冷却**（打回来不受放弃分城冷却限制）。
 *   四、协议：新增推送 PUSH_FACTION_SIEGE（op 2030，reason = warning / repelled / hit / swallowed），
 *   PUSH_NPC_ATTACK_WARNING 新增可选 faction 与 lair；新事件 faction_siege_warning / faction_siege /
 *   faction_city_lost；新全服播报 faction_city_swallowed（必达）。新表 faction_sieges（换季清空）+
 *   npc_attacks 三列。打老巢、奖励、势力灭亡不在本版本（AISLG-241）。
 * v101（攻破老巢：20 营、歼灭奖励、灭亡与重生，AISLG-241，只加不改；开关 faction_enabled 关闭时行为与上线前一致）：
 *   一、怎么打：老巢分成 20 营，每次进攻只打当前一营、走守城战（城墙减伤 50%）。当前营的守军打掉多少算多少，
 *   打输也保留残血；这一营清空才进入下一营，已打掉的营不会回来。连续 24 小时（随 time_scale 缩放）没人进攻
 *   恢复 1 营（最多 20 营，当前营残血同时回满）。每营战力 = 全服战力前 10 名合计 ÷ 15，每天刷新一次、只升不降、
 *   最低 10,000（全服战力算城内 + 野地驻军 + 行军中 + 协防），没打掉的营按新值、当前营保留残血比例；编成按
 *   义兵 100 : 刀盾 30 : 弓箭 40 : 轻骑 12 缩放。任何玩家都能打（不要求入盟，不算攻击玩家、不破新手保护）。
 *   二、奖励：每场战斗按歼灭的守军战力发金币 2 / 木粮石铁各 10（打输也发、不占负重，直接入账到出征城）；
 *   声望按歼灭战力的 1%（不走世界地图 1:1）；最后一击的玩家获得该势力首领名将（韩遂 / 蹋顿 / 孟获 / 费栈 / 张燕，
 *   全服唯一，名将总数 40 → 45）；灭亡时按贡献名次（累计歼灭守军战力）再发一次，数额是黄巾之乱同名次的 3 倍
 *   （第 1 名 18,000 金 + 各 90,000；2~3 名 12,000 + 各 60,000；4~10 名 7,500 + 各 36,000；其余参与者 2,400 + 各 9,000）。
 *   三、灭亡以后：本季灭亡并全服播报（带最后一击玩家名）；不再吞城、在途围攻作废；势力持有的城全部变回普通
 *   NPC 城（普通的势力城守军与库存从 1.5 倍除回 1 倍，被吞的玩家分城保留建筑与库存）；原范围内的 NPC 袭击
 *   恢复成无旗号（全服袭击频率不变）；老巢地块变成废墟（本季不能占领、不能再出征）；其他势力范围不扩大
 *   （原归灭亡势力的格不会改归别家）。换季后五家重生、贡献清零。
 *   四、协议：GET_FACTIONS 的 factions[] 新增 destroyed / campsTotal / campsRemaining / campRemainingPercent /
 *   campPower，TileView.faction 新增可选 destroyed（老巢废墟）；新增推送 PUSH_FACTION_LAIR（op 2031，
 *   reason = attacked / recovered / destroyed，全服广播）；新事件 faction_lair_battle / faction_lair_reward /
 *   faction_lair_destroyed；新全服播报 faction_lair_destroyed（必达）；战报 kind 新增 faction_lair。
 *   新表 faction_lairs / faction_contrib（均换季清空）。faction_enabled 关闭时以上全部不出现。
 * v102（势力当季启用，AISLG-243，只加不改；开关 faction_enabled 关闭时行为与上线前一致）：
 *   一、启用时间：新增 settings 的 faction_started_at（开关第一次打开、或换季 / 世界重建生成老巢时记下当时时刻）。
 *   势力的「第几天」改为从 max(本季开始时间, 启用时间) 算起：换季启用时两者相同、行为完全不变；赛季中途打开开关时
 *   从开启当天算第 1 天（半径 100 格、满 7 天即第 8 天才开始围攻、之后每周 +50 格），玩家有一周准备。
 *   受影响的只有计算口径：势力范围半径、半径扩大播报、围攻起算日与每周吞城上限的周界、GET_FACTIONS 的 day / radius。
 *   二、当季启用：开关打开后不等换季，Worker 一旦发现开关已开而 faction_started_at 还没记录，就在一个事务内放一次老巢
 *   （写启用时间、打老巢标记、插 factions 行、吞周围 25 格内的 NPC 城）。老巢格上或周围 5 格（切比雪夫）内有玩家城的那家
 *   本季不放：不吞城、不围攻、不出现在 GET_FACTIONS 与地图图层、原范围内的 NPC 袭击也不带它的旗号；不为让位迁玩家的城，
 *   下季换季再生成。只执行一次（以 faction_started_at 是否已有记录为准）：关掉再打开不重复放老巢，也不补放当初跳过的那家。
 *   启用后发一条公告：说明天数从开启当天算第 1 天，以及是哪几家本季没放（原因：该处已有玩家城）。
 *   三、换季路径不变：换季后五家照旧全部生成，faction_started_at 重置为新赛季开始时间，天数从新赛季开始算
 *   （开关在换季时关着的则删掉记录）。协议结构无变化，只有 GET_FACTIONS 的 day 语义改为「势力的第几天」。
 * v103（兵力占比折算战损，AISLG-244）：玩家打野地原住守军与 NPC 城池（含名城城守阶段）时，
 *   若我方出战参考战力 ÷ 守军参考战力 r > 3，攻方各兵种损失改为 round(原损失 × 3 / r)（不再多于原值），
 *   幸存部队同步增加；胜负、守方伤亡、回合数、逐回合战报不变。r ≤ 3 与其余战斗（PvP、竞技场、将星塔、
 *   剧本战场、NPC 袭击、势力老巢 / 围攻、黄巾营地等）一律不变。协议结构无变化，只有「野地进攻口径」表的
 *   期望净收益随口径重算，且表格说明新增该规则。
 *
 * v104（在野名将改为每个账号各自可得，AISLG-245，只加不改）：
 *   一、唯一性：29 名在野名将（wild）从「全服唯一」改为「同一账号不能有两个」——famous_heroes 主键从 (name)
 *   放宽到 (name, owner_account_id)，同名多行；存量行原样保留、可直接用。名城 8 / 黄巾 3 / 势力首领 5 共 16 名
 *   仍全服唯一（source <> 'wild' 的部分唯一索引 + 授予前先查）。获取流程与数值都不变（打赢守军 → 结交 →
 *   好感 100 → 招揽；每日 5 次、同时结交 ≤ 2、名将上限 3 照旧）。
 *   二、字段语义（结构只加一个字段）：
 *   - GET_HEROES 的 famousClaims[]：新增 ownerCount（全服拥有该名将的账号数）；ownerUsername 对 29 名在野名将
 *     恒为 null（不再显示单一持有人，界面显示「全服已有 N 人拥有」），名城 / 黄巾 / 首领仍给持有人；
 *     grantedAt 改为最早一次获得时刻；wildAt 改为「已有 ≥ 1 人拥有」时给出。
 *   - friendships[].lost 与 unlocks：只看本账号——本账号已拥有该名将才作废 / 从资格列表消失，别的账号招走
 *     不再影响（原来「被他人招揽 → 进度作废」的口径取消）。
 *   - MARCH / GET_WORLD_MAP / GET_TILE：TASK_INVALID_FOR_TARGET 之外新增错误码 WILD_HERO_UNOCCUPIABLE——
 *     在野名将所在野地不能被占领（打下来只拿结交资格，地块保持无主；存量已被占的地块不处理）。
 *   - tiles[].wildFamous / tile.wildFamousIntel / 战争迷雾的 heroSite.claimed 改为按请求账号判：本账号已拥有
 *     该名将就不再显示标记 / 情报（原来是「被任何人招走即撤下」）。
 *   三、下野（v94 被俘超时 / 忠诚度归零）改为只清本账号：删除本账号的武将与本账号的 famous_heroes 归属行、
 *   只清本账号对该名将的结交进度；别的账号的同名名将与进度不变（原来清该名将全服所有账号的进度）。
 *   四、RECRUIT_FAMOUS_HERO / BEFRIEND_HERO 的 FAMOUS_CLAIMED 语义收窄为「本账号已拥有该名将」。
 *
 * v105（所有战斗按兵力占比对称折算战损，AISLG-246；只改结算口径，协议结构不变）：
 *   一、规则：v103 只给「玩家打野地原住守军 / NPC 城池」的攻方折算战损，其余战斗（打玩家、守城、
 *   拦截、NPC 袭击、黄巾营地、势力老巢 / 围攻、剧本战场、竞技场、将星塔、协防参战）仍是「带 2 倍兵
 *   与 10 倍兵死的一样多」。本版把同一条规则覆盖到所有用战斗引擎结算的战斗，并且攻守对称——
 *   对每一方，r = 本方参考战力 ÷ 对方参考战力；r ≤ 3 时本方战损不变；r > 3 时本方各兵种损失改为
 *   round(原损失 × 3 / r)（四舍五入、不多于原值），幸存部队同步增加；对方参考战力为 0 时不折算。
 *   被碾压的一方 r < 1/3 战损不变，所以实际只会减少强者一方的损失。
 *   二、不变的：胜负、回合数、逐回合战报（roundLog）、输出伤害、战利品、掠夺 / 占领等战后结算；
 *   战报、伤兵 / 俘虏拆分、武将经验、幸存部队都用折算后的结果（战报里的损失数 = 实际扣的兵）。
 *   三、实现：统一在 resolveBattle 出口折算（默认开启），各战斗出口不再各自包装，避免同一结果被
 *   折算两次；校准脚本要引擎原始战损时显式传 crush: false。「野地进攻口径」表按对称口径重算。
 *
 * v106（老巢 20 营由弱到强，AISLG-247；只改数值口径与 GET_FACTIONS 一个字段的语义，不加字段）：
 *   一、规则：五方势力老巢的 20 营不再是同一个强度，改为由弱到强等比递增——第 1 营最弱、第 20 营最强。
 *   强度由两个锚点定：G1 = max(10,000, R10 × 0.35)、G20 = max(G1, R3 × 0.35)、
 *   Gk = G1 × (G20 ÷ G1)^((k − 1) ÷ 19)（向下取整）；R10 / R3 = 全服战力第 10 / 第 3 名账号的单人战力
 *   （城内 + 野地驻军 + 协防 + 行军中，口径与 v101 相同；不足 10 / 3 人取最后一名，全服无兵时两个锚点
 *   都是 10,000）。每天刷新一次（沿用 v101 的刷新时刻），两个锚点各自取历史最大（只升不降），
 *   当前营的残血按新旧满编战力比例缩放（按当前营序号取新旧 Gk）。战斗结算、侦察、面板剩余百分比、
 *   恢复补满都按当前营序号的 Gk，不再有单一的「每营战力」。
 *   二、不变的：营数 20、城墙减伤 50%、24 小时无人进攻恢复 1 营、编成比例、歼灭奖励、声望 1%、
 *   灭亡榜单与首领名将。
 *   三、协议：GET_FACTIONS 的 factions[].campPower 语义从「每营同一个战力」改为「当前营的战力」
 *   （按营序号递增）——结构与字段都没变，客户端与 Agent 推当前营序号（campsTotal − campsRemaining + 1）即可。
 *   表结构：faction_lairs 新增两个锚点列（旧行用旧 camp_power 回填，旧库行为不变）。
 *
 * v107（势力压制档，AISLG-249；只加不改，只影响压制生效的取值点与 GET_FACTIONS 一个字段）：
 *   一、规则：老巢被打掉的营越多，这家势力越虚——每打掉 5 营升一档「压制」，最多 3 档：
 *   suppressionLevel = clamp(floor((campsTotal − campsRemaining) ÷ 5), 0, 3)。压制档完全由剩余营数算出，
 *   不存库、不加表字段：营恢复（24 小时没人进攻恢复 1 营）后自动降档；势力灭亡后不再有压制
 *   （灭亡的势力本来就不再围攻 / 吞城）。
 *   二、三项效果（0 / 1 / 2 / 3 档）：
 *   - 围城军战力 = 原公式（分城官府等级 × 周倍率）× 100 / 75 / 50 / 25%，向下取整、不低于 1；
 *     在围攻发起那一刻定，已出发的围城军不变（预警 / 战报里的 power 就是这个压制后的实际值）；
 *   - 吞 NPC 城间隔 = 6 / 9 / 12 / 15 小时基准（仍随 time_scale 缩放、不低于 1 秒），每家按自己的档位取值，
 *     已经计时中的下一次按「上次吞城时刻 + 新间隔」往后算，不立刻补吞；
 *   - 每周最多吞下的玩家分城数 = 2 / 2 / 2 / 1 座（只有 3 档降为 1；本周已经吞满的不回溯）。
 *   不变的：袭击频率与强度、势力范围半径、围攻节奏（同一座城 6 小时一次、打输 24 小时冷却）、
 *   老巢规则（20 营由弱到强、城墙减伤 50%、24 小时恢复 1 营、歼灭奖励、灭亡与换季重生）。
 *   三、协议：GET_FACTIONS 的 factions[] 新增 suppression = { level, siegePercent, swallowIntervalHours（未缩放的基准小时数）,
 *   weeklyBranchCap }；新全服播报 faction_suppressed（必达，压制档变化时播一次，升档与降档都播，
 *   detail = { faction, factionName, level, previousLevel, direction, campsTotal, campsRemaining }）。
 *   无新增 op / 推送号 / 错误码 / 表字段。
 *
 * v108（元宝与第一版充值，AISLG-251，只加不改；礼金的规则一个字不改）：
 *   一、元宝：账号新增付费货币 accounts.ingot（integer，默认 0，不回填）。只能充值获得，**永久保留**——
 *   换季不清零（season-reset.ts 那一行 UPDATE 不碰 ingot）、玩家自己重置账号也不动，不能转让 / 赠送 / 交易；
 *   用途与礼金相同（道具商店买便利道具），不买战力、不买资源。GET_STATE 新增 ingot。
 *   二、道具两种货币：ITEM_DEFS 新增字段 ingotPrice（数值与 shopPrice 1:1：迁城令 50 / 高级迁城令 100）。
 *   GET_ITEMS 的 catalog 每项新增 ingotPrice、响应新增 ingot 与 paidCounts（每种道具里元宝买的张数）；
 *   BUY_ITEM 新增请求参数 currency（'gift' / 'ingot'，缺省 'gift'，旧客户端行为不变），expectedPrice 按所选
 *   货币的单价核对，不一致仍返回 ITEM_PRICE_CHANGED（附 price 与 currency）；**不自动混用两种货币**，选哪种
 *   就只扣哪种，不够返回对应的 INSUFFICIENT_GIFT / INSUFFICIENT_INGOT。返回新增 currency / paidCount / ingot。
 *   三、元宝买的道具换季保留（用户拍板方案 1）：user_items 新增 paid_count（count 里有多少张是元宝买的，
 *   CHECK 0 ≤ paid_count ≤ count），count 仍是总数、堆叠上限 99 仍按 count 算；元宝购买时 count 与 paid_count
 *   同时加，礼金购买与其他来源发放只加 count；consumeItem **优先消耗免费的那部分**，用完才动元宝买的；
 *   换季时 user_items 从 RESET_TABLES 移到 KEEP_TABLES，重置事务里改成 UPDATE user_items SET count = paid_count
 *   再删 count = 0 的行（礼金买的 / 发放的照旧作废）。事件 item_used 的 detail 新增 paidLeft。
 *   四、充值（只做国际站一个渠道 Creem）：新 op CREATE_TOPUP（op 155，请求 { productId }，目前只接受
 *   topup_199 = 1.99 美元 = 1000 元宝）——落 pending 订单、调渠道建结账会话、返回 { orderId, checkoutUrl }；
 *   **仅玩家连接**（Agent 返回 AGENT_FORBIDDEN，不进 agent-api 文档 / MCP 清单）。限额：每账号每个自然月（UTC）
 *   最多成功充值 10 次（TOPUP_MONTHLY_LIMIT）、同一账号同时最多 1 个未支付订单（新建会把旧的 pending 作废）、
 *   每账号滚动 1 小时最多创建 5 个订单（TOPUP_TOO_MANY_PENDING）；未支付订单 24 小时后由 Worker 置 expired。
 *   渠道不可用（没配 CREEM_API_KEY / CREEM_WEBHOOK_SECRET / CREEM_PRODUCT_TOPUP_1000，或调渠道失败）返回
 *   TOPUP_UNAVAILABLE。新表 topup_orders（订单）与 payment_webhook_events（provider + event_id 联合唯一，
 *   回调去重），两张表都跨季保留（不进 RESET_TABLES）。
 *   五、回调：HTTP POST /pay/creem/webhook（API 进程，响应 no-store、不被 CDN 缓存）。验签用原始请求体
 *   （头 creem-signature = HMAC-SHA256(raw body) 的十六进制串），签名不对一律 400；先按事件 id 去重，
 *   再按订单状态幂等。checkout.completed：用渠道商品 id 对照 topup_199 校验（不用金额），订单为 pending 或
 *   expired（迟到的成功回调也入账）时事务内订单置 paid、ingot += ingot_amount、写 TOPUP_PAID。
 *   refund.created / dispute.created：按比例回收（floor(refund_amount ÷ amount_paid × ingot_amount)，拒付按整单），
 *   ingot 最多减到 0，减不够的部分记 clawback_short，不收回已买的道具、不动礼金、不自动封号，写 TOPUP_REFUNDED。
 *   入账 / 回收后给在线玩家推 PUSH_ACCOUNT_STATE（reason = ingot_changed，不新增推送号）。
 *   六、新错误码 INSUFFICIENT_INGOT / TOPUP_PRODUCT_INVALID / TOPUP_MONTHLY_LIMIT / TOPUP_TOO_MANY_PENDING /
 *   TOPUP_UNAVAILABLE；新事件 INGOT_SPENT（ingot_spent）/ TOPUP_PAID（topup_paid）/ TOPUP_REFUNDED（topup_refunded）。
 *   七、支付渠道适配器在 common/src/payments/（PaymentProvider 接口 + Creem 实现 + 测试用 FakeProvider），
 *   以后加别家渠道只加适配器，不动订单与入账。
 * v109（兑换码，AISLG-253，只加不改）：
 *   一、新 op REDEEM_CODE（op 156，玩家与 Agent 通用）：请求 { code }（玩家输入的原文，大小写、空格、
 *   横线都不敏感：去空格与横线、转大写后必须是 16 位且字符都在 32 个字符的集合里——0-9 与 A-Z 去掉
 *   I / L / O / U；显示形式 XXXX-XXXX-XXXX-XXXX）。成功返回 { rewards: { ingot?, items? }, ingot, items }
 *   （本次奖励包、领取后的元宝余额、领取后的背包全量）。失败返回新错误码 CODE_INVALID（不存在 / 格式不对 /
 *   批次已停用）、CODE_EXPIRED（批次过期）、CODE_USED（一次性码已被用）、CODE_BATCH_CLAIMED（本账号已领过这一批，
 *   那个码不作废）、CODE_EXHAUSTED（通用码人数已满，附 limit / used）、CODE_RATE_LIMITED（每账号每小时最多
 *   失败 10 次，超过后 1 小时内全部拒绝，附 retryAfterSeconds）、ITEM_STACK_FULL（奖励含道具且发放后会超过
 *   堆叠上限：整次兑换回滚，码不作废、元宝也不发；响应附 itemId / stackMax / have / canGrant）。
 *   同一账号在同一批次里只能领一次；一次性码兑换后作废，通用码可继续被其他人兑换。
 *   （AISLG-256 只放行规则、不改协议：一次性码不再限制同一账号同一批次只能领一张，可兑同批多张；
 *   「同一账号同一批次只领一次」只对通用码继续生效，CODE_BATCH_CLAIMED 只在通用码出现。）
 *   奖励由批次决定：元宝 1..100000（与充值元宝同账户、永久保留，退款 / 拒付不回收它）与 / 或道具 1..99
 *   （按普通道具 grantItem 发放——只加 count 不加 paid_count，所以换季会清空）。
 *   二、新事件 INGOT_GRANTED（ingot_granted，detail = { reason, amount, balance }）与 CODE_REDEEMED
 *   （code_redeemed，detail = { batchId, codeTail, kind, rewards, ingot, items }；**码只记后 4 位**）。
 *   兑换成功后向该账号其他在线连接推 PUSH_ACCOUNT_STATE（reason = items_changed，不新增推送号）。
 *   三、新表 redeem_batches / redeem_codes / redeem_claims / redeem_attempts，四张表都跨季保留
 *   （不进 RESET_TABLES：同一账号同批次只能领一次、一次性码只能被用一次这两条约束靠它们）；
 *   redeem_attempts 保留 7 天，由 Worker 定期清理。运营侧用 backend/scripts/redeem-codes.ts
 *   （create / list / export / disable 四个子命令），没有网页后台。
 * v110（Linux.do 登录与绑定，AISLG-258，只加不改）：
 *   一、新 op OAUTH_AUTH_START（op 157，登录前可发；bind 需已登录的玩家连接）：请求 { provider: 'linuxdo' | 'github',
 *   purpose: 'login' | 'bind' }，返回 { authUrl }，网页整页跳转。GITHUB_AUTH_START（op 62）保留为兼容入口，行为不变。
 *   二、Linux.do 资格：信任等级不低于服务端 LINUXDO_MIN_TRUST_LEVEL（默认 1），且 active、未被禁言；不满足时
 *   回跳 error=not_eligible，不建号、不绑定。绑定键是不可变的数字 id；登录时刷新展示名。OAUTH_REDEEM 同时兑换
 *   GitHub 与 Linux.do 回调签发的一次性码（60 秒、一次性），不分 provider。
 *   三、GET_AGENT_INFO 新增 linuxdoBound / linuxdoLogin；/auth/config 按站点新增 linuxdoEnabled。
 *   四、新错误码 LINUXDO_UNAVAILABLE / LINUXDO_ALREADY_BOUND。无新表、无数据库迁移（oauth_identities.provider 为 text）。
 * v111（名城任期轮换，AISLG-259，只加不改）：
 *   一、名城不再永久：每账号同一时间最多占 1 座名城（NPC 名城与他人名城都算），任期 7 天（按时间缩放）。
 *   任期到期该城回到「无主 NPC 名城」（外围满编 + 城守守军，与主动放弃分城后一致），城里驻军、该城名下野地驻军、
 *   在外部队全部回原主人主城，建筑 / 库存 / 建造征兵研究队列随城作废不退（城内资源不回主城），
 *   协防友军遣返。被玩家打下来不算到期：新主人任期重新从 7 天算，原主人不受限制。
 *   二、到期前 24 小时 / 1 小时各提醒一次（事件 famous_expiring，stage 1/2，用 famous_warn_stage 去重），
 *   到期事件 famous_expired（给原主人）与全服播报 famous_expired（某名城重归无主）。
 *   三、到期失去该城的原主人 48 小时（按缩放）内不能再占回这一座：新错误码 FAMOUS_BANNED（附 bannedUntil /
 *   retryAfterSeconds），FAMOUS_LIMIT（已有 1 座名城）。两者都在 MARCH task=occupy 发起时初核、Worker 到达复核；
 *   NPC 名城到达被拒与分城名额同形态（幸存部队返程，事件 occupied=false + denial），
 *   玩家名城到达被拒只降城防不换主。掠夺 / 打外围不受限。
 *   四、CityView 新增 famousExpiresAt；TileView 新增 famousExpiresAt / bannedUntil（后者只对本次请求账号的封禁给出，
 *   否则 null）；GET_STATE 的 branch 新增 famousCount / famousLimit。
 *   五、PUSH_CITY_STATE 新增 reason famous_expiring（附 stage / expiresAt）/ famous_expired；
 *   新事件 famous_expiring / famous_expired；新播报种类 famous_expired。
 *   六、新表 famous_expiry_bans 与 cities.famous_expires_at / famous_warn_stage（只加列加表；存量名城启动时回填
 *   7 天任期，不会上线就掉，已有名城的账号保留到到期，但不能再占新的）。换季随 RESET_TABLES 清空。
 * v112（公告只留人工发布，活动消息进聊天「活动」页签，AISLG-260；只加不改）：
 *   一、公告不再由游戏自动发：Worker 不再往公告表写剧本战场报名 / 开战前 1 小时提醒、赤壁风向预告、
 *   五方势力本季启用、赛季即将结束这四处内容（publishAnnouncement 与运维脚本 backend/scripts/announcement.ts 不变，
 *   公告的 event 分类留给运营手写）。存量旧自动公告在迁移里幂等撤回（status='withdrawn'，记录保留，
 *   只动 category='event' 且 title_zh 以「剧本战场「」或「赤壁战场：」开头的；势力启用与赛季预告是 system 公告，不动）。
 *   二、这四处内容改走既有的全服播报通道（server_broadcasts + PUSH_SERVER_BROADCAST + GET_SERVER_BROADCASTS，
 *   不新建表 / 频道），新增 4 个播报类型（均必达，不受每分钟 3 条限频）：
 *   battlefield_start_soon = { eventId, script, startAt }（开战前 1 小时提醒；原先的强提醒弹窗取消）；
 *   battlefield_wind = { eventId, script, switchAt, nextWind: se|nw }（赤壁风向切换前 30 分钟预告）；
 *   faction_season_started = { placed, skipped: [{ key, name, nameEn }] }（五方势力本季启用、哪几家没放）；
 *   season_ending = { seasonId, seasonName, endAt, stage: T-3d|T-1d|T-1h|T-10m }（原先的强提醒弹窗取消，
 *   PUSH_SEASON reason=season_warning 与赛季遮罩照旧）。
 *   三、播报分类：新增 serverBroadcastCategory(type) = 'event' | 'war'（唯一出处在 common/src/protocol-server.ts，
 *   前端镜像同构）。event（活动 / 玩法节点）：battlefield_signup / battlefield_start_soon / battlefield_started /
 *   battlefield_stronghold / battlefield_wind / battlefield_finished、luoyang_window、yt_started / yt_grown / yt_boss /
 *   yt_boss_first_kill / yt_finished、faction_season_started / faction_expanded / faction_city_swallowed /
 *   faction_lair_destroyed / faction_suppressed、season_ending；其余（城被掠空、连胜、占领分城、名将获得、爵位晋升、
 *   竞技场第一、将星塔、公告类 announcement、迷雾类等）为 war。GET_SERVER_BROADCASTS 请求新增可选 category（后端过滤，
 *   响应结构不变，非法值 INVALID_PARAMS）；PUSH_SERVER_BROADCAST 不变（客户端按 type 自行分流）。
 *   四、已有类型的 detail 补充：battlefield_signup / battlefield_started 新发记录带 script（官渡 / 讨董 / 赤壁），
 *   旧记录没有 script，客户端按不显示剧本名降级。
 *   五、聊天窗口新增「活动」页签（顺序：世界 / 联盟 / 活动 / 系统播报 / 私聊，只读），前端拆两份播报列表：
 *   「系统播报」只显示 war，「活动」只显示 event；聊天按钮红点看「活动」未读数，已读位置存本机 localStorage（键带账号 id），
 *   不新增服务端字段 / 表。
 *   六、Agent 侧：原先能从公告读到这些提醒，现在改为读播报（GET_SERVER_BROADCASTS + PUSH_SERVER_BROADCAST），时间与风向
 *   仍可从 GET_BATTLEFIELD（event.signupStartAt / startAt / endAt / wind.direction / wind.nextAt / wind.noticeAt、
 *   nextSignupAt / nextScript）拿到，字段无变化。
 * v113（Linux.do 微应用接入，AISLG-261）：
 *   新增玩家专用 op MAPP_LOGIN（op 158，登录前可发，Agent 返回 AGENT_FORBIDDEN，不进 agent-api 文档），
 *   握手阶段通过平台令牌验签后换取会话令牌；新增错误码 MAPP_UNAVAILABLE / MAPP_TRUST_LEVEL_LOW / MAPP_TOKEN_INVALID。
 * v114（五方势力老巢声望上调，AISLG-263；只改数值，不增删字段）：
 *   打老巢每场战斗的声望由「歼灭战力的 1%」改为与世界地图其余战斗一致的 1:1（歼灭 1 点战力得 1 点声望），仍按每场各自结算、打输也有，
 *   不是只给最后一击（首领名将仍只给最后一击）；歼灭奖励（金币 2 / 四资源各 10）与灭亡榜单不变。
 * v115（GET_AGENT_INFO 新增 accountCreatedAt，AISLG-266；只加不改）：
 *   GET_AGENT_INFO 的 data 新增 accountCreatedAt（ISO 8601 字符串）——账号第一次创建的时间，直接取账号表已有的
 *   accounts.created_at（自建表起就有该列，不新增表 / 列 / 迁移）；玩家连接与 Agent 连接取到的值一致。
 *   纯只读字段：不参与任何游戏规则（不在服务端做判断），供前端「新手接入弹窗」判断新号用。
 * v116（五方势力记仇，AISLG-264；只加不改，开关 faction_enabled 关闭时行为与上线前一致）：
 *   一、仇恨值：每家势力对每个账号一个仇恨值（换季清零）= 基础仇恨 + 报复仇恨。
 *   基础仇恨 = 全服战力榜（城内 + 野地驻军 + 协防 + 行军中，与老巢锚点同一口径）前 20 名，每天刷新，
 *   第 k 名 = G1 × (21 − k) ÷ 20（向下取整；G1 = 这家老巢第 1 营当前战力），五家各自给、榜外为 0；
 *   报复仇恨 = 打这家老巢每场歼灭的守军战力（与灭亡榜单同口径 1:1，打输也加），半衰期 3 天（随 time_scale 缩放），
 *   读和写都按半衰期折算、折算后小于 1 视为 0。灭亡榜单的累计贡献不衰减；老巢灭亡的势力不再出兵、不再记仇。
 *   二、选谁围：先在这家的仇恨榜里挑（仇恨 > 0 且有一座合格分城的账号，**不要求在势力范围内**），
 *   按仇恨 → 战力榜名次 → 分城离老巢距离排序，围他离老巢最近的分城；候选为空才退回「范围内离老巢最近」。
 *   同一账号同一时间最多被 1 家围（已被别家围中的跳过）。其余围攻节奏与数值（第 8 天起、每家 1 座、
 *   每周 2 座 / 3 档 1 座、提前 60 分钟、同城 6 小时、打输 24 小时、城防 −35 / 4 小时免战 / 归零被吞）不变。
 *   三、围城军强度 = max（官府等级 × 倍率，目标账号当前战力 × k），再乘压制档比例；
 *   k 与倍率同一天数档：第 8~14 天 100 / 10%、15~21 天 150 / 14%、22 天起 200 / 18%。
 *   四、协议：GET_FACTIONS 的 factions[] 新增 hatredTier（none / noticed / target，只对请求者本人，不给数值）；
 *   PUSH_FACTION_SIEGE 的 reason=warning 新增可选 byHatred。新表 faction_hatred（换季清空）。
 * v117（校场等级不能超过官府等级，AISLG-269；只加不改）：
 *   每城同时在外部队上限改为 max(1, min(校场等级, 官府等级))；BUILD / UPGRADE 校场超过官府返回
 *   PARADE_ABOVE_GOVERNMENT；CityView.deploy 改为 { count, limit, paradeLevel, governmentCapped }。
 * v118（野地掠夺按账号每日递减 + 战斗所得超出储量上限作废，AISLG-270；只加不改）：
 *   一、野地掠夺递减：本账号每次**成功的野地掠夺**（打赢、目标不在掠夺冷却内）计 1 次，
 *   按游戏日清零（arenaDayIndex 口径：东八区自然日，时间缩放时按缩放后的日长切分）。
 *   当天第 1~200 次收益 100%、第 201~400 次 50%、第 401 次起 20%：在按负重装填（loadByCarry）
 *   之后对实际带走量的每种资源乘倍数、向下取整；野地储量按乘倍数后的量扣减。
 *   战斗、伤亡、伤兵 / 俘虏、声望、连胜、名将结交照旧，只打折资源。NPC 城掠夺、截击、
 *   玩家城掠夺、黄巾营地 / 老巢、势力老巢不计数、不打折。
 *   二、战斗所得作废：所有**战斗得来**的资源入账（野地 / NPC 城 / 玩家城掠夺、截击、黄巾营地 /
 *   老巢掉落、旧版 attack 结算）最多补到入账城的储量上限（storageCaps，含储存科技与时间缩放；
 *   金币上限 100 万 × 缩放），超出部分作废、不入账；已超上限的存量不扣减。非战斗来源（运输与
 *   撤回带回、交易所交割、活动排名奖励、势力老巢击破奖励、遗迹、兑换码、充值、礼金）保持原样。
 *   NPC 城库存按实际装上车的量扣减（作废的部分也算被抢走）。注意：战斗中缴获的伤兵 / 俘虏
 *   进部队池，不受储量上限影响。
 *   三、协议：GET_STATE 新增账号级 plunderDaily = { count, lootPercent, resetAt }（今日已成功
 *   野地掠夺次数 / 下一次的收益倍数 100|50|20 / 下次清零时刻）；事件 march_completed 的
 *   plunder_won / battle_won / intercepted / camp_won / boss_won 的 detail 新增 lootPercent 与
 *   wasted（五种资源的作废量），loot 改为**实际入账量**；战报 BattleReportView 新增可选
 *   lootPercent / wasted（同上口径，缺省 = 100 / 无作废）。新列 accounts.plunder_day /
 *   accounts.plunder_day_count（只加列、有默认值，存量账号视为今天还没掠夺，不写数据迁移）。
 *   递增收益的提示见 GET_STATE 的 agentNote 与 protocol-doc-ops 的两条规则说明。
 *
 * v119（赛季称号对外可见 + 综合战力前 10 名送元宝，AISLG-271；只加不改）：
 *   一、展示称号：新增 displayTitle（string | null）与 champion（boolean），由 season_honors 现算，不新增表 / 列。
 *   每个账号只挂 1 个称号，自动挑选、不提供手动设置：先比名次（冠军 > 亚军 > 季军 > 模型冠军），名次相同取赛季号大的，
 *   再相同按榜种固定顺序（力量、领土、掠夺、竞技场、将星塔、联盟、模型，其余榜种排在后面）。
 *   champion = 有任意一个 rank = 1 的称号（含模型冠军 / 探索榜冠军 / 洛阳之主），亚军 / 季军不算。
 *   下发位置：ChatPlayerView（聊天发送人 / 收件人 / 系统消息里的玩家）、LeaderboardEntryView（各排行榜条目）、
 *   HallEntryView（名人堂条目）、TileOwnerView（地图与 GET_TILE 的占领者，另带 mainCity：这座城是不是该账号的主城）、
 *   GET_SEASON（本账号，即「我的荣誉」处的展示口径）。没有称号时 displayTitle = null、champion = false。
 *   迷雾：已探索但不在实时视野内的地块恒为 null / false（看不到占领者就不给）。
 *   二、界面：名字后面跟一个小标签「〔第 N 季·力量榜冠军〕」（窄屏只显示「冠军」，悬停看全称）；有冠军称号的
 *   账号名字显示为金色（新颜色 token champion，亮 / 暗主题各自调对比度），其**主城**格子加金色描边（分城不描）。
 *   英文界面按同一套称号名对照翻译。
 *   三、排行榜弹窗每个榜种页签顶部加一行奖励说明与赛季倒计时（纯前端文案，取 GET_SEASON 的结束时间）；
 *   综合战力页签的奖励说明另追加「第 1–10 名：1000–100 元宝」，其他页签不加。
 *   四、season_ending 全服播报的 T-3d / T-1d 两档文案末尾加一句「各榜前 3 名将获得本季称号，综合战力前 10 名另得
 *   1000–100 元宝，前 50 名进名人堂」（纯前端文案，detail 结构不变）。
 *   五、综合战力前 10 名换季送元宝（2026-11-28 新增，全季唯一的数值奖励）：名次取换季归档时 season_archives
 *   里 kind = power 的名次（与发称号、进名人堂同一份快照），account_id 为空的行跳过、名次不顺延；
 *   第 k 名得 (11 − k) × 100 元宝（1000 / 900 / … / 100，每季合计最多 5,500）。发放走现有的 grantIngot
 *   （元宝与充值、兑换码同一个账户，不随换季清零），reason = season_power_reward，INGOT_GRANTED 事件的 detail
 *   另带 seasonId 与 rank（grantIngot 新增可选 extraDetail，充值 / 兑换码调用方不传、事件结构不变）。
 *   防重复：归档本身每季只跑一次，发放前再按 (account_id, seasonId, reason) 查事件，发过的账号跳过。
 *   发放放在换季事务的清表之后（events 在换季清空之列），所以奖励事件在新赛季仍可见。
 *   GET_SEASON 新增 myIngotRewards = [{ seasonId, rank, amount }]（本账号历次赛季拿到的战力榜元宝，
 *   按跨季保留的赛季存档名次算，只算元宝上线后的赛季；「我的荣誉」里显示「第 N 季 综合战力第 k 名 · X 元宝」）。
 *   六、不做：综合战力榜以外任何形式的数值奖励（元宝 / 资源 / 兵 / 道具 / 加成），手动选称号、隐藏称号、
 *   城池换造型、头像框。
 *
 * v120（唯一名将专属特技与统率调高，AISLG-272；只加不改）：
 *   一、专属特技：16 名全服唯一的唯一名将（名城 8 / 黄巾 3 / 势力首领 5）各有一个专属特技，分两部分——
 *   常驻部分（指定兵种的攻击 % / 减伤 %，用法与普通将特长一样：只对匹配兵种生效、世界战斗按统率摊薄、
 *   竞技场 / 将星塔按满额算、攻城组只在攻城战生效，数值约为同类普通特长的 1.6–2 倍）与条件部分
 *   （满足条件时全军再加攻击 % / 减伤 %，同样按统率摊薄，竞技场与将星塔不触发）。
 *   两部分都直接加在武将原有的攻击 / 减伤百分比上，不受 20% 封顶限制；特技跟着武将走，
 *   被俘 / 转手后新主人照样能用。
 *   条件只针对五方势力（与黄巾），判定三种：指定势力 / 任意势力 / 其他势力（首领自己那家已被打掉），
 *   黄巾三兄弟另外把黄巾营地与黄巾老巢算进条件。「战斗对象」= 势力老巢、势力城（npc 快照带 faction）、
 *   这家势力的围城军（守城抵御围城也算）；打玩家、打普通 NPC 城与名城、竞技场、将星塔都不触发。
 *   16 名与定值：吕布（洛阳）飞将 = 骑兵 15% / 6% + 任意势力 6% / 3%；马超（长安）西凉锦马超 = 骑兵 12% / 5%
 *   + 凉州军 10% / 5%；徐晃（许昌）长驱 = 攻城 12% / 4% + 凉州军 10% / 5%；张郃（邺城）巧变 = 全部作战兵 0% / 4%
 *   + 乌桓 10% / 5%；颜良（官渡）河北上将 = 步兵 5% / 3% + 黑山军 10% / 5%；张飞（成都）万人敌 = 步兵 6% / 2%
 *   + 南蛮 10% / 5%；黄忠（襄阳）百步穿杨 = 远程 5% / 0% + 南蛮 10% / 5%；甘宁（建业）百骑劫营 = 全部作战兵
 *   5% / 0% + 山越 10% / 5%；张角（黄巾老巢首杀）太平道 = 全部作战兵 0% / 4% + 黄巾或任意势力 8% / 4%；
 *   张宝（黄巾贡献榜第 1）地公将军 = 全部作战兵 5% / 0% + 黄巾或任意势力 8% / 4%；
 *   张梁（黄巾贡献榜第 2）人公将军 = 步兵 4% / 4% + 黄巾或任意势力 8% / 4%；
 *   韩遂（凉州军首领）九曲黄河 = 骑兵 12% / 5% + 其他四家势力 10% / 5%；
 *   蹋顿（乌桓首领）乌桓突骑 = 骑兵 15% / 0% + 其他四家 10% / 5%；
 *   孟获（南蛮首领）七擒不降 = 步兵 3% / 6% + 其他四家 10% / 5%；
 *   费栈（山越首领）山越弓手 = 远程 5% / 2% + 其他四家 10% / 5%；
 *   张燕（黑山军首领）飞燕 = 全部作战兵 3% / 2% + 其他四家 10% / 5%。
 *   29 名在野名将、普通将都没有专属特技（uniqueSkill = null）。
 *   二、统率调高：新授予的 16 名唯一名将统率随机 60–75（武力 / 智力仍 45–65）；存量唯一名将的统率在启动迁移里
 *   一次性抬到 max(当前, 60)，洗点基准 base_lead 一起抬（免得洗点掉回去），已分配的自由点数不动。
 *   29 名在野名将与普通将不改。迁移会改数据（提测时按流程说明）。
 *   三、协议：HeroView 新增 uniqueSkill（{ key, name, nameEn, troopGroup, troops, atkPercent, defPercent,
 *   siegeOnly, condition { kind: faction|any_faction|other_factions|yellow_turban_or_any_faction, target,
 *   atkPercent, defPercent } } | null，只有 16 名唯一名将有值）；FamousClaimView 新增 uniqueSkill（同上结构，
 *   在野名将为 null，界面显示特技名）；战报的武将快照 BattleHeroView 新增 uniqueSkillTriggered（boolean，
 *   本场条件部分有没有触发，旧战报缺省按 false）；竞技场 / 将星塔的武将快照 ArenaFighterView 新增可选
 *   uniqueSkill（常驻部分在竞技场 / 将星塔满额生效，条件部分不触发）。无新增 op / 推送号 / 错误码。
 *
 * v121（五方势力老巢整体调弱 + 歼灭奖励单价翻倍，AISLG-273；只改数值与一处在岗数据迁移，不增删字段）：
 *   一、强度：第 1 营锚点从「全服战力第 10 名 × 35%、下限 10,000」改为「第 20 名 × 30%、下限 3,000」，
 *   第 20 营锚点从「第 3 名 × 35%」改为「第 3 名 × 25%」，中间各营仍按
 *   Gk = G1 × (G20 ÷ G1)^((k − 1) ÷ 19) 向下取整。快照口径（第 20 名 15,550、第 3 名 451,194）：
 *   G1 4,665、G20 112,799，第 1 / 3 / 5 / 10 / 15 / 20 营 = 4,665 / 6,523 / 9,122 / 21,094 / 48,779 / 112,799。
 *   每天刷新、两个锚点各自只升不降、当前营残血按新旧满编比例缩放都不变；城墙减伤仍 50%
 *   （模拟显示城墙不是瓶颈，不动）。
 *   二、恢复：「连续 24 小时没人进攻恢复 1 营」不变（2026-11-28 确认保持 24 小时）。
 *   三、奖励：歼灭奖励单价翻倍——每歼灭 1 点守军战力金币 2 → 4、木粮石铁各 10 → 20（打输也发、
 *   不占负重、直接入账到出征城）。新参数下 20 营总战力约为原来的 0.51 倍，奖励总量基本不变。
 *   声望仍按歼灭战力 1:1（不翻倍，声望关系爵位）；灭亡名次奖励（FACTION_LAIR_DESTROY_TIERS）不变。
 *   四、上线迁移（一次性、幂等）：把本季现存老巢（destroyed_at IS NULL）的两个锚点按新公式重算并
 *   直接覆盖（这是「只升不降」的唯一例外，否则更低的新值永远不生效），当前营残血按新旧满编比例换算；
 *   已灭亡的老巢不动。标记存 settings（faction_lair_anchor_v121），重跑是空操作。
 *   五、协议结构不变：GET_FACTIONS 的 campPower / 剩余营数、PUSH_FACTION_LAIR 的形状都不变，只是数值变小；
 *   文档里的歼灭奖励数值已同步。上线后需发公告说明老巢整体下调、奖励单价翻倍。
 *
 * v122（NPC 城掠夺与野地共用每日递减计数，AISLG-275；只改结算与文案，不增删字段、不写数据迁移）：
 *   一、共用计数：每次**成功的掠夺**（打赢、目标不在 24 小时掠夺冷却内）都计 1 次，野地与 NPC 城
 *   （普通 NPC 城，含名城的内城 / 城守阶段）记在同一个 accounts.plunder_day_count 里，按游戏日清零
 *   （口径同 v118）。三档门槛与倍数不变：当天第 1~200 次 100%、第 201~400 次 50%、第 401 次起 20%；
 *   打输、冷却内（收益为零）不计数。NPC 城库存按打折后的装车量扣减（打折后剩下的库存留在城里，
 *   后面的人还能抢）。黄巾营地 / 首领、名城外城、五方势力老巢、PvP 掠夺、拦截缴获、占领 NPC 城
 *   （occupy 拿库存）都不计数、不打折，与 v118 一致。
 *   二、协议：GET_STATE 的 plunderDaily 字段不变（count / lootPercent / resetAt），含义改为
 *   「野地 + NPC 城合计」；NPC 城掠夺的战报（kind='npc_city'）与 march_completed 的 plunder_won
 *   事件现在也会带 lootPercent（低于 100 才写，与野地同一条补写路径）。
 *
 * v123（连接心跳与战报 / 事件保留期，AISLG-284 / AISLG-285；只改文档与服务端行为，不增删协议号 / 字段 / 错误码）：
 *   一、心跳：服务端每 30 秒向每条 WebSocket 连接发协议层 Ping，收到 Pong 或任意入站消息算存活，
 *   约 60 秒都没有的连接被断开（terminate）。常见 WS 库自动回 Pong；不会回的客户端至少每 30 秒发一条请求。
 *   二、保留期：战报（GET_BATTLE_REPORTS）与事件（GET_EVENTS）只保留最近 7 天，Worker 每小时清理更早的；
 *   聊天里已发出的战报卡片是发送时的快照，不受影响。
 *
 * v124（Agent 连接上限，AISLG-288；只加不改）：每个账号同时可挂的 Agent 连接（asAgent=true 登录的）有上限，
 *   默认 2 条（settings 表 agent_conn_limit 可调，预留道具加名额）；网页（玩家）连接不计数、不受影响。超出上限的那条 Agent 登录成功后，服务端按登录时刻关掉最早的那条 Agent 连接
 *   （close code 4004，reason 'agent replaced'）。被顶替的一方不要自动重连。防互踢兜底：同账号 10 分钟内顶替满
 *   6 次后，接下来 10 分钟内 Agent 已满时新的 Agent 登录返回新错误码 AGENT_CONN_LIMIT（不顶替、不绑定）。
 *
 * v125（网页连接只留 1 条，AISLG-289；只加不改）：每个账号同时只保留 1 条网页（玩家，asAgent=false 登录的）连接，
 *   新的网页登录成功后，服务端关掉同账号其余网页连接（close code 4005，reason 'player replaced'），Agent 连接不受影响。
 *   登录类型由客户端自报，用 Agent 令牌但声明 asAgent=false 也按网页计——会顶掉玩家自己的网页。被顶替的一方不要自动重连。
 *
 * v126（幕僚令，AISLG-291；只加不改）：新增道具 advisor_order「幕僚令」（礼金 200 / 元宝 200，堆叠上限 99）与通用使用道具协议
 *   USE_ITEM（op 159，data.itemId，目前只支持 advisor_order，其他 id 返回 ITEM_NOT_USABLE）。使用后账号的 Agent 连接上限 +1，持续 7 天
 *   （真实时间）；名额不叠加，生效中再用顺延 7 天，顺延后剩余超过 28 天返回 ADVISOR_ORDER_MAX_DURATION（不消耗）。accounts 新增
 *   可空列 agent_slot_until。GET_STATE、GET_ITEMS 与 PUSH_ACCOUNT_STATE（items_changed）新增 agentSlotUntil（ISO 时刻，未生效为 null）。
 *   到期后在线 Agent 超出上限时，API 在 1 分钟内关掉登录最早的那条（close code 4004，同 v124）。新错误码 ITEM_NOT_USABLE /
 *   ADVISOR_ORDER_MAX_DURATION。
 *
 * v127（幕僚令改版 + 默认 Agent 上限 3，AISLG-292；只加不改）：一、Agent 连接基础上限默认值由 2 条改为 3 条（库中无 agent_conn_limit 记录时）。
 *   二、幕僚令（礼金 100 / 元宝 100）改为：每用一张额外 Agent 连接 +1 条，同时把所有额外连接统一延期 7 天（共用一个到期时刻，到期一起失效）；
 *   Agent 连接总数最多 10 条（额外条数 ≤ 10 − 基础上限），到期时刻最长为使用时刻起 28 天；已过期时从 0 条、现在起算。
 *   额外条数已满且到期时刻已到上限时返回 ADVISOR_ORDER_MAX_DURATION（不消耗；含义由“剩余超 28 天”改为“已无任何变化”）。accounts 新增
 *   agent_slot_count（迁移把 v126 时仍生效的账号置 1，到期时刻不变）。USE_ITEM 响应与 GET_STATE / GET_ITEMS / PUSH_ACCOUNT_STATE（items_changed）
 *   新增 agentSlotCount（生效中的额外条数）与 agentConnLimit（账号当前上限）。
 *
 * v128（按账号限速，AISLG-295；只加不改）：API 对每个账号的高频查询按 60 秒滑动窗口限次，同账号所有连接合并计数、Agent 与网页分开计：
 *   Agent 每分钟 GET_STATE 12 / GET_WORLD_MAP 12 / GET_TILE 30、全部协议合计 120；网页 30 / 60 / 60、合计 300。LOGIN / LOGOUT / 登录前协议不计数。
 *   超限返回 RATE_LIMITED 并附 data.retryAfterMs（窗口内最早一次请求过期的剩余毫秒，向上取整到 100ms），被拒请求不进入业务处理。
 *
 * v129（按账号限速配额放宽 3 倍，只加不改）：各项每分钟配额全部扩大为原来的 3 倍——
 *   Agent 每分钟 GET_STATE 36 / GET_WORLD_MAP 36 / GET_TILE 90、全部协议合计 360；网页 90 / 180 / 180、合计 900。
 *   文档同步明确为精确 60 秒滑动时间窗口（按服务端接收时间记账，非固定分钟窗口或令牌桶），建议客户端预留余量并以 data.retryAfterMs 为准。
 *
 * v130（野地储量恢复速率上调，AISLG-300；只改数值，不增删字段）：野地储量恢复速率由每小时上限的 2%（50 小时回满）提升至 5%（20 小时回满），
 *   采集上限仍为 10%/h、储量上限不变。撤兵无人采集约 20 小时回满，满地满速采集净流出 5%/h 约 20 小时采空，采空后留驻保底采集速率为 5%/h。
 *
 * v131（五方势力围城冷却改为账号级全势力共用 + 老巢回血周期放宽至 72 小时，AISLG-296；只改规则与文档，不增删协议号 / 字段 / 错误码）：
 *   一、围城击退冷却：玩家守住任意一家势力的围城（outcome = 'repelled'）后，24 小时（随全局时间缩放）内五方势力均不再围攻该账号的任意分城
 *   （此前仅限该势力不再打同一座城）。同一座城被势力打赢（outcome = 'hit'）的 6 小时间隔与同一账号同一时间最多被 1 家势力围攻不变。
 *   二、老巢恢复周期：连续无人进攻恢复 1 营的基准时长由 24 小时放宽至 72 小时（仍随全局时间缩放）。
 *
 * v132（每城出征队列上限扩大 5 倍，AISLG-297；只改数值公式，不增删协议字段与错误码）：
 *   每城同时在外的部队数上限由 max(1, min(校场等级, 本城官府等级)) 改为 max(1, min(校场等级, 本城官府等级)) × 5
 *   （未建校场或未建官府按保底 5 支、每级 +5 支、满级 20 级为 100 支；主城 / 分城 / 名城同口径），
 *   在外部队计数口径与校场等级不得超过官府等级的约束（PARADE_ABOVE_GOVERNMENT）均保持不变。
 *
 * v133（每日掠夺递减调整为两档，AISLG-298；只改数值与文档，不增删字段）：
 *   同一账号每天成功的野地与 NPC 城掠夺合计由三档（1~200 次 100%、201~400 次 50%、401 次起 20%）改为两档：
 *   第 1~1000 次收益 100%，超过 1000 次（第 1001 次起）收益 20%，取消 50% 中间档；
 *   其余口径（账号 + 游戏日清零、野地与 NPC 城共用计数、不计入/不打折范围、满仓作废）保持不变。
 *
 * v134（配合 5 倍出征队列调整按账号限速配额，AISLG-299；只加不改）：进一步放宽账号限速配额——
 *   Agent 每分钟 GET_STATE 180 / GET_WORLD_MAP 180 / GET_TILE 600、全部协议合计 2000；
 *   网页每分钟 GET_STATE 120 / GET_WORLD_MAP 240 / GET_TILE 240、全部协议合计 1200。
 *
 * v135（战功榜，AISLG-302；只加不改，无新 op）：GET_LEADERBOARD 新增 kind = pvp「战功榜」（数值 = 本赛季累计战功，同分先达到者在前，0 不上榜；
 *   刷新节奏、快照名次数同其它榜）；GET_HALL_OF_FAME 的 HALL_KINDS 同步新增 pvp，换季存档前 50 名、前三名得称号「第 N 赛季·战功榜冠军 / 亚军 / 季军」
 *   （展示称号榜种顺序：掠夺榜之后、竞技场之前）。计分：攻破有守军的玩家城（回合数 > 0 且攻方赢）基础 10，空城 0，夺下玩家分城额外 +50，
 *   攻破分与夺城分各自 floor(分值 × 官府等级差系数 pvpLevelFactor) 后相加；同一攻方打同一守方账号每北京日只有第 1 次攻破计分，夺城 +50 不占额度、每次夺城都给。只有荣誉，无资源奖励。
 *   战报（攻方视角的 pvp_raid / pvp_conquest）新增 pvpMerit 与 pvpMeritCapped。换季战功清零。
 * v136（AISLG-304）：计数响应新增可选 rateLimit 额度快照，限速时附触限范围。
 * v137（AISLG-307）：GET_TILES（160）批量查地图，最多 32 个坐标，每 8 个不同点占 1 份地图额度。
 * v138（AISLG-308）：GET_TILES 增加可选 detail，批量返回 GET_TILE 详情。
 * v139（AISLG-309）：GET_TILES 摘要模式的额度计量从「每 8 个不同坐标一份」改为整批一份——无论 1～32 个
 *   坐标（去重后），整批只占 1 份 GET_WORLD_MAP 共用额度，玩家与 Agent 相同；detail: true 仍按去重坐标数
 *   逐格扣 GET_TILE 额度、每批上限 16 个坐标；每批总量、非法参数扣一份与限流拒绝零扣费的口径不变。
 * v140（AISLG-310）：GET_TILES 详情模式新增逐点 visibility，区分实时、已探索与不可见，说明快照、侦察时间与驻军来源。
 * v141（AISLG-314）：指定坐标迁城期间允许普通 PvE，出发与到达复核。MOVE_CITY_ATTACK_LOCK 附截止时刻。
 * v142（AISLG-315）：指定坐标迁城期间可攻打和侦察存续的五方势力老巢，可截击 NPC 运粮商队和流寇。
 * v143（AISLG-316 固定城）：全服 50 座固定城（固定编号 / 历史城名 / 坐标 / 分级）上线；GET_STATE 新增
 *   fixedCities（{ id, name, tier, x, y, ownerId, ownerName, mine }，无主 ownerId / ownerName 为 null），
 *   branch.limit 恒为 -1（无限）；取消官府等级决定的分城数量上限，BRANCH_LIMIT / BRANCH_LIMIT_EXCEEDED
 *   停用。普通随机 NPC 城不能再转分城（新错误码 NPC_CITY_NOT_OCCUPIABLE，仍可掠夺）；固定城可占领，
 *   且不走旧名城限制（每账号 1 座 / 任期 / 封禁 / 爵位门槛），旧名城不再开放新增占领，已有名城保留原任期。固定城不能设为主城
 *   （FIXED_CITY_NOT_CAPITAL）、不能改名（FIXED_CITY_RENAME）、不能迁移（MOVE_CITY_FIXED）；放弃、
 *   账号重置或 NPC 收回后原地恢复 NPC 城，编号 / 名字 / 坐标不变。归属按当前城主实时统计，反复易主不累计。
 * v144（幕僚令提升 Agent 请求额度，AISLG-318；只改数值与文档，不增删协议号 / 字段 / 错误码）：
 *   一、Agent 基础额度（没有生效中的幕僚令）GET_STATE 与 GET_WORLD_MAP 由每分钟 180 上调到 200，
 *   GET_TILE 600、全部协议合计 2000 不变；网页额度不变。
 *   二、生效中的幕僚令（advisor_order）每张再给 Agent 加 GET_STATE 200 / GET_WORLD_MAP 200 / GET_TILE 600、
 *   合计 +1000，最多计 3 张（第 4 张起只加 Agent 连接名额，不再加请求额度）。只看账号生效中的幕僚令，
 *   与在线 Agent 连接数无关；1 / 2 / 3 张时合计 3000 / 4000 / 5000（GET_STATE 与 GET_WORLD_MAP
 *   400 / 600 / 800，GET_TILE 1200 / 1800 / 2400）。既有生效中的权益同样适用。
 *   三、使用成功立即按新额度判定，到期当刻自动回到基础值；额度变化（含重连）不清空滑动窗口已有的记录。
 *   降额后历史用量高于新上限时照常拒绝，data.retryAfterMs 等到队列降到新上限以下所需的那一笔过期；
 *   rateLimit 的 limit 为当前（含加成）上限，剩余额度不足为 0。
 * v145（AISLG-320）：冲车破墙改按攻方存活总人口占比计算（每占 1% 降墙 8%、上限 80%，每回合按存活人口重算），冲车征募基准时长由 60 秒缩短为 35 秒。
 * v146（AISLG-321）：侦察行军到达时的 PUSH_MARCH_STATE（reason=march_arrived、purpose=scout）直接附带完整侦察快照 intel。
 * v147（辎重车行军速度提至 1.0 与民夫持平并加强跨城运粮引导，AISLG-324；只改数值与文档，不增删协议号 / 字段 / 错误码）：
 *   一、TROOP_STATS.supply_wagon.marchSpeed 从 0.7 上调为 1（与民夫 / 步兵持平），辎重车不再拖慢跨城运粮与混编护送行军。
 *   二、在二期兵种定位、MARCH 运输说明与断粮处理文档中明确补充跨城补粮引导：大兵团跨城补粮优先使用辎重车
 *   （supply_wagon，负重 5000 = 民夫 10 倍，行军速度 1.0 与民夫持平，运输到达即时入账且不钳仓库上限）。
 * v148（探索榜同探索度改为按先达到时刻排序，AISLG-325；只改排序规则与文档，不增删协议号 / 字段 / 错误码）：
 *   GET_LEADERBOARD 的 exploration 探索榜数值降序不变，同探索度（含 100%）不再按昵称字典序，改为最近一次
 *   真正新增探索区块的时刻（fog_explored.reached_at）先者在前；新增列 fog_explored.reached_at（只加列，存量回填：
 *   优先最后一次 exploration_report 事件时刻，无事件回落 updated_at）；没有新探索区块的后续行军不再刷新该时刻。
 * v149（新增 GET_CITIES_STATE 多城经营状态批量查询，AISLG-328；只加不改）：
 *   新增 GET_CITIES_STATE（op 161，玩家与 Agent 通用）：data.cityIds 省略或 null 查账号全部城，
 *   显式传入时须为 1..100 个本账号城池 UUID（原始长度先限、去重保留首次顺序），格式不对或含非本账号城
 *   整批返回 INVALID_PARAMS。响应 data = { account, cities }：account 为账号公共信息（nobility / techs /
 *   timeScale / luoyangBonusPercent / newbieUntil / shieldUntil / shieldNextAt），只下发一次；cities[]
 *   每项含 id / name / isMain / level / title / x / y / famousName / famousExpiresAt / productionBonusPercent /
 *   famousEffect / resources / buildings / levels / production / population / storage / army /
 *   armyFoodUsePerHour / inBattle / deploy / truceUntil / durability / starveAt / mutinyNextAt /
 *   queue / building / recruitQueue / marches / guard，字段与 GET_STATE 的 city 同名同口径（不含
 *   territory / costs / levelMax / defenses / assistIn / assistOut / stratagems / 伤兵营三池）。
 *   读取与 GET_STATE 同样先把离线产量与人口懒结算进权威状态；服务端集合查询并在一个事务内按确定性
 *   顺序锁定所选城池行，不逐城开事务。每批占 1 份 GET_STATE（op 10）单项额度与 1 次总量额度，
 *   非法参数同样占 1 份，限流拒绝不扣费；与 GET_STATE 共用额度以防绕过配额。
 * v150（GET_STATE 可选仅单城模式，AISLG-329；只加不改，不新增 op）：
 *   GET_STATE 新增可选请求字段 data.cityOnly（boolean，缺省 / false = 完整响应，旧客户端与 cityId 语义不变）。
 *   cityOnly=true 时仍按 cityId（缺省主城）加载并结算该城，但响应只含 city（字段与完整模式的 city 同口径），
 *   跳过并省略账号级公共查询与字段：cities / branch / fixedCities / capitalSwap / plunderDaily / gift /
 *   giftSeasonGrant / items / paidCounts / ingot / agentSlotUntil / agentSlotCount / agentConnLimit / moveCity。
 *   非布尔 cityOnly 返回 INVALID_PARAMS；非本账号 / 非法 cityId 的权限校验不变。cityOnly 与批量查城接口独立。
 * v151（AISLG-332）：野地全服共享掠夺冷却由 24 小时缩短为 18 小时，NPC 城仍为 24 小时；
 *   原有掠夺时间按新时长计算，储量恢复与每日收益递减不变。MARCH 冷却重试秒数按实际时间倍率返回。
 */
// v152 预留，未发布。
// v153 预留，未发布。
// v154 AISLG-336 分城失守（hit / swallowed）增加五方势力共用 2 小时账号级发起保护（从 resolved_at 起算，随 time_scale 缩放），覆盖同账号全部分城；repelled 仍为 24 小时，cancelled 不触发保护。
// v155 AISLG-337 固定城解锁八种专属兵（增设第 51 座固定城官渡 x=547,y=366）：按固定城编号映射解锁（洛阳羽林卫、长安西凉铁骑、建业丹阳兵、襄阳白毦兵、许昌虎卫军、成都诸葛连弩兵、邺城先登死士、官渡虎豹骑，兼容存量旧名城）。GET_STATE.city / GET_CITIES_STATE.cities[] 新增 fixedCityId 与 eliteTroop，GET_STATE.fixedCities[] 新增 eliteTroop；八种专属兵单兵成本校准为常规底版 ×1.5（与耗粮/时长同档），参考战力同步校准。
// v156 AISLG-338 固定城继承名城特色效果与 25 级主题建筑上限（洛阳城墙+5%减伤/城墙25、长安箭塔+20%伤害/箭塔25、官渡野地粮+25%/农田25、成都野地铁石+25%/铁矿25、建业野地木+25%/伐木场25、邺城野地金+25%/官府25、许昌自城调兵运输+20%/驿站25、襄阳仓库保护+50%/仓库25），保留固定城分级经济规则。GET_STATE.fixedCities[] 新增 famousEffect 与 themeBuilding；旧名城平滑退出（换季停用旧名城生成，存量旧洛阳保留至任期结束且与固定城洛阳的联盟权益不叠加）。
// v157 联盟榜附当前联盟信息，置顶行不再依赖客户端联盟缓存。
// v158 AISLG-340 玩家占领攻破分城未易主时按官府等级分档被动免战，pvp_conquest 战报新增 protectedUntil。
// v159 AISLG-341 恢复普通随机 NPC 城占领并设普通分城同时持有上限 5（主城、固定城、旧名城不计入）；特殊 NPC 城与旧名城仍不可新增占领。GET_STATE.cities[] 新增 kind / fixedCityId，branch 新增 ordinaryCount / ordinaryLimit / ordinaryDenial；GET_TILE 新增 cityOccupy 预览；MARCH 重新启用 BRANCH_LIMIT，NPC 与 PvP 到达均在锁内复核普通分城名额。
/** v160（AISLG-342）：免战牌（truce_card）、单城道具保护及账号共享冷却。 */
// v161 原 8 名大城绑定唯一名将（颜良、徐晃、吕布、马超、张飞、甘宁、黄忠、张郃）取消与大城绑定，完全合并为在野名将：在野名将 29 → 37 名（每账号各可获得一份、刷在 Lv3+ 野地、三项初始属性 45–65、带忠诚度 100 可俘虏招降、uniqueSkill 为 null）；全服唯一名将 16 → 8 名（仅黄巾 3 名 + 五方势力首领 5 名保留专属特技与 60–75 统率下限），总名将数仍为 45；移除占领名城发放绑定名将的逻辑；已开服世界重启时 ensureWildFamous 自动补刷新增 8 名到空闲 Lv3+ 野地。不增删协议号、字段或错误码。
/** v162（AISLG-343）：新增固定城联盟转让（普通分城/主城/旧名城不开放）。GET_CITY_TRANSFERS（163）、CITY_TRANSFER_CREATE（164）、CITY_TRANSFER_CANCEL（165）、CITY_TRANSFER_RESPOND（166）（均对玩家与 Agent 通用，遵循相同校验规则）与推送 PUSH_CITY_TRANSFER（2032）；新增 city_transfers 表与 cities.transfer_cooldown_until；新增 EventType.CITY_TRANSFERRED、联盟系统消息 alliance_city_transferred 与 TRANSFER_* 错误码。申请有效期 24h 与单城冷却 48h 随 time_scale 缩放，同盟满 24h 按现实时间计算；洛阳休战窗口外允许同盟内转让。 */
/** v163（AISLG-344）：幕僚令（advisor_order）改为本赛季有效、新赛季清空，单价由 100 调至 500（礼金 / 元宝 1:1）——不再每张延期 7 天或封顶 28 天，到期时刻固定对齐当前活跃赛季的 end_at；额外连接数达到总数上限 10 条或无进行中赛季 / 赛季已结束时拒绝（复用 ADVISOR_ORDER_MAX_DURATION，不消耗道具，data 附 reason=slot_full|season_ended / seasonEndsAt / remainSeconds / agentSlotUntil / agentSlotCount / agentConnLimit）；新赛季换季重置清空所有账号的 agent_slot_count / agent_slot_until 并失效 API 额度缓存（背包未用道具仍保留元宝购买部分）；启动迁移仅把超季存量账号拉回本赛季结束时间（本赛季内早到期不变）；网页端使用幕僚令增加二次确认并展示本赛季剩余时间。 */
/** v164（AISLG-345）：将星塔扩充至 110 层。1~100 层保持不变；101~110 层为「名将试炼」高层段，全员名将幻影（10 层 30 名互不重复），专属带兵公式 1000 + floor(lead) * 16（敌方再乘层倍率），104 层起配专长，110 层激活 3 位唯一名将常驻特技并首通播报 star_tower_cleared；101~110 层首通奖励新增礼金 gift（共 300 礼金，1~100 层 gift=0）。GET_STAR_TOWER 新增可选 nextStage、rules.highTier 与 nextEnemies[].armySize（101~110 层）。无新 op 或错误码。 */
/** v165（AISLG-346）：降低分城 PvP 攻城成本——占领攻破分城未换主时的分档被动免战减半（1~3 级 15 分钟、4~6 级 30 分钟、7~9 级 60 分钟、10~12 级 90 分钟、13 级及以上 120 分钟，随 time_scale 缩放；洛阳例外与普通掠夺 4 小时免战不变）；单次攻城基础城防伤害 35 → 40（冲车加成仍上限 +15，满额 55）；免战后城防回涨 10 → 5 点/小时（维修科技 10 级为 7.5 点/小时）；pvp_conquest 攻方获胜但未换主（城防 > 0 或名额不足）时按普通 PvP 掠夺口径带走 50% 资源（向下取整，仍受仓库保护、等级差衰减与幸存负重约束），从目标城扣减并装入返程行军随残部入账出发城，攻守双方战报 pvp_conquest 新增可选 loot 字段且事件写入 loot/carry；当场换主与战败不发生掠夺。 */
/** v166（AISLG-347）：预警补受袭城信息与战报/事件服务端过滤（只加不改，向后兼容）：PUSH_ATTACK_WARNING / PUSH_NPC_ATTACK_WARNING 与对应事件补可选 targetCityId / targetCityName；pvp_raid 事件补可选 cityName；GET_BATTLE_REPORTS 新增可选 category（'all' | 'pvp' | 'city'）与 kinds 数组筛选；GET_EVENTS 新增可选 excludeInitiator（'player' | 'agent'，保留系统事件 initiator=null）。 */
/** v167（AISLG-348）：新增联盟集结玩法（盟友原地锁兵集结，盟主/副盟主确认后按最慢队伍统一 arriveAt 同步总攻）。新增 GET_ALLIANCE_RALLIES（167）、ALLIANCE_RALLY_CREATE（168）、JOIN（169）、LEAVE（170）、KICK（171）、DISBAND（172）、LAUNCH（173）、RECALL（174）与推送 PUSH_ALLIANCE_RALLY（2033）；新增 RALLY_* 错误码与 alliance_rallies / alliance_rally_members 表；PUSH_ATTACK_WARNING 扩展可选 rally 字段（allianceId / allianceName / memberCount）。开放目标：他人分城（含固定城/洛阳）、NPC 城（含固定 NPC 城）、势力老巢；拒绝他人主城与野地。待命上限 2 小时（现实时间），每场 5 支、每盟 2 个进行中集结。 */
/** v168（AISLG-349）：新增商店道具「通商令」（trade_permit，150 礼金 / 150 元宝），本赛季有效、不可叠加、新赛季清空。使用 USE_ITEM（itemId: trade_permit）后 tradePermitUntil 对齐当前活跃赛季 end_at，交易所每日成交上限额外 +500,000 × 全局时间缩放、同时挂单上限 +5（5 → 10 张）；生效中重复使用返回 TRADE_PERMIT_ACTIVE（不消耗道具），无进行中赛季 / 赛季已结束返回 TRADE_PERMIT_NO_SEASON（不消耗道具）。accounts 新增 trade_permit_until 列，换季重置清空为 NULL（背包未用道具沿用元宝保留 / 礼金清空）。GET_STATE / GET_ITEMS / PUSH_ACCOUNT_STATE（items_changed）及 GET_MARKET 的 limits 新增 tradePermitUntil。 */
/** v169（AISLG-350）：新增联盟资源求助与捐助玩法。新增 GET_ALLIANCE_HELPS（175）、ALLIANCE_HELP_REQUEST（176）、ALLIANCE_HELP_CANCEL（177）、ALLIANCE_HELP_DONATE（178）与推送 PUSH_ALLIANCE_HELP（2034）；新增 HELP_* 错误码、EventType.ALLIANCE_HELP_DONATED、联盟系统消息 alliance_help_donated 与 alliance_help_requests / alliance_help_donations 表。仅限四资源（不含金币），受助额度按主城官府分档并随 scaledRate(1) 缩放、北京日 0 点重置；发起冷却 4h、有效期 12h（现实时间）；捐助需主城官府 ≥ 6 且入盟满 24h（现实时间），复用交易所商队（purpose='caravan'）并扣除 5% 运输损耗；每北京日首次捐助奖励捐助方主城 2,000 金币；退盟/被踢/解散/受助城易主或放弃自动取消未募满求助。 */
/** v170（AISLG-363）：新增能工巧匠令（artisan_order，礼金 / 元宝单价均为 10，堆叠上限 99），USE_ITEM（159）支持 itemId=artisan_order + buildId（可选 cityId）：消耗 1 张令指定自己主城 / 分城正在施工的农田 / 伐木场 / 采石场 / 铁矿 / 官府缩短 30 分钟实际剩余施工时间；新建与升级均可用（无等级门槛），仅对 status=building 且未到 due_at 的任务生效；连续升级剩余时间顺延至同一建筑后续等级，逐级结算，不传给其它建筑；立即完成时按完成前等级结算产量、写建筑等级并激活排队。每账号每游戏日最多成功使用 10 张（与其它道具独立计数，按游戏日重置；新表 artisan_order_daily_uses）。GET_STATE / GET_ITEMS / PUSH_ACCOUNT_STATE（items_changed）与 GET_DAILY 新增 artisanOrderDaily（{ used, limit, remaining, resetAt }）；每日任务 login（每日登录）奖励新增 1 张能工巧匠令（GET_DAILY 的 daily[].itemRewards；CLAIM_DAILY 响应附 grantedItems 与最新 items / paidCounts）。新增错误码 ARTISAN_ORDER_TARGET_INVALID / ARTISAN_ORDER_TARGET_NOT_ACTIVE / ARTISAN_ORDER_DAILY_LIMIT。 */
/** v171（AISLG-364）：新增商店道具「丰收令」（harvest_order，50 礼金 / 50 元宝，堆叠上限 99；每周任务 w_harvest 免费领 1 张）。USE_ITEM（itemId: harvest_order）指定自己的一座城（cityId）或一块已占领野地（x+y，二选一），基准 12 小时（随 time_scale 缩放）内：单城仅农田/伐木场/采石场/铁矿/官府的建筑产量翻倍（含金币），基础产量、所属野地与人口不翻倍；野地仅该地占领收益与驻军实际采集翻倍，连片正常计算、不扩散、储量上限/扣减/恢复不变。同目标再用延长 12 小时、倍率维持 2 倍，不同目标可同时生效；每账号每游戏日最多成功使用 10 张（与其它道具独立，按 ITEM_USED 事件 + 账号锁计数），失去目标立即终止且新占领者不继承。新增 HARVEST_ORDER_DAILY_LIMIT / HARVEST_ORDER_TARGET_INVALID 错误码；GET_ITEMS / GET_STATE / PUSH_ACCOUNT_STATE（items_changed）新增 harvestOrder（每日额度、生效对象与可选目标）与 city.harvestOrderUntil / territory[].harvestOrderUntil；USE_ITEM 成功推送 PUSH_CITY_STATE（reason=harvest_changed）；GET_QUESTS 新增 weekly 每周任务（CLAIM_QUEST kind=weekly / id=w_harvest，奖励丰收令×1）；新增 harvest_orders 表（换季清空）与失去目标触发器。不新增 op。 */
/** v172（AISLG-365）：全服唯一名将满员保留待领取资格。五方势力首领（韩遂 / 蹋顿 / 孟获 / 费栈 / 张燕）与黄巾首杀张角 / 贡献第一张宝 / 第二张梁：有空位照常直接发放；仅因本账号名将满 3 名发不下时，在奖励事务中生成当季待领取资格（绑定账号 / 名将 / 来源 / 获奖时间 / 赛季，不占已持有数量，独占保留全服唯一资格，后续活动不可重复预留，换季清空不能跨季领取）；已被占有 / 已被预留 / 结算异常不误发待领，资源与排名奖励照常发。新增 CLAIM_PENDING_HERO（op 179，玩家与 Agent 通用，data.heroName）：服务端复核本季 / 账号 / 资格 / 名额 / 唯一归属，原子发将并核销资格；失败回滚并保留资格；满员返回 FAMOUS_HERO_CAP_REACHED。新增错误码 HERO_CLAIM_NOT_FOUND / HERO_CLAIM_EXPIRED / FAMOUS_HERO_RESERVED / FAMOUS_HERO_CAP_REACHED；新增事件 hero_grant_pending 与 PUSH_HERO_STATE reason=grant_pending；GET_HEROES 新增 pendingCount 与 pendingClaims[]（id / heroName / source / sourceLabel / awardedAt / expiresAt / seasonId / uniqueSkill / canClaim）；新表 hero_pending_grants（换季清空）。真正发放时才写 hero_granted 事件、发全服 hero_granted 播报并推 reason=granted；待领取不发播报。 */
/** v173（AISLG-370）：分城上限 60 座，分城与野地合计上限 500。每账号普通分城与固定城共用 60 座分城上限（取消普通分城 5 座限制，BRANCH_CITY_LIMIT = 60；不含主城与存量旧名城）；除主城外的城池加账号下所有城（含主城）所属野地合计最多 500（BRANCH_AND_WILD_LIMIT = 500），保留单城官府野地上限（TERRITORY_LIMIT）。不回收已有超限资产，释放分城或野地后可再占。新增错误码 TERRITORY_TOTAL_LIMIT，复用 BRANCH_LIMIT（口径改为共用 60 座）；GET_STATE.branch 的 limit 与 ordinaryLimit 同步为 60，新增 fixedCount / sharedCount / sharedLimit / wildernessCount / totalCount / totalLimit / holdingDenial；SET_CAPITAL 的 branchLimit 同步为 60。全面覆盖 MARCH（含无主/他人野地与 NPC/玩家分城）、ALLIANCE_RALLY_CREATE / LAUNCH / 到达结算、Worker 到达顾问锁并发复核、CITY_TRANSFER_CREATE / RESPOND 并发复核、GET_TILE.cityOccupy、客户端与 Agent 提示。 */
/** v174（AISLG-384）：GET_MAP_OVERVIEW 新增可选请求字段 includeNpc（缺省 / true 返回全部点位；false 仅省略最终归属为 npc 的普通 NPC 城点位，名城、玩家城、遗迹 / 名将处所、迷雾快照与探索位图 / 进度保持不变）。网页小地图显式传 false；旧客户端与 Agent 缺省仍收到完整结果。 */
/** v175（AISLG-392，只加不改）：地图摘要 TileView（GET_WORLD_MAP / GET_TILES 默认摘要 / PUSH_TILE_STATE）新增 plunderedAt: string | null（与 GET_TILE 同名同口径，零额外 SQL）。迷雾关闭或实时视野（visible）格返回真实 ISO 时间戳（未掠夺为 null）；迷雾开启下的已探索快照（explored）与未探索黄巾营地严格返回 null，不泄露迷雾外实时掠夺动态。 */
/** v176（AISLG-393，只加不改）：新增同城批量 PvE 出征协议 BATCH_MARCH（op 180）：单批 1..10 队，首批仅支持无主野地与无主 NPC 城的 plunder/occupy（拒绝 cargo/targetId/非 plunder|occupy 的 task）；复用同城队列与 1 次 lockCityForMarch，坐标去重按 (x, y) 升序批量加锁 world_tiles，辅助数据 O(1) SQL 预加载，内存逐项演算并批量写库；支持部分成功（results[] 与请求一一对应，失败项按需在释放写连接与队列后附带一次只读 city 快照）；限流按请求队数 1:1 扣减 total 总额度（非法参数扣 1 份，限流拒绝零扣费）。 */
/** v177（AISLG-389）：网页查询或购买永久主题（THEME_PURCHASE，op 181，仅玩家连接）。PUSH_ACCOUNT_STATE reason=theme_changed 通知重新查询。 */
/** v178（AISLG-401）：所有批量查询协议限流统一收口为严格 1:1 扣费（同时作用于 op 单项额度与 total 总额度，玩家与 Agent 统一口径，拒绝零扣费）：GET_TILES（op 160）摘要（detail=false，共用 GET_WORLD_MAP op 30）与详情（detail=true，共用 GET_TILE op 31）均按去重后坐标数 Math.max(1, pointCount) 1:1 同时扣减 op 与 total（非法参数各扣 1 份）；GET_CITIES_STATE（op 161，共用 GET_STATE op 10）显式 cityIds 按去重后城数、省略 / null 查全城按账号实际城数（至少 1，2s 短缓存）1:1 同时扣减 op 与 total（若城数超当前窗口 GET_STATE 或 total 上限，防死锁扣 1 份并返回 INVALID_PARAMS 引导分批传 cityIds）；BATCH_MARCH（op 180）保持按队数 1:1 扣减 total。 */
/** v179（AISLG-407）：LOGIN 新增连接级 subscribePushes，默认 true。显式 false 关闭业务推送，响应、心跳、换季及扫码登录控制照常。 */
/** v180（AISLG-412）：全军耗粮统一减半（仅调整数值与说明，不增删协议号、字段与错误码）：城内待机驻军由 1 倍调为 0.5 倍（CITY_TROOP_FOOD_MULTIPLIER = 0.5），野外部队（行军/返程/野地驻军/协防/联盟集结待命与行军）由 2 倍调为 1 倍（FIELD_TROOP_FOOD_MULTIPLIER = 1），维持野外为城内 2 倍的耗粮比例；单兵基准 foodUse、补给科技、固定城粮食免折扣与剧本战场独立耗粮机制不变。 */
export const PROTOCOL_VERSION = 180;
