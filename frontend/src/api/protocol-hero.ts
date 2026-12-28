// 武将协议的类型镜像（v36，AISLG-114/115/116）。唯一事实来源是 backend/common/src/protocol-hero.ts；
// protocol.ts 原名再导出。数值规则（加成 / 上限 / 俸禄）由服务端权威结算，前端只做展示。

import type { InitiatorRole } from './protocol';
import type { HeroSpecialty, UniqueSkillView } from './protocol-combat';

/** 历练档位（v54，AISLG-144）：1 / 2 / 3 = 1 / 4 / 12 小时基准 */
export type TrainingTier = 1 | 2 | 3;

/** 历练中的武将（v54）：档位 / 结束时刻 / 到点经验 */
export interface HeroTrainingView {
  tier: TrainingTier;
  endsAt: string;
  exp: number;
}

/** 一名武将的视图（GET_HEROES / 推送共用） */
export interface HeroView {
  specialty: HeroSpecialty | null;
  specialtyBonus?: { atkPercent: number; defPercent: number; siegeOnly: boolean } | null;
  /** 专属特技（v120，AISLG-272；v158）：只有 8 名唯一名将有值，在野名将与普通将为 null */
  uniqueSkill?: UniqueSkillView | null;
  id: string;
  name: string;
  /** 名将（从 PvE 获得；普通将 false。37 名在野名将每账号各一份） */
  famous: boolean;
  lead: number;
  force: number;
  wit: number;
  level: number;
  exp: number;
  /** 升到下一级还需要的经验（满级为 0） */
  expNext: number;
  /** 未分配的自由点数（v54） */
  freePoints: number;
  /** 俸禄（金币 / 小时，已按当前全局时间缩放折算） */
  salaryPerHour: number;
  /** 欠饷中（不能出征；俸禄扣款成功后自动恢复） */
  arrears: boolean;
  /** 重伤恢复时刻（ISO 8601；null = 健康） */
  woundedUntil: string | null;
  /** 历练中（v54）：null = 不在历练 */
  training: HeroTrainingView | null;
  /** 正在城守的城（cities.guard_hero_id 指向本武将的城）；null = 未任城守 */
  guardCityId: string | null;
  /** 正在随行的行军 id（marches.status='marching' 且 hero_id 指向本武将）；null = 在家 */
  marchingMarchId: string | null;
  /** 满编（不摊薄）时的带兵加成；实际生效随部队规模按统率摊薄（见 heroBattleBonus） */
  bonus: { atkPercent: number; defPercent: number; leadCap: number };
  /** 城守产量加成（百分数，四资源非金；未任城守也按当前智力给出可预期值） */
  guardProductionPercent: number;
  /** 今日剩余次数（v54）：赏赐 / 洗点 */
  dailyLeft: { gift: number; reset: number };
  /** 忠诚度 0..100（v94，AISLG-228；v158）：只有 37 位在野名将有，其余为 null；30 及以下标红 */
  loyalty: number | null;
  /** 被俘囚禁（v94）：截止时刻与赎金；未被俘为 null */
  captive: { capturedUntil: string; ransomGold: number } | null;
}

/** 在野名将的结交进度（v54） */
export interface FriendshipView {
  heroName: string;
  /** 好感 0..100 */
  favor: number;
  /** 今日还能结交的次数 */
  todayLeft: number;
  /** 下一次结交的金币花费 */
  cost: number;
  /** 已被他人招揽（作废） */
  lost: boolean;
}

/** 酒馆候选武将视图 */
export interface HeroCandidateView {
  id: string;
  name: string;
  lead: number;
  force: number;
  wit: number;
  /** 招募费（金币，从该酒馆所在城扣除） */
  cost: number;
  /** 本批候选刷新时刻（ISO 8601；下一批 = 此时刻 + 4 小时基准 ÷ 时间缩放） */
  refreshedAt: string;
}

/** 当季待领取名将资格（v172 AISLG-365）：满 3 名时保留，不占已持有数量；换季清空 */
export interface FamousPendingClaimView {
  id: string;
  heroName: string;
  source: string;
  sourceLabel: string;
  awardedAt: string;
  expiresAt: string;
  seasonId: number;
  uniqueSkill?: UniqueSkillView | null;
  canClaim: boolean;
}

/** 名将归属视图（GET_HEROES 一并返回，公开信息；v104 AISLG-245 / v158：37 名在野名将按人数展示） */
export interface FamousClaimView {
  name: string;
  /** 来源的人读描述，如「黄巾老巢首杀」 */
  sourceLabel: string;
  /** 当前主人用户名：只对黄巾 / 势力首领（全服唯一）有意义；37 名在野名将恒为 null */
  ownerUsername: string | null;
  /** 全服拥有该名将的账号数（在野名将可多人各有一份；0 = 还没人获得；其余 8 名为 0 或 1） */
  ownerCount: number;
  /** 最早一次获得时刻；未被获得为 null */
  grantedAt: string | null;
  /** 在野名将的落位野地（坐标与等级）：还没人获得（ownerCount 为 0）时为 null，有人获得后给出落位；黄巾 / 首领恒为 null */
  wildAt: { x: number; y: number; level: number } | null;
  /** 专属特技（v120，AISLG-272；v158）：8 名唯一名将有值（显示特技名），在野名将永远为 null */
  uniqueSkill?: UniqueSkillView | null;
}

/** GET_HEROES（op 49）请求：可选 cityId（缺省主城），指定看哪座城的酒馆候选 */
export interface GetHeroesRequestData {
  cityId?: string;
}

export interface HeroStateView {
  /** 查询城（酒馆候选视角） */
  cityId: string;
  /** 查询城的酒馆等级（0 = 未建） */
  tavernLevel: number;
  /** 账号所有城中酒馆的最高等级（决定普通将上限） */
  maxTavernLevel: number;
  /** 普将将上限 = ⌈最高酒馆等级 ÷ 2⌉ + 1；名将另算（famousCap） */
  normalCap: number;
  /** 普通将当前数量 */
  normalCount: number;
  /** 名将上限（固定 3，不占普通将上限） */
  famousCap: number;
  /** 名将当前数量 */
  famousCount: number;
  /** 当季待领取名将数量（v172，AISLG-365；不占 famousCount） */
  pendingCount: number;
  /** 当季待领取名将资格（按获奖时间升序，玩家自选领取顺序） */
  pendingClaims: FamousPendingClaimView[];
  /** 本账号全部武将 */
  heroes: HeroView[];
  /** 该城酒馆当前候选（酒馆未建为空数组） */
  candidates: HeroCandidateView[];
  /** 全部名将的归属（含未获得） */
  famousClaims: FamousClaimView[];
  /** 结交进度（v54，在野名将） */
  friendships: FriendshipView[];
  /** 结交资格：打赢过其野地守军、且尚未被获得的在野名将名（v54） */
  unlocks: string[];
  /** 同时结交上限（v54） */
  friendshipCap: number;
}

export type GetHeroesResponseData = HeroStateView;

/** ALLOCATE_HERO_POINTS（op 77）请求 / RESET_HERO_POINTS（op 78）/ TRAIN_HERO（op 79）/ GIFT_HERO（op 80）（v54） */
export interface AllocateHeroPointsRequestData {
  heroId: string;
  lead?: number;
  force?: number;
  wit?: number;
}

export interface TrainHeroRequestData {
  heroId: string;
  tier: TrainingTier;
}

/** BEFRIEND_HERO（op 81）/ RECRUIT_FAMOUS_HERO（op 82）请求（v54） */
export interface BefriendHeroRequestData {
  heroName: string;
}

export interface BefriendHeroResponseData {
  friendship: FriendshipView;
}

export interface HeroOnlyResponseData {
  hero: HeroView;
}

/** RECRUIT_HERO（op 50）请求：从某座城的酒馆候选中招募一名武将 */
export interface RecruitHeroRequestData {
  candidateId: string;
}

export interface RecruitHeroResponseData {
  hero: HeroView;
  /** 招募后该城剩余候选（同批其他候选保留） */
  candidates: HeroCandidateView[];
}

/** DISMISS_HERO（op 51）请求：解雇武将（直接消失；名将解雇后回到可获得状态） */
export interface DismissHeroRequestData {
  heroId: string;
}

export interface DismissHeroResponseData {
  heroId: string;
}

/** ASSIGN_HERO（op 52）请求：任命 / 撤换城守（heroId=null 撤任） */
export interface AssignHeroRequestData {
  /** 可选：目标城（缺省当前会话城）；每城至多一名城守，一名武将至多守一城 */
  cityId?: string;
  /** 武将 id；null 或缺省 = 撤任 */
  heroId?: string | null;
}

export interface AssignHeroResponseData {
  cityId: string;
  /** 任命后的城守（撤任为 null） */
  guard: HeroView | null;
}

/** PUSH_HERO_STATE（op 2016）推送载荷：账号全部在线连接收到（含 Agent） */
export interface HeroStatePushData {
  reason:
    | 'recruited'        // 招募成功
    | 'dismissed'        // 解雇
    | 'guard_changed'    // 城守任命 / 撤任
    | 'arrears'          // 欠饷开始
    | 'salary_paid'      // 欠饷恢复（扣款成功）
    | 'wounded'          // 带队战败重伤
    | 'exp_gained'       // 战斗获得经验 / 升级
    | 'granted'          // 获得名将（全服另有播报）
    | 'grant_pending'    // 名将满员，奖励转为当季待领取资格（v172，无全服播报）
    | 'training_started' // 开始历练（v54）
    | 'training_done'    // 历练结束，经验已到账（v54）
    | 'training_cancelled' // 历练被取消，武将回城、不给经验（v71，AISLG-190）
    | 'points_changed'   // 加点 / 洗点（v54）
    | 'gifted'           // 赏赐（v54）
    | 'friendship_changed' // 结交进度（v54）
    | 'loyalty_changed'   // 忠诚度变化（v94）
    | 'captured'          // 名将被俘（v94）
    | 'ransomed'          // 名将被赎回（v94）
    | 'left';             // 名将下野（v94）
  heroId?: string;
  /** v172：grant_pending 时的名将名与待领取资格 id */
  heroName?: string;
  pendingId?: string;
  /** v172：领取待领资格成功时标记来源 */
  fromPending?: boolean;
  /** exp_gained 时的经验与升级信息 */
  exp?: { gained: number; level: number; leveledTo: number | null };
  initiator?: InitiatorRole;
}

/** 城守视图（CityView.guard，v36 AISLG-115）：本城任命的武将；产量加成已计入 production */
export interface CityGuardView {
  heroId: string;
  name: string;
  famous: boolean;
  lead: number;
  force: number;
  wit: number;
  level: number;
  /** 产量加成（百分数） */
  bonusPercent: number;
}

/** 战报一方的随队 / 城守武将（v36 AISLG-114/115；未配将为 null / 缺省） */
export interface BattleHeroView {
  specialty?: HeroSpecialty | null;
  specialtyScale?: number;
  /** 专属特技的条件部分本场是否触发（v120，AISLG-272；旧战报缺省按 false） */
  uniqueSkillTriggered?: boolean;
  name: string;
  lead: number;
  force: number;
  wit: number;
  /** 全军攻击加成（百分数；已含统率摊薄与 20% 封顶，随部队规模生效） */
  atkPercent: number;
  /** 全军受到伤害减免（百分数；同上） */
  defPercent: number;
}

/** march_completed 事件 detail.heroExp：带队 / 城守武将本场获得的经验与升级（v36 AISLG-116） */
export interface HeroExpDetail {
  heroId: string;
  heroName: string;
  expGained: number;
  /** 本场升到的等级（没升为 null） */
  leveledTo: number | null;
  /** 带队战败重伤的恢复时刻（健康为 null） */
  woundedUntil: string | null;
}


/** CLAIM_PENDING_HERO（op 179，v172 AISLG-365）请求 / 响应 */
export interface ClaimPendingHeroRequestData {
  heroName: string;
}

export interface ClaimPendingHeroResponseData {
  hero: HeroView;
  pendingCount: number;
}
