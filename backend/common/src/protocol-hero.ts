// 武将协议的类型与视图（v36，AISLG-114/115/116；从 protocol.ts 拆出以控制单文件行数）。
// 武将规则与数值见 common/src/hero.ts，数据库存取见 common/src/hero-db.ts。

import type { InitiatorRole } from './protocol';
import type { HeroAttrs } from './hero';
import type { TrainingTier } from './hero-growth';
import type { HeroSpecialty } from './hero-specialty';
import type { UniqueSkillView } from './hero-unique-skill';

/** 历练中的武将（v54）：档位 / 结束时刻（ISO 8601）/ 到点获得的经验；未历练为 null */
export interface HeroTrainingView {
  tier: TrainingTier;
  endsAt: string;
  exp: number;
}

/** 被俘中的武将（v94，AISLG-228）：囚禁截止时刻与赎金（2000 × 等级，从主人主城扣）；未被俘为 null */
export interface HeroCaptiveView {
  capturedUntil: string;
  ransomGold: number;
}

/** 一名武将的视图（GET_HEROES / 推送共用） */
export interface HeroView {
  /** Random and immutable on ordinary recruitment; famous and legacy heroes have null. */
  specialty: HeroSpecialty | null;
  specialtyBonus: { atkPercent: number; defPercent: number; siegeOnly: boolean } | null;
  /** 专属特技（v120，AISLG-272；v158）：只有 8 名唯一名将（黄巾 3 / 势力首领 5）有值，
   *  37 名在野名将与普通将都是 null。常驻部分只对 troops 里的兵种生效、按统率摊薄（竞技场 / 将星塔满额），
   *  condition 部分要满足条件（战斗对象是势力老巢 / 势力城 / 围城军 / 黄巾）才生效、对全军加成 */
  uniqueSkill: UniqueSkillView | null;
  id: string;
  name: string;
  /** 名将（从 PvE 获得；普通将 false。v104 AISLG-245 / v158：37 名在野名将每个账号各能有一份，同期全服可有多份） */
  famous: boolean;
  lead: number;
  force: number;
  wit: number;
  level: number;
  exp: number;
  /** 升到下一级还需要的经验（满级为 0） */
  expNext: number;
  /** 未分配的自由点数（升级获得，手动分到统率 / 武力 / 智力；v54） */
  freePoints: number;
  /** 俸禄（金币 / 小时，已按当前全局时间缩放折算） */
  salaryPerHour: number;
  /** 欠饷中（不能出征；俸禄扣款成功后自动恢复） */
  arrears: boolean;
  /** 重伤恢复时刻（ISO 8601；null = 健康） */
  woundedUntil: string | null;
  /** 历练中（v54）：档位、结束时刻与到点经验；未历练为 null（历练中不能带兵 / 城守 / 加点 / 洗点 / 解雇） */
  training: HeroTrainingView | null;
  /** 正在城守的城（cities.guard_hero_id 指向本武将的城）；null = 未任城守 */
  guardCityId: string | null;
  /** 正在随行的行军 id（marches.status='marching' 且 hero_id 指向本武将）；null = 在家 */
  marchingMarchId: string | null;
  /** 满编（不摊薄）时的带兵加成；实际生效随部队规模按统率摊薄（见 heroBattleBonus） */
  bonus: { atkPercent: number; defPercent: number; leadCap: number };
  /** 城守产量加成（百分数，四资源非金；未任城守也按当前智力给出可预期值） */
  guardProductionPercent: number;
  /** 今日剩余次数（游戏日重置，v54）：赏赐 / 洗点 */
  dailyLeft: { gift: number; reset: number };
  /** 忠诚度 0..100（v94，AISLG-228；v158）：只有 37 位在野名将有，其余为 null；30 及以下界面标红 */
  loyalty: number | null;
  /** 被俘囚禁（v94，AISLG-228）：未被俘为 null；被俘时不能出征 / 任城守 / 历练 / 赏赐 / 解雇 / 加点 / 洗点 */
  captive: HeroCaptiveView | null;
}

/** 一名在野名将的结交进度（v54，只列本账号结交过或拥有结交资格的名将） */
export interface FriendshipView {
  heroName: string;
  /** 好感度 0..100，满 100 可招揽 */
  favor: number;
  /** 本游戏日还能结交的次数 */
  todayLeft: number;
  /** 下一次结交的金币花费（= 500 × 野地等级） */
  cost: number;
  /** 作废：本账号已拥有该名将，好感不再有用（不计入同时结交上限）。v104（AISLG-245）起只看本账号——
   *  别的账号招走同一名将不再让本账号的进度作废 */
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

/** 当季待领取名将资格（v172，AISLG-365）：满 3 名时保留，不占已持有数量；换季清空 */
export interface FamousPendingClaimView {
  id: string;
  heroName: string;
  /** 稳定来源标识（如 faction:heishan / yt_boss / yt_rank:1） */
  source: string;
  /** 来源人读描述 */
  sourceLabel: string;
  /** 获奖时刻（ISO 8601） */
  awardedAt: string;
  /** 有效期（当前赛季结束时刻，ISO 8601；过季不能领取） */
  expiresAt: string;
  seasonId: number;
  uniqueSkill: UniqueSkillView | null;
  /** 当前是否可领取（名将数量 < 3） */
  canClaim: boolean;
}

/** 名将归属视图（GET_HEROES 一并返回，公开信息；v104 AISLG-245 / v158：37 名在野名将按人数展示，其余 8 名仍显示持有人） */
export interface FamousClaimView {
  name: string;
  /** 来源的人读描述，如「黄巾老巢首杀」 */
  sourceLabel: string;
  /** 专属特技（v120，AISLG-272；v158）：8 名唯一名将有值（结构同 HeroView.uniqueSkill，界面上显示特技名），
   *  37 名在野名将永远是 null */
  uniqueSkill: UniqueSkillView | null;
  /** 当前主人用户名：只对黄巾 3 / 势力首领 5（全服唯一）有意义；null = 尚未被获得。
   *  v104 / v158 起 37 名在野名将恒为 null（不再显示单一持有人），看 ownerCount */
  ownerUsername: string | null;
  /** 全服拥有该名将的账号数（v104，AISLG-245）：在野名将可多人各有一份，0 = 还没人获得；
   *  黄巾 / 首领最多 1（0 或 1） */
  ownerCount: number;
  /** 最早一次获得时刻；未被获得为 null */
  grantedAt: string | null;
  /** 在野名将的落位野地（坐标与等级）：还没人获得（ownerCount 为 0）时为 null，不泄露藏身位置；
   *  有人获得后给出落位并保留。黄巾 / 首领恒为 null */
  wildAt: { x: number; y: number; level: number } | null;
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
  /** 全部名将的归属（含未获得；在野名将给全服拥有人数 ownerCount） */
  famousClaims: FamousClaimView[];
  /** 结交进度（v54）：本账号结交过的在野名将 */
  friendships: FriendshipView[];
  /** 结交资格（v54）：打赢过其所在野地守军、且本账号还没拥有的在野名将名（v104 起按账号判） */
  unlocks: string[];
  /** 同时结交上限（v54，固定 2） */
  friendshipCap: number;
}

export type GetHeroesResponseData = HeroStateView;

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
    | 'friendship_changed' // 结交进度变化（v54）
    | 'loyalty_changed'    // 忠诚度变化（v94，AISLG-228：自然下降 / 欠饷；赏赐 +10 走 gifted）
    | 'captured'           // 名将被俘（v94，AISLG-228；主人与胜方各一条）
    | 'ransomed'           // 名将被赎回（v94，AISLG-228）
    | 'left';              // 名将下野（v94，AISLG-228；忠诚度为 0 或被俘超时）
  heroId?: string;
  /** v172：grant_pending 时的名将名与待领取资格 id */
  heroName?: string;
  pendingId?: string;
  /** exp_gained 时的经验与升级信息 */
  exp?: { gained: number; level: number; leveledTo: number | null };
  initiator?: InitiatorRole;
}

// ---- 武将培养（v54，AISLG-144）：加点 / 洗点 / 历练 / 赏赐 / 结交 / 招揽 ----

/** ALLOCATE_HERO_POINTS（op 77）请求：把自由点数分到三项属性（各为非负整数，合计 ≥ 1） */
export interface AllocateHeroPointsRequestData {
  heroId: string;
  lead?: number;
  force?: number;
  wit?: number;
}

/** RESET_HERO_POINTS（op 78）请求：洗点，已分配的点数全部退回自由点数 */
export interface ResetHeroPointsRequestData {
  heroId: string;
}

/** TRAIN_HERO（op 79）请求：派武将历练（档位 1 / 2 / 3 = 1 / 4 / 12 小时基准） */
export interface TrainHeroRequestData {
  heroId: string;
  tier: TrainingTier;
}

/** GIFT_HERO（op 80）请求：赏赐武将（花金币加经验） */
export interface GiftHeroRequestData {
  heroId: string;
}

/** BEFRIEND_HERO（op 81）请求：结交一名在野名将（需先打赢其所在野地守军） */
export interface BefriendHeroRequestData {
  heroName: string;
}

export interface BefriendHeroResponseData {
  friendship: FriendshipView;
}

/** ALLOCATE_HERO_POINTS / RESET_HERO_POINTS / TRAIN_HERO / GIFT_HERO 的响应：变更后的武将视图 */
export interface HeroOnlyResponseData {
  hero: HeroView;
}

/** RECRUIT_FAMOUS_HERO（op 82）请求：好感满 100 后招揽在野名将 */
export interface RecruitFamousHeroRequestData {
  heroName: string;
}

export interface RecruitFamousHeroResponseData {
  hero: HeroView;
}


/** CLAIM_PENDING_HERO（op 179，v172，AISLG-365）请求：领取当季待领取名将 */
export interface ClaimPendingHeroRequestData {
  /** 待领取名将名（GET_HEROES 的 pendingClaims[].heroName） */
  heroName: string;
}

export interface ClaimPendingHeroResponseData {
  hero: HeroView;
  /** 领取后剩余的当季待领取数量 */
  pendingCount: number;
}
