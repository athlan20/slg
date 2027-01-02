// 城池操作协议的载荷类型（BUILD / UPGRADE / CANCEL_BUILD / RENAME_CITY / RESET_ACCOUNT）。
// 从 protocol.ts 拆出以控制单文件行数；protocol.ts 以 `export type { ... } from` 原名再导出，
// 既有 import 路径不变。建造与升级的数值规则见 common/src/rules.ts。

import type { FamousEffectView } from './famous-effects';
import type {
  ArmyCounts,
  BuildingCounts,
  BuildingKind,
  InitiatorRole,
  RecruitView,
  Resources,
  TroopKind,
} from './protocol';
import type { MarchView, TerritoryView } from './protocol-world';
import type { DefenseStockView } from './protocol-defense';
import type { AssistOutView, AssistView } from './protocol-assist';
import type { TechLevels } from './tech';
import type { TroopPoolView } from './protocol-army';

/** BUILD（op 21）请求载荷：kind 缺失或不是已知建筑类型时返回 INVALID_PARAMS */
export interface BuildRequestData {
  kind: BuildingKind;
}

/** UPGRADE（op 22）请求载荷：把该类型建筑升到下一等级 */
export interface UpgradeRequestData {
  kind: BuildingKind;
}

export interface BuildResponseData {
  build: BuildView;
}

/** 兼容入口 BUILD_FARM（op 20）的响应，结构与 BUILD 一致 */
export interface BuildFarmResponseData {
  build: BuildView;
}

export interface BuildStatePushData {
  /** build_started=立即开工或从队列激活；build_queued=进入排队（v4）；build_completed=完成；build_cancelled=排队条目被取消（v7） */
  reason: 'build_started' | 'build_queued' | 'build_completed' | 'build_cancelled';
  build: BuildView;
}

/** CANCEL_BUILD（op 24）请求载荷：取消建造条目（排队中 / 建造中，v71）并返还其成本（已确认规则） */
export interface CancelBuildRequestData {
  buildId: string;
}

export interface CancelBuildResponseData {
  build: BuildView;
}

/** GET_STATE（op 10）请求载荷（v150，AISLG-329 新增可选 cityOnly） */
export interface GetStateRequestData {
  /** 可选：要查询的城池 id（缺省 = 主城）；非本账号或格式非法返回 INVALID_PARAMS */
  cityId?: string;
  /** 可选（v149）：true 时只返回 city，跳过账号级公共查询与字段；缺省 / false = 完整响应 */
  cityOnly?: boolean;
}

/** GET_STATE 单城模式（cityOnly=true）响应载荷：仅有 city，不返回账号级公共字段 */
export interface GetStateCityOnlyResponseData {
  city: CityView;
}

/** RENAME_CITY（op 25）请求载荷：为当前城池改名 */
export interface RenameCityRequestData {
  /** 1..24 字符（去首尾空白后） */
  name: string;
}

export interface RenameCityResponseData {
  cityId: string;
  name: string;
}

/** DISCARD_CITY（op 94，v57，AISLG-153）请求载荷：cityId 必填（分城），confirm 必须显式为 true */
export interface DiscardCityRequestData {
  cityId: string;
  confirm: boolean;
}

/** DISCARD_CITY 响应载荷：放弃的分城与其地块（已转回 NPC 城池）、本账号占回的冷却截止时刻 */
export interface DiscardCityResponseData {
  cityId: string;
  x: number;
  y: number;
  /** ISO 8601；冷却期内本账号不能再占领该 NPC 城 */
  cooldownUntil: string;
}

/** SET_CAPITAL（op 141，v82，AISLG-205）请求载荷：cityId 必填（要设为主城的分城），confirm 必须显式为 true */
export interface SetCapitalRequestData {
  cityId: string;
  confirm: boolean;
}

/** SET_CAPITAL 响应载荷：新主城、原主城（已变为分城）、本账号的下次可换时刻与新主城的分城上限 */
export interface SetCapitalResponseData {
  capitalId: string;
  formerCapitalId: string;
  /** ISO 8601；冷却期内再次设为主城返回 CAPITAL_SWAP_COOLDOWN */
  cooldownUntil: string;
  /** 换完后的分城上限（v143，AISLG-316 起取消上限：恒为 -1 = 无限） */
  branchLimit: number;
}

/** 设为主城被拒的错误码子集（GET_STATE 的 capitalSwap.blocked 按城给出，前端据此置灰） */
export type CapitalSwapBlockCode = 'FIXED_CITY_NOT_CAPITAL' | 'FAMOUS_CITY_NOT_CAPITAL' | 'CAPITAL_SWAP_DURABILITY_LOW' | 'BRANCH_LIMIT_EXCEEDED';

/** GET_STATE 响应的 capitalSwap（v82，AISLG-205）：设为主城的账号级状态与逐城不可设原因 */
export interface CapitalSwapView {
  /** ISO 8601；冷却未结束时为冷却截止时刻，否则 null */
  cooldownUntil: string | null;
  /** 有他人玩家的出征正奔向本账号任一城或野地 */
  underAttack: boolean;
  /** 逐分城给出不可设为主城的原因（未列出的分城可设）；键为 cityId */
  blocked: Record<string, CapitalSwapBlockCode>;
}

/** PUSH_CITY_STATE（op 2002）推送载荷：城池级状态变化 */
export interface CityStatePushData {
  /** city_renamed=城池改名；account_reset=账号数据被重置（v8 起无拆除类 reason）；city_discarded=分城被放弃（v57）；
   *  assist_changed=协防部队入驻 / 召回 / 遣返 / 自动遣返（v74，AISLG-194；收到后重新 GET_STATE / GET_TILE）；
   *  capital_changed=设为主城（v82，AISLG-205；cityId 为新主城，formerCapitalId 为原主城；收到后重新 GET_STATE）；
   *  troops_disbanded=城内驻军被遣散（v84，AISLG-209；cityId 为遣散的城，收到后重新 GET_STATE）；
   *  troop_pools_changed=伤兵 / 俘虏 / 逃兵池子发生变化（v85，AISLG-212；战斗结算入账、治疗 / 招降 / 劝回、放弃 / 释放、断粮兵变与过期清理后）；
   *  stratagem=城池中了计谋（v86，AISLG-211；烧粮 / 十面埋伏 / 趁火打劫 / 欺敌覆盖；收到后重新 GET_STATE）；
   *  city_moved=城池迁移（v91，AISLG-220；cityId 为迁走的城，from / to 为新旧坐标，收到后重新 GET_STATE）；
   *  fog_reward=遗迹 / 名城首探奖励到账（v93，AISLG-227；cityId 为主城，收到后重新 GET_STATE）；
   *  famous_expiring=名城任期快到（v111，AISLG-259；cityId 为该城，stage 1 = 剩 24 小时 / 2 = 剩 1 小时，收到后刷新城池 / 地图上的剩余时间）；
   *  famous_expired=名城任期届满、已重归无主（v111，AISLG-259；cityId 为已消失的城，收到后重新 GET_STATE） */
  reason: 'city_renamed' | 'account_reset' | 'city_discarded' | 'assist_changed' | 'capital_changed' | 'troops_disbanded' | 'troop_pools_changed' | 'stratagem' | 'city_moved' | 'fog_reward' | 'famous_expiring' | 'famous_expired' | 'harvest_changed';
  /** reason=harvest_changed 时的目标城 id（v171，AISLG-364） */
  cityId: string;
  /** reason=city_renamed 时的新名称 */
  name?: string;
  /** reason=capital_changed 时的原主城 id（已变为分城） */
  formerCapitalId?: string;
  /** reason=city_moved 时的新旧坐标（v91） */
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  /** reason=famous_expiring 时的提醒阶段（v111：1 = 剩 24 小时，2 = 剩 1 小时）与任期到期时刻（ISO） */
  stage?: number;
  expiresAt?: string;
}

/** RESET_ACCOUNT（op 26）请求载荷：重置为不可逆操作，confirm 必须显式为 true */
export interface ResetAccountRequestData {
  confirm: boolean;
}

/** RESET_ACCOUNT 响应载荷：重置完成后的城池现状（即开号初始状态） */
export interface ResetAccountResponseData {
  city: CityView;
}

/** 单一建筑类型的下一步动作成本（v6，随 GET_STATE 的 city.costs 下发） */
export interface KindActionCosts {
  /** 建造成本；已建成时为 null */
  build: Resources | null;
  /** 升到下一等级的成本；未建造或已达上限时为 null */
  upgrade: Resources | null;
  /** 建造时长（秒，v25 AISLG-71；已按当前全局时间缩放折算）；与 build 同 null 语义 */
  buildSeconds: number | null;
  /** 升到下一等级的时长（秒，v25 AISLG-71；已按当前全局时间缩放折算）；与 upgrade 同 null 语义 */
  upgradeSeconds: number | null;
}

/** 每小时产量视图（v7 起含 gold：官府自动产金；其余资源由对应生产建筑产出） */
export interface ProductionRates {
  gold: number;
  food: number;
  wood: number;
  stone: number;
  iron: number;
}

/** 人口现状（v7）：民房提供上限，人口随时间增长，征兵时消耗（征兵协议后续版本引入） */
export interface PopulationView {
  /** 当前人口（懒结算后的整数） */
  current: number;
  /** 人口上限 = 100 × 民房等级 × (民房等级 + 1)，无民房为 0（v8 确认规则） */
  cap: number;
  /** 每小时增长（未达上限时；达上限后停止增长） */
  growthPerHour: number;
}

/** 储量上限（v8 确认规则）：四资源各自 = 10000 + 基础小时产量 × 100，金币固定 100 万；仓库不改变上限 */
export interface StorageCaps {
  gold: number;
  food: number;
  wood: number;
  stone: number;
  iron: number;
}

export const EventType = {
  BUILD_STARTED: 'build_started',
  /** v4：建造进入排队（未立即开工） */
  BUILD_QUEUED: 'build_queued',
  BUILD_COMPLETED: 'build_completed',
  /** v7：排队条目被取消（成本全额返还，已确认规则） */
  BUILD_CANCELLED: 'build_cancelled',
  /** v7：城池改名 */
  CITY_RENAMED: 'city_renamed',
  /** v57（AISLG-153）：分城被放弃，地块转回 NPC 城池（detail = { x, y, cooldownUntil }） */
  CITY_DISCARDED: 'city_discarded',
  /** v111（AISLG-259）：名城任期快到（detail = { name, cityId, x, y, stage（1 = 剩 24 小时 / 2 = 剩 1 小时）, expiresAt }） */
  FAMOUS_EXPIRING: 'famous_expiring',
  /** v111（AISLG-259）：名城任期届满、该城重归无主（detail = { name, cityId, x, y, expiredAt, bannedUntil }） */
  FAMOUS_EXPIRED: 'famous_expired',
  /** v82（AISLG-205）：分城与主城对调身份（detail = { capitalId, formerCapitalId, cooldownUntil }） */
  CAPITAL_CHANGED: 'capital_changed',
  /** v84（AISLG-209）：遣散城内驻军（detail = { cityId, troops, refunded }；返还征兵成本的 50%） */
  TROOPS_DISBANDED: 'troops_disbanded',
  /** v86（AISLG-211）：施计（施计方的事件流；detail = { stratagem, heroId, heroName, target, success, effect, tokenKind, tokensLeft }） */
  STRATAGEM_CAST: 'stratagem_cast',
  /** v86（AISLG-211）：被施计（目标方的事件流，与 PUSH_STRATAGEM 同构；欺敌类与金蝉脱壳不写） */
  STRATAGEM_RECEIVED: 'stratagem_received',
  /** v89（AISLG-221）：礼金扣除（detail = { reason, amount, balance }；扣除失败不写事件） */
  GIFT_SPENT: 'gift_spent',
  /** v90（AISLG-222）：道具发放（detail = { itemId, requested, granted, reason }；超出堆叠上限的部分作废） */
  ITEM_GRANTED: 'item_granted',
  /** v90（AISLG-222）：道具消耗（detail = { itemId, amount, left, paidLeft, reason }；数量不足不写） */
  ITEM_USED: 'item_used',
  /** v90（AISLG-222）：礼金购买道具（detail = { itemId, count, price, cost, owned, gift }；v108 起带 currency 与余额） */
  ITEM_BOUGHT: 'item_bought',
  /** v108（AISLG-251）：元宝扣除（detail = { reason, amount, balance }；扣除失败不写事件） */
  INGOT_SPENT: 'ingot_spent',
  /** v109（AISLG-253）：元宝发放（兑换码福利等；detail = { reason, amount, balance }；与充值元宝同账户、永久保留） */
  INGOT_GRANTED: 'ingot_granted',
  /** v109（AISLG-253）：兑换码兑换成功（detail = { batchId, codeTail, kind, rewards, ingot, items }；**码只记后 4 位**） */
  CODE_REDEEMED: 'code_redeemed',
  /** v108（AISLG-251）：充值入账（detail = { orderId, productId, usdCents, amountPaidCents, ingot, balance, provider }；不含任何支付敏感信息） */
  TOPUP_PAID: 'topup_paid',
  /** v108（AISLG-251）：充值退款 / 拒付回收（detail = { orderId, provider, dispute, refundedCents, amountPaidCents, clawed, shortfall, balance, orderStatus }） */
  TOPUP_REFUNDED: 'topup_refunded',
  /** v91（AISLG-220）：城池迁移（detail = { cityId, mode, from, to, distance, item, oldTile }） */
  CITY_MOVED: 'city_moved',
  /** v9：账号数据被一键重置（游戏数据回到开号初始状态） */
  ACCOUNT_RESET: 'account_reset',
  /** v52：账号昵称被修改（AISLG-142，detail = { from, to }；昵称即账号 username） */
  ACCOUNT_RENAMED: 'account_renamed',
  /** v11：征兵开始（立即征募或队首激活） */
  RECRUIT_STARTED: 'recruit_started',
  /** v11：征兵进入排队 */
  RECRUIT_QUEUED: 'recruit_queued',
  /** v11：征兵完成（兵力入城） */
  RECRUIT_COMPLETED: 'recruit_completed',
  /** v11：排队征兵条目被取消（资源与人口全额返还） */
  RECRUIT_CANCELLED: 'recruit_cancelled',
  /** v12：行军出发（出征或召回返程） */
  MARCH_STARTED: 'march_started',
  /** v12：行军到达并结算（含战斗胜负、掠夺与占领结果，见 detail.outcome） */
  MARCH_COMPLETED: 'march_completed',
  /** v92（AISLG-224）：探索简报（去程新探索了区块才生成；detail = 新区块计数、按类计数与最多 10 个坐标，见 fog-record.ts） */
  EXPLORATION_REPORT: 'exploration_report',
  /** v93（AISLG-227）：遗迹领取结果（detail.outcome = claimed / taken / limit；claimed 时带 tier / kind / reward / items） */
  RELIC_CLAIMED: 'relic_claimed',
  /** v93（AISLG-227）：名城首探奖励（detail = { name, reward, items }） */
  FAMOUS_FIRST_EXPLORED: 'famous_first_explored',
  /** v93（AISLG-227）：名将处所首探奖励（detail = { name, hero, reward, unlocked }） */
  HERO_SITE_FIRST_EXPLORED: 'hero_site_first_explored',
  /** v12：野地被占领（detail.terrain / level / 加成） */
  WILDERNESS_OCCUPIED: 'wilderness_occupied',
  /** v12：野地占领失效（detail.cause = npc_attack / recall / conquest；v98 起新增 inactive = 账号长期未上线被收回） */
  WILDERNESS_LOST: 'wilderness_lost',
  /** v12：NPC 城池被占领为分城（NPC 城池有限存量，被占后不补充） */
  NPC_CITY_OCCUPIED: 'npc_city_occupied',
  /** v12：NPC 袭击玩家占领的野地（detail.outcome = garrison_lost / repelled） */
  NPC_RAID: 'npc_raid',
  /** v23：NPC 袭击预警（AISLG-57，detail = { x, y, target, terrain, level, armyMin, armyMax, arriveAt, attackId }） */
  NPC_ATTACK_WARNING: 'npc_attack_warning',
  /** v22：集市兑换成交（detail.resource / amount / gold / rate） */
  RESOURCE_EXCHANGED: 'resource_exchanged',
  /** v27：科技研究开始（AISLG-77，detail = { tech, level, cost, cityId, dueAt }） */
  RESEARCH_STARTED: 'research_started',
  /** v27：科技研究完成（detail = { tech, level }；等级账号共享、全城生效） */
  RESEARCH_COMPLETED: 'research_completed',
  /** v27：研究被取消（detail = { tech, level, refund }，成本全额返还） */
  RESEARCH_CANCELLED: 'research_cancelled',
  /** v28：流寇路过玩家野地顺手掠夺（AISLG-78，detail = { x, y, resource, amount, targetId }） */
  BANDIT_PLUNDERED: 'bandit_plundered',
  /** v34：断粮预警（AISLG-107，detail = { cityId, cityName, starveAt, foodNetPerHour }） */
  STARVATION_WARNING: 'starvation_warning',
  /** v34：断粮哗变（AISLG-107，detail = { cityId, cityName, losses, total, nextAt }；城内驻军每兵种减 10%） */
  MUTINY: 'mutiny',
  // v36（AISLG-114/115/116）：武将
  HERO_RECRUITED: 'hero_recruited',
  HERO_DISMISSED: 'hero_dismissed',
  HERO_ARREARS: 'hero_arrears',
  HERO_WOUNDED: 'hero_wounded',
  HERO_LEVEL_UP: 'hero_level_up',
  HERO_GRANTED: 'hero_granted',
  /** v172（AISLG-365）：名将满员时保留当季待领取资格（detail = { pendingId, heroName, source, key, seasonId, awardedAt, expiresAt }） */
  HERO_GRANT_PENDING: 'hero_grant_pending',
  GUARD_CHANGED: 'guard_changed',
  /** v94（AISLG-228）：名将离开主人（忠诚度 0 下野，或被俘超 24 小时未赎回）；detail = { heroName, cause = loyalty / captive_expired, ... } */
  HERO_LEFT: 'hero_left',
  /** v94（AISLG-228）：名将被俘（主人与胜方各一条；detail = { heroId, heroName, captorUsername / ownerUsername, capturedUntil, ransomGold }） */
  HERO_CAPTURED: 'hero_captured',
  /** v94（AISLG-228）：名将被赎回（主人与胜方各一条；detail = { heroId, heroName, ransomGold, taxShare, destroyed }） */
  HERO_RANSOMED: 'hero_ransomed',
  /** v94（AISLG-228）：忠诚度降到 30 及以下（每次跌破只提醒一次；detail = { heroId, heroName, loyalty }） */
  HERO_LOYALTY_LOW: 'hero_loyalty_low',
  /** v29：黄巾之乱结算奖励（AISLG-76，detail = { rank, killed, tier, reward, reason }） */
  YT_REWARD: 'yt_reward',
  /** v38：玩家部队来袭预警（AISLG-122，detail = { x, y, target, 敌情（烽火台分档）, attacker, arriveAt, marchId }） */
  PLAYER_ATTACK_WARNING: 'player_attack_warning',
  /** v38：玩家攻城结算（AISLG-122，守方视角，detail = { attacker, outcome = repelled / garrison_lost, loot, truceUntil, reportId, ... }） */
  PVP_RAID: 'pvp_raid',
  /** v38：主动免战开启（AISLG-122，detail = { until, nextAvailableAt }） */
  TRUCE_STARTED: 'truce_started',
  /** v71（AISLG-190）：主动免战提前解除（detail = { until（解除前的截止）, cancelledAt }；本周次数不返还） */
  TRUCE_CANCELLED: 'truce_cancelled',
  /** v38：新手保护提前结束（AISLG-122，detail = { cause = government / aggression, ... }） */
  NEWBIE_PROTECTION_ENDED: 'newbie_protection_ended',
  /** v40：分城易主（AISLG-124；原主人 outcome=lost / 新主人 outcome=gained，detail 含城池、对方、坐标） */
  CITY_CONQUERED: 'city_conquered',
  /** v162：固定城联盟转让完成（AISLG-343；原主人 outcome=sent / 接收方 outcome=received） */
  CITY_TRANSFERRED: 'city_transferred',
  /** v168：联盟资源捐助（AISLG-350；捐助方与受助方各一条，detail 含 requestId / donor / recipient / resource / amount / delivered / fee / rewardGold / role） */
  ALLIANCE_HELP_DONATED: 'alliance_help_donated',
  /** v61（AISLG-165）：名下野地储量采空（detail = { x, y, terrain, level, at }；驻军仍在时改为按恢复速度采集） */
  WILDERNESS_DEPLETED: 'wilderness_depleted',
  /** v100（AISLG-240）：势力围攻分城预警（detail = { siegeId, faction, cityId, cityName, x, y, power, durability, 敌情（烽火台分档）, arriveAt }） */
  FACTION_SIEGE_WARNING: 'faction_siege_warning',
  /** v100（AISLG-240）：势力围攻结算（detail = { siegeId, faction, cityId, cityName, x, y, outcome = repelled / hit / swallowed, durability, damage?, durabilityAfter?, protectedUntil?, reportId }） */
  FACTION_SIEGE: 'faction_siege',
  /** v100（AISLG-240）：城被势力吞下（detail = { cityId, cityName, x, y, faction, mainCityId, wildernessLost, reportId }；原主人收到，分城名额自动腾出） */
  FACTION_CITY_LOST: 'faction_city_lost',
  /** v101（AISLG-241）：打老巢的一场战斗（detail = { faction, campNo, campsTotal, campsRemaining, killedPower, reward, reportId, destroyed, outcome = won / lost }） */
  FACTION_LAIR_BATTLE: 'faction_lair_battle',
  /** v101（AISLG-241）：灭亡奖励到账（detail = { faction, rank, power, tier, reward }） */
  FACTION_LAIR_REWARD: 'faction_lair_reward',
  /** v101（AISLG-241）：这家势力被攻破（最后一击的玩家收到，detail = { faction, factionName, leader, heroName, convertedCities, rewardedPlayers }） */
  FACTION_LAIR_DESTROYED: 'faction_lair_destroyed',
  /** v73（AISLG-193）：开始打造城防器械（detail = { kind, count, cost, dueAt }） */
  DEFENSE_CRAFT_STARTED: 'defense_craft_started',
  /** v73：打造进入排队（detail = { kind, count, cost }） */
  DEFENSE_CRAFT_QUEUED: 'defense_craft_queued',
  /** v73：打造完成入库（detail = { kind, count, stock, cap }） */
  DEFENSE_CRAFT_COMPLETED: 'defense_craft_completed',
  /** v73：打造被取消（detail = { kind, count, refund }） */
  DEFENSE_CRAFT_CANCELLED: 'defense_craft_cancelled',
  /** v74（AISLG-194）：协防部队入驻盟友城（detail = { assistId, hostCityId, hostCityName, hostUsername, troops }） */
  ASSIST_ARRIVED: 'assist_arrived',
  /** v74：协防部队离开盟友城返程（detail = { assistId, hostCityId, cause, troops, returning }；cause = recall / expel / ally_left / city_discarded / wiped；wiped 时 troops 为空、returning 为 null，没有返程行军） */
  ASSIST_RETURNED: 'assist_returned',
  /** v75（AISLG-198）：报名剧本战场（detail = { eventId, camp }） */
  BATTLEFIELD_SIGNED_UP: 'battlefield_signed_up',
  /** v75：带部队入场（detail = { eventId, camp, troops, population }） */
  BATTLEFIELD_ENTERED: 'battlefield_entered',
  /** v75：战场结算奖励入账（detail = { eventId, camp, outcome, merit, rank, reward }） */
  BATTLEFIELD_REWARD: 'battlefield_reward',
  /** v75：战场商店兑换（detail = { eventId, item, cost, reward }） */
  BATTLEFIELD_SHOP: 'battlefield_shop',
  /** v80（AISLG-199）：赤壁据点技能（detail = { eventId, skill: fire|chain, strongholdId, cost, ... }） */
  BATTLEFIELD_SKILL: 'battlefield_skill',
  /** v78（AISLG-196）：交易所挂单 / 成交 / 撤单 / 过期（detail 见各接口） */
  MARKET_ORDER_CREATED: 'market_order_created',
  MARKET_ORDER_FILLED: 'market_order_filled',
  MARKET_ORDER_CANCELLED: 'market_order_cancelled',
  MARKET_ORDER_EXPIRED: 'market_order_expired',
  MARKET_TRADE: 'market_trade',
  /** v97（AISLG-232）：野地设施（望楼）建成 / 升级完成（detail = { x, y, kind: 'watchtower', level }） */
  FACILITY_COMPLETED: 'facility_completed',
  /** v97（AISLG-232）：野地设施毁掉（detail = { x, y, kind, level, cause }；cause = conquest 野地被抢 / city_lost 所属城易主或被放弃 / recall 主动放弃 / reset 重置账号） */
  FACILITY_LOST: 'facility_lost',
  AGENT_CONNECTED: 'agent_connected',
  AGENT_DISCONNECTED: 'agent_disconnected',
} as const;

export type EventType = (typeof EventType)[keyof typeof EventType];

/** 建造状态视图（推送与查询共用同一结构） */
export interface BuildView {
  id: string;
  /** 所属城池（v24，AISLG-58）：主城或分城；多城时客户端据此区分推送属于哪座城 */
  cityId: string;
  kind: BuildingKind;
  /** v4 起含 'queued'：排队中（排在在建之后，dueAt 为 null）；v7 起含 'cancelled'：被取消（退出队列，保留为历史） */
  status: 'building' | 'queued' | 'completed' | 'cancelled';
  /** 目标等级（v5）：建造恒为 1，升级为当前等级 + 1；连续升级（v22）为「当前推进中的目标等级」 */
  level: number;
  /** 连续升级的目标等级（v22，AISLG-43）：UPGRADE toLevel 生效时为整链终点（level .. toLevel 逐级推进）；
   *  单级升级与建造为 null */
  toLevel: number | null;
  /** 发起原始指令的连接声明的登录类型 */
  initiator: InitiatorRole;
  startedAt: string;
  /** 预计到期时间；排队中（queued）为 null */
  dueAt: string | null;
  completedAt: string | null;
}


export interface CityView {
  id: string;
  name: string;
  /** 城池数字等级（v7；提升条件与作用待设计，当前恒为 1） */
  level: number;
  /** 城池称号（v76，AISLG-197）：按官府等级 1–4 城池 / 5–9 县城 / 10–14 郡城 / 15–19 州城 / 20+ 都城（分城最高州城） */
  title: string;
  /** 账号爵位（v76，AISLG-197）：{ index（0 = 平民）, name } */
  nobility: { index: number; name: string };
  resources: Resources;
  /** 按建筑类型统计的已建数量（v3 新增；v5 单实例规则下为 0 或 1）。
   *  v87（AISLG-217）：分城不含 tavern / academy 两个键（酒馆与书院只在主城建造） */
  buildings: Partial<BuildingCounts>;
  /** 各建筑类型的当前等级（v5 新增；0 = 未建造，产量按等级 × 每级速率计算）。
   *  v87（AISLG-217）：分城不含 tavern / academy 两个键 */
  levels: Partial<BuildingCounts>;
  /** 各建筑「下一步动作」成本（v6 新增）：build=建造（未建时），upgrade=升级（已建未满级时），null=不可用。
   *  v87（AISLG-217）：分城不含 tavern / academy 两个键 */
  costs: Partial<Record<BuildingKind, KindActionCosts>>;
  /** 各建筑的等级上限（v63 新增）：普通为 20；占有对应名城时其主题建筑为 25（见 CityView.famousEffect 与 famousName） */
  levelMax: Record<BuildingKind, number>;
  /** 兼容字段：已建成的农场数量（= buildings.farm；v2 及以前的客户端使用） */
  farms: number;
  /** 当前小时产量，按资源归集（v3 新增；v7 起含官府产金；离线期间照常累积，读取时结算） */
  production: ProductionRates;
  /** 人口现状（v7 新增）：上限来自民房，随时间增长，征兵时消耗 */
  population: PopulationView;
  /** 储量上限（v7 新增，v8 规则确认）：四资源各自 = 10000 + 基础小时产量 × 100，金币固定 100 万；达到上限后停止产出增长 */
  storage: StorageCaps;
  /** 城内驻军，按兵种统计（v11 新增；征兵完成时入城） */
  army: ArmyCounts;
  /** 伤兵营（v85，AISLG-212）：战斗中己方损失 20% 进的池子，可花征兵资源 50% 治好回城内驻军（RESTORE_TROOPS pool=wounded）；72 小时不治死亡 */
  wounded: TroopPoolView;
  /** 俘虏营（v85，AISLG-212）：战胜后从败方损失抓的 10%（仅基础七兵种），招降花 60% 且扣人口（pool=captive）或免费释放（RELEASE_TROOPS）；72 小时后自动释放 */
  captives: TroopPoolView;
  /** 逃兵营（v85，AISLG-212）：断粮兵变每小时减少的 10% 驻军进池，断粮结束后花 50% 劝回（pool=deserter）；24 小时后消失；断粮中不能劝回（CITY_STARVING） */
  deserters: TroopPoolView;
  /** 全军小时耗粮（v14 新增，v180 AISLG-412 统一减半）：城内驻军 0.5 倍 + 行军/野地驻军/协防/集结 1 倍（仍是城内的 2 倍）；production.food 为毛产量，净粮 = production.food − 本值；粮食扣到 0 为止（v34 起断粮每小时城内驻军各兵种减 10%） */
  armyFoodUsePerHour: number;
  /** 是否有敌情（v84，AISLG-209）：本城或其名下野地正有行军在途指向，或有未结的 NPC 来袭。
   *  为 true 时 DISBAND_TROOPS 返回 CITY_IN_BATTLE（界面据此置灰遣散按钮） */
  inBattle: boolean;
  /** 全局时间缩放（v20 新增，AISLG-38）：当前部署 time_scale——文档时长基准 ÷ 本值 = 实际耗时
   *  （钳 1 秒），速率基准 × 本值；客户端本地折算时长（如掠夺冷却剩余）时用本值，勿按文档数值硬算 */
  timeScale: number;
  /** 主城免战截止（v22 新增，AISLG-40 方案 A）：主城被 NPC 攻破后 2×袭击间隔内不再入袭击
   *  目标池（随 timeScale 缩放）；从未被攻破为 null。到期自动回到目标池，无事件。
   *  v38（AISLG-122）起被玩家掠夺攻破后同样写入（4 小时基准随缩放）；v158 玩家占领攻破分城未易主时按官府分档 */
  truceUntil: string | null;
  itemTruceUntil?: string | null;
  itemTruceNextAt?: string | null;
  /** 单城丰收令生效截止时刻（v171，AISLG-364；ISO 8601；null = 未生效） */
  harvestOrderUntil?: string | null;
  /** 新手保护截止（v38，AISLG-122，账号级）：注册后 3 天或任一城官府到 5 级先到为准；期内别人
   *  不能侦察 / 攻击他，他自己侦察 / 攻击其他玩家即失效（打野地 / NPC 不失效）。已出保为 null */
  newbieUntil: string | null;
  /** 主动免战截止（v38，AISLG-122，账号级）：TRUCE 开启后 12 小时基准随缩放；开着时别人打不了
   *  他、他也不能出兵打玩家（打野地 / NPC 不受影响）。未开启为 null */
  shieldUntil: string | null;
  /** 下一次可开启主动免战的时刻（v38，AISLG-122；每周一次，ISO 8601）；当前可开启为 null */
  shieldNextAt: string | null;
  /** 分城城防值（v40，AISLG-124；0..100，随免战后回涨惰性结算；主城为 null——永不被占领） */
  durability: number | null;
  /** 名城名（v24 AISLG-56）：占领名城得到的分城带名；普通城为 null */
  famousName: string | null;
  /** 固定城编号（AISLG-337）：本城位于固定城坐标时有值；普通城为 null */
  fixedCityId: number | null;
  /** 本城军营可招募的专属兵种（AISLG-337）：由固定城编号映射（兼容存量旧名城），无专属兵为 null */
  eliteTroop: TroopKind | null;
  /** 名城任期到期时刻（v111，AISLG-259，ISO 8601）：名城的分城才有值，到期该城重归无主；普通城为 null */
  famousExpiresAt: string | null;
  /** 该城的独占产量加成百分数（v24 AISLG-56：名城分城 +20%，已计入 production）；普通城为 0 */
  productionBonusPercent: number;
  /** 洛阳之主联盟的全员产量加成（v79，AISLG-200；0 或 5，已计入 production） */
  luoyangBonusPercent: number;
  /** 名城独有效果（v62，AISLG-166）：只有占领者享受，效果跟着城走；普通城为 null。守城 / 箭塔 / 仓库 / 行军 / 野地产出的口径见 FamousEffectView */
  famousEffect: FamousEffectView | null;
  /** 城守（v36，AISLG-115）：该城任命的武将（ASSIGN_HERO 任命 / 撤任）；未任为 null。
   *  产量加成已计入 production（四资源非金，智力 × 0.1% 封顶 5%）；守城战另享攻防加成 */
  guard: {
    heroId: string;
    name: string;
    famous: boolean;
    lead: number;
    force: number;
    wit: number;
    level: number;
    /** 产量加成（百分数） */
    bonusPercent: number;
  } | null;
  /** 征兵队列（v11 新增）：第 1 项为征募中（dueAt 非空），其余为排队（dueAt 为 null）；已取消条目不在其中 */
  recruitQueue: RecruitView[];
  /** 城墙守城防御加成（v11 新增，占位 = 城墙等级 × 5，百分数数值；战斗结算上线后由其消费） */
  defenseBonus: number;
  /** 预计断粮时间（v34 AISLG-107；ISO 8601）：按当前粮食与净产量（粮毛产量 − 全军耗粮）推算；已断粮 = 当前时刻；
   *  净产量不为负（不会断粮）为 null。距断粮不足 1 小时（缩放后）会推送一次 PUSH_STARVATION_STATE 预警 */
  starveAt: string | null;
  /** 下一次断粮哗变的时刻（v34）：已断粮（粮食 0 且净产量为负）时有值——到点本城城内驻军每兵种减 10%；否则 null */
  mutinyNextAt: string | null;
  /** 在外部队数与上限（v30，AISLG-80）：count = 本城行军中 + 返程中 + 驻守野地的部队数（不计城内驻军），
   *  count ≥ limit 时新出征 / 侦察被拒（DEPLOY_LIMIT），已在外的部队不受影响。
   *  v117（AISLG-269）：limit 改为按 min(校场等级, 官府等级) 计；
   *  v130（AISLG-297）：limit 扩大 5 倍，即 max(1, min(校场等级, 官府等级)) × 5（未建按 5，满级 20 为 100）；
   *  paradeLevel = 校场实际等级，governmentCapped = 是否被官府压住（校场等级 > 官府等级） */
  deploy: { count: number; limit: number; paradeLevel: number; governmentCapped: boolean };
  /** 箭塔数值（v30，AISLG-82）：本城守城战中每回合固定伤害与射程；未建箭塔为 null */
  tower: { damage: number; range: number } | null;
  /** 账号科技等级（v27 AISLG-77；全账号共享，已计入 production / storage / defenseBonus，客户端据此折算负重与行军预估） */
  techs: TechLevels;
  /** 本城进行中的行军（v12 新增；到达与返程由服务端结算并推送 / 事件记录） */
  marches: MarchView[];
  /** 本城占领的野地（v12 新增；含占领加成与驻军采集速率，production 已计入两者） */
  territory: TerritoryView[];
  /** 城防器械（v73，AISLG-193）：库存、上限（城墙等级 × 60）与打造队列 */
  defenses: DefenseStockView;
  /** 协防（v74，AISLG-194）：驻扎在本城的盟友部队（城主视图；列出谁在协防、带了多少兵） */
  assistIn: AssistView[];
  /** 本城派出、正在盟友城里驻扎的部队（派出方视图，可召回）；占用校场出征名额 */
  assistOut: AssistOutView[];
  /** 本城可接收的协防部队上限（当前 5 支；洛阳 10 支留待洛阳争夺需求） */
  assistCap: number;
  /** 建造队列（v4 新增）：第 1 项为在建（无在建时为空数组），其余为排队，按入队顺序 */
  queue: BuildView[];
  /** 兼容字段：当前在建建筑（= queue[0]，仅当其 status 为 building；无在建为 null） */
  building: BuildView | null;
  /** 生效中的计谋效果（v86，AISLG-211）：deception 为本城欺敌（倍数只对城主自己可见，别人只能经侦察拿到换算后的情报）；
   *  ambushedUntil 十面埋伏锁城截止（出兵类操作被拒）；lootFire 仓库防掠保护降低 */
  stratagems: import('./protocol-stratagem').CityStratagemView;
}

export interface EventView {
  id: number;
  type: EventType;
  initiator: InitiatorRole | null;
  cityId: string | null;
  buildId: string | null;
  detail: Record<string, unknown>;
  createdAt: string;
}
