// 武将协议的对外文档（v36，AISLG-114/115/116）：GET_HEROES / RECRUIT_HERO /
// DISMISS_HERO / ASSIGN_HERO / PUSH_HERO_STATE。数值直引 hero.ts 的真实常量。

import { Op } from './protocol';
import type { PushOpDoc, RequestOpDoc } from './protocol-doc';
import { STARTED_AT, CITY_ID, ACCOUNT_ID } from './protocol-doc-shared';
import {
  ALL_FAMOUS_HEROES,
  ATK_PERCENT_PER_FORCE,
  DEF_PERCENT_PER_WIT,
  FAMOUS_ATTR_MAX,
  FAMOUS_ATTR_MIN,
  FAMOUS_HERO_CAP,
  HERO_ATTR_MAX,
  HERO_ATTR_MIN,
  HERO_BONUS_CAP_PERCENT,
  HERO_LEVEL_MAX,
  LEAD_TROOPS_PER_POINT,
  RECRUIT_BASE_GOLD,
  RECRUIT_GOLD_PER_ATTR,
  SALARY_PER_LEVEL_FAMOUS,
  SALARY_PER_LEVEL_NORMAL,
  TAVERN_CANDIDATE_COUNT,
  TAVERN_REFRESH_HOURS,
  UNIQUE_FAMOUS_LEAD_MAX,
  UNIQUE_FAMOUS_LEAD_MIN,
  WOUND_HOURS,
  heroPointsPerLevel,
  expForNextLevel,
  famousSourceLabel,
  guardProductionPercent,
} from './hero';
import { BEFRIEND_ACTIVE_CAP } from './hero-wild';
import { WILD_FAMOUS_RULES_DESC } from './protocol-doc-ops-hero-growth';
import { SPECIALTY_RULES } from './hero-specialty';
import { UNIQUE_SKILLS, uniqueSkillViewOf } from './hero-unique-skill';

const UNIQUE_SKILL_TABLE = Object.entries(UNIQUE_SKILLS)
  .map(([hero, rule]) =>
    `${hero}·${rule.name}（${rule.nameEn}）: troops=${rule.troopGroup} ${rule.atkPercent}%/${rule.defPercent}%`
    + ` + condition=${rule.condition.kind}${rule.condition.target ? `(${rule.condition.target})` : ''}`
    + ` ${rule.condition.atkPercent}%/${rule.condition.defPercent}%`)
  .join('; ');

const UNIQUE_SKILL_DOC = `v120 (AISLG-272; updated in v158): The 8 server-wide unique famous heroes (3 Yellow Turban / 5 faction leaders) each have one exclusive unique skill; the 37 wild famous heroes (including the 8 heroes moved from famous cities in v158: 颜良/徐晃/吕布/马超/张飞/甘宁/黄忠/张郃) and all ordinary heroes have null. Structure: { key, name, nameEn, troopGroup (infantry|ranged|cavalry|siege|combat), troops, atkPercent, defPercent, siegeOnly, condition { kind: faction|any_faction|other_factions|yellow_turban_or_any_faction, target, atkPercent, defPercent } }. The standing part works exactly like an ordinary specialty: only the listed troops, diluted by command in world combat, full strength in arena and tower, siege group only in sieges. The condition part adds to ALL troops (also diluted by command) and only triggers when the battle target is a faction lair, a faction city, that faction's siege army (defending a city against it counts) or - for the three Yellow Turban heroes - a Yellow Turban camp or lair; it never triggers against players, ordinary NPC cities, famous cities, the arena or the star tower. Both parts add on top of the base attack/damage-reduction percentages and are not subject to the 20% cap. The skill follows the hero (capture or transfer keeps it). Table: ${UNIQUE_SKILL_TABLE}.`;

const SPECIALTY_DOC = `v59: New ordinary heroes receive one uniformly random, immutable specialty on successful recruitment. Candidates do not expose it before hiring. Famous and existing heroes have null and retain their original rules. Rules: ${JSON.stringify(SPECIALTY_RULES)}. Bonuses apply only to the listed troops, add to the original attack/damage-reduction percentages, and use the same command dilution in world combat. Arena and tower use full specialty bonuses. Siege-only specialties are inactive in arena and tower. No specialty selection or reroll operation exists.`;

const HERO_ID = '5b1f9a2c-0000-4000-8000-0000000000a1';
const CANDIDATE_ID = '6c2f9a2c-0000-4000-8000-0000000000b2';

const HERO_VIEW = {
  id: HERO_ID,
  name: '赵云长',
  famous: false,
  specialty: 'infantry',
  specialtyBonus: { atkPercent: SPECIALTY_RULES.infantry.atkPercent, defPercent: SPECIALTY_RULES.infantry.defPercent, siegeOnly: false },
  uniqueSkill: null,
  lead: 32,
  force: 28,
  wit: 15,
  level: 3,
  exp: 240,
  expNext: 60,
  freePoints: 6,
  salaryPerHour: 60,
  arrears: false,
  woundedUntil: null,
  training: null,
  guardCityId: null,
  marchingMarchId: null,
  bonus: { atkPercent: 8.4, defPercent: 4.5, leadCap: 640 },
  guardProductionPercent: 1.5,
  dailyLeft: { gift: 3, reset: 1 },
  loyalty: null,
  captive: null,
} as const;

const CANDIDATE_VIEW = {
  id: CANDIDATE_ID,
  name: '孙子龙',
  lead: 22,
  force: 30,
  wit: 11,
  cost: RECRUIT_BASE_GOLD + (22 + 30 + 11) * RECRUIT_GOLD_PER_ATTR,
  refreshedAt: STARTED_AT,
} as const;

const FAMOUS_CLAIM_VIEW = {
  name: '张角',
  sourceLabel: famousSourceLabel(ALL_FAMOUS_HEROES[0].source),
  ownerUsername: null,
  ownerCount: 0,
  grantedAt: null,
  wildAt: null,
  // v120（AISLG-272；v158）：8 名唯一名将显示专属特技名（37 名在野名将为 null）
  uniqueSkill: uniqueSkillViewOf('张角'),
} as const;

const HERO_RULES = `武将规则（数值均为占位）：**普通将**从酒馆招募，三项属性（统率 lead / 武力 force / 智力 wit）各 ${HERO_ATTR_MIN}–${HERO_ATTR_MAX} 随机；招募费 = ${RECRUIT_BASE_GOLD} + 三项合计 × ${RECRUIT_GOLD_PER_ATTR}（金币，从主城扣）。**名将**（三项各 ${FAMOUS_ATTR_MIN}–${FAMOUS_ATTR_MAX}；v120 / v158 起 8 名全服唯一的唯一名将统率 ${UNIQUE_FAMOUS_LEAD_MIN}–${UNIQUE_FAMOUS_LEAD_MAX}、武力与智力仍 ${FAMOUS_ATTR_MIN}–${FAMOUS_ATTR_MAX}）只从 PvE 获得：37 名在野名将每个账号各能有一份（v104，AISLG-245；v158 合入原名城 8 名，同账号同名唯一），黄巾 3 / 势力首领 5 仍全服唯一（见 famousClaims）。带兵加成：全军攻击 + 武力 × ${ATK_PERCENT_PER_FORCE}%、全军受到伤害 − 智力 × ${DEF_PERCENT_PER_WIT}%，各自封顶 ${HERO_BONUS_CAP_PERCENT}%；能吃到加成的兵数 = 统率 × ${LEAD_TROOPS_PER_POINT}，部队超出时按比例摊薄（统率是带大军的关键）。俸禄每小时从主城扣（普通将 ${SALARY_PER_LEVEL_NORMAL} × 等级、名将 ${SALARY_PER_LEVEL_FAMOUS} × 等级金币，随全局时间缩放），主城金币不够即「欠饷」（arrears=true，不能出征），扣款成功自动恢复。带队战败（攻方失败或全灭）武将重伤 ${WOUND_HOURS} 小时（随缩放），期间不能出征、不会死亡。经验（v36 AISLG-116）：带队参战（含城守守城）获得经验 = 本场歼灭敌军的参考战力，战败减半；升到 L+1 级需 100 × L²，每升一级获得自由点数（普通将 ${heroPointsPerLevel(false)}、名将 ${heroPointsPerLevel(true)}，由玩家分到三项属性，v54 起升级不再自动加属性），上限 ${HERO_LEVEL_MAX} 级——加成仍受 ${HERO_BONUS_CAP_PERCENT}% 封顶，高等级的主要收益是统率提高（带更多兵吃满加成）。${WILD_FAMOUS_RULES_DESC}`;

export const REQUEST_GET_HEROES: RequestOpDoc = {
  kind: 'request',
  name: 'GET_HEROES',
  title: '查询武将（账号武将 / 酒馆候选 / 名将归属，v36，AISLG-114/115/116）',
  preAuth: false,
  summary: `返回账号全部武将（含属性、等级 / 经验、自由点数、俸禄、欠饷 / 重伤 / 历练状态、占用关系、今日剩余次数）、当季待领取名将资格（pendingCount / pendingClaims，v172 AISLG-365：满 3 名发不下时保留的资格，不占已持有数量，换季清空）、当前（或指定）城酒馆的候选（v87 AISLG-217 起：酒馆只在主城建造、候选账号只有一份，固定为主城那座，每 ${TAVERN_REFRESH_HOURS} 小时基准随时间缩放刷新 ${TAVERN_CANDIDATE_COUNT} 名）、普通将 / 名将数量与上限、全部 ${ALL_FAMOUS_HEROES.length} 名名将的归属（famousClaims：37 名在野名将按全服拥有人数 ownerCount 展示、ownerUsername 恒为 null，还没人获得时 wildAt 为 null、被获得后才给出落位；黄巾 3 / 势力首领 5 仍显示单一持有人 ownerUsername；待领取资格在真正领取前不计入 ownerCount / ownerUsername），以及在野名将的结交进度（friendships）与结交资格（unlocks）。${HERO_RULES} 待领取（v172，AISLG-365）：满 3 名时全服唯一名将（黄巾 3 / 势力首领 5）的奖励转为当季待领取资格，独占保留全服唯一资格、不发全服播报、不占持有数量；腾出名额后用 CLAIM_PENDING_HERO 手动领取，换季清理不能跨季领取。`,
  requestFields: [
    { name: 'cityId', type: 'string', desc: '可选但已忽略（v87，AISLG-217）：候选账号只有一份、固定在主城，传什么 cityId 都不报错，结果相同。' },
  ],
  dataFields: [
    { name: 'heroes[].specialty', type: 'string | null', desc: SPECIALTY_DOC },
    { name: 'heroes[].specialtyBonus', type: 'object | null', desc: 'v59: Full-strength specialty percentages { atkPercent, defPercent, siegeOnly }; null for famous and legacy heroes. Apply only to the matching troops listed in specialty rules.' },
    { name: 'heroes[].uniqueSkill', type: 'object | null', desc: UNIQUE_SKILL_DOC },
    { name: 'cityId / tavernLevel', type: 'string / number', desc: '主城与其酒馆等级（0 = 未建；v87 起恒为主城）。' },
    { name: 'maxTavernLevel / normalCap / normalCount', type: 'number', desc: `主城的酒馆等级（v87 起只读主城）；普通将上限 = ⌈主城酒馆等级 ÷ 2⌉ + 1；当前普通将数量。` },
    { name: 'famousCap / famousCount', type: 'number', desc: `名将上限（固定 ${FAMOUS_HERO_CAP}，不占普通将上限）与当前数量。` },
    { name: 'pendingCount / pendingClaims[]', type: 'number / array', desc: `v172（AISLG-365）当季待领取名将数量与列表（按获奖时间升序，玩家自选领取顺序）：{ id, heroName, source 稳定来源标识, sourceLabel 来源人读描述, awardedAt 获奖时刻 ISO, expiresAt 有效期（本季结束时刻）ISO, seasonId, uniqueSkill 专属特技, canClaim 当前名将未满 3 名时为 true }。待领取不占 famousCount，换季清空、不能跨季领取；满员时 canClaim=false，腾出名额后手动 CLAIM_PENDING_HERO。` },
    { name: 'heroes', type: 'array', desc: `账号全部武将：{ id, name, famous, lead, force, wit, level, exp, expNext 距下一级, salaryPerHour 已随时间缩放, arrears 欠饷, woundedUntil 重伤恢复时刻或 null, guardCityId 正在城守的城或 null, marchingMarchId 正在随行的行军或 null, bonus { atkPercent, defPercent, leadCap }（满编口径）, guardProductionPercent 城守产量加成, loyalty 忠诚度 0..100（v94 / v158，只有 37 位在野名将有，其余为 null；30 及以下应标红提醒）, captive 被俘囚禁 { capturedUntil 截止时刻, ransomGold 赎金 } 或 null（v94；被俘时不能出征 / 任城守 / 历练 / 赏赐 / 解雇 / 加点 / 洗点 / 施计，可用 RANSOM_HERO 赎回） }。` },
    { name: 'candidates', type: 'array', desc: `主城酒馆当前候选（v87 起账号只有一份）：{ id, name, lead, force, wit, cost 招募费, refreshedAt 本批刷新时刻 }；主城酒馆未建为空数组。` },
    { name: 'famousClaims', type: 'array', desc: '全部名将归属（v104 AISLG-245；v158）：{ name, sourceLabel 来源人读描述, ownerUsername 当前主人用户名（只对黄巾 3 / 势力首领 5 有意义，37 名在野名将恒为 null）, ownerCount 全服拥有该名将的账号数（在野名将可多人各有一份，0 = 还没人获得；其余 8 名为 0 或 1）, grantedAt 最早一次获得时刻, wildAt 在野名将有人获得后的落位 { x, y, level }（还没人获得时为 null，不泄露藏身位置）, uniqueSkill 专属特技（v120 AISLG-272；v158：8 名唯一名将有值，结构同 heroes[].uniqueSkill；在野名将恒为 null）}。' },
    { name: 'friendships', type: 'array', desc: `结交进度（v54；v104 起作废只看本账号）：{ heroName, favor 好感 0–100, todayLeft 今日还能结交的次数, cost 下次结交花费, lost 本账号已拥有该名将（作废，别的账号招走不会让你作废）}。` },
    { name: 'unlocks', type: 'string[]', desc: '结交资格（v54；v104 起按账号）：打赢过其野地守军、且本账号还没拥有的在野名将名。' },
    { name: 'friendshipCap', type: 'number', desc: `同时结交上限（v54，固定 ${BEFRIEND_ACTIVE_CAP}）。` },
  ],
  errors: [],
  examples: [
    {
      caption: '查询武将与酒馆候选',
      request: { op: Op.GET_HEROES, seq: 21, data: {} },
      responses: [
        {
          op: Op.GET_HEROES,
          seq: 21,
          ok: true,
          data: {
            cityId: CITY_ID,
            tavernLevel: 2,
            maxTavernLevel: 2,
            normalCap: 2,
            normalCount: 1,
            famousCap: FAMOUS_HERO_CAP,
            famousCount: 0,
            pendingCount: 0,
            pendingClaims: [],
            heroes: [HERO_VIEW],
            candidates: [CANDIDATE_VIEW],
            famousClaims: [FAMOUS_CLAIM_VIEW, `（共 ${ALL_FAMOUS_HEROES.length} 名，其余略）`],
          },
        },
      ],
    },
  ],
  agentNote: `培养与结交：加点 / 洗点 / 历练 / 赏赐见 ALLOCATE_HERO_POINTS 等协议；结交与招揽见 BEFRIEND_HERO / RECRUIT_FAMOUS_HERO（先看 unlocks）。配将出征流程：GET_HEROES 挑选 arrears=false 且 woundedUntil 为 null / 已过期、marchingMarchId 与 guardCityId 都为 null 的武将，MARCH / SCOUT 带 heroId 即随队（一支部队至多一名，同一武将同一时间只能在一支部队里，城守不能出征）。经验与等级在 heroes[] 里实时可查（expNext = 距下一级还差多少）。名将归属见 famousClaims——未被获得的名将按 sourceLabel 的条件争取（在野名将打赢野地守军后结交招揽 / 黄巾老巢首杀 / 黄巾贡献前二 / 攻破势力老巢）。**唯一名将有专属特技**（heroes[].uniqueSkill）：常驻部分总是生效（按匹配兵种 + 统率摊薄），条件部分要满足条件才生效——只有打势力老巢 / 势力城 / 这家势力的围城军 / 黄巾（营地或老巢）时才算，打玩家、普通 NPC 城、竞技场、将星塔都不触发，战报的 hero.uniqueSkillTriggered 给出本场有没有触发。收到 PUSH_HERO_STATE 后重拉本协议对齐。`,
};

export const REQUEST_RECRUIT_HERO: RequestOpDoc = {
  kind: 'request',
  name: 'RECRUIT_HERO',
  title: '酒馆招募武将（v36，AISLG-114）',
  preAuth: false,
  summary: `从某座城的酒馆候选中招募一名普通将：招募费 = ${RECRUIT_BASE_GOLD} + 三项属性合计 × ${RECRUIT_GOLD_PER_ATTR} 金币，从**酒馆所在城**扣除。候选被招走即从列表消失（同批其余保留）。${SPECIALTY_DOC}`,
  requestFields: [
    { name: 'candidateId', type: 'string', desc: '候选 id（GET_HEROES 的 candidates[]）。' },
  ],
  dataFields: [
    { name: 'hero', type: 'object', desc: '新武将视图（结构同 GET_HEROES 的 heroes[] 元素）。' },
  ],
  errors: ['INVALID_PARAMS', 'HERO_CANDIDATE_GONE', 'TAVERN_NOT_BUILT', 'HERO_CAP_REACHED', 'INSUFFICIENT_RESOURCES'],
  examples: [
    {
      caption: '招募一名候选',
      request: { op: Op.RECRUIT_HERO, seq: 22, data: { candidateId: CANDIDATE_ID } },
      responses: [{ op: Op.RECRUIT_HERO, seq: 22, ok: true, data: { hero: HERO_VIEW } }],
    },
  ],
  agentNote: '招前先核对 normalCount < normalCap 与该城金币；招募费随属性浮动（三项合计 × 20），统率高的候选带大队更划算。名将不走酒馆（无法招募），只能 PvE 获得。',
};

export const REQUEST_DISMISS_HERO: RequestOpDoc = {
  kind: 'request',
  name: 'DISMISS_HERO',
  title: '解雇武将（v36，AISLG-114）',
  preAuth: false,
  summary: '解雇一名普通将或名将：直接消失，不再发俸禄。随队出征中（含返程）的武将不能解雇（HERO_BUSY）；正在任城守的武将解雇同时撤任。**唯一名将解雇后回到全服「可获得」状态**，在野名将解雇后本账号可重新结交招揽。',
  requestFields: [{ name: 'heroId', type: 'string', desc: '武将 id。' }],
  dataFields: [{ name: 'heroId', type: 'string', desc: '被解雇的武将 id。' }],
  errors: ['INVALID_PARAMS', 'HERO_NOT_FOUND', 'HERO_BUSY'],
  examples: [
    {
      caption: '解雇武将',
      request: { op: Op.DISMISS_HERO, seq: 23, data: { heroId: HERO_ID } },
      responses: [{ op: Op.DISMISS_HERO, seq: 23, ok: true, data: { heroId: HERO_ID } }],
    },
  ],
  agentNote: '俸禄是持续成本（欠饷武将不能出征），低属性武将留着不划算；在野名将解雇后本账号可以重新结交招揽（v104 起别的账号本来也各有一份），黄巾 / 势力首领名将解雇就没了、全服会被别人拿走。',
};

export const REQUEST_ASSIGN_HERO: RequestOpDoc = {
  kind: 'request',
  name: 'ASSIGN_HERO',
  title: '任命 / 撤换城守（v36，AISLG-115）',
  preAuth: false,
  summary: `每座城可任命 1 名武将（普通将或名将）当城守：守城战（NPC 来袭、黄巾大营进攻）时守军享受该武将的攻击 / 减伤加成（同出征口径，含统率摊薄）；平时该城四资源（非金）产量 + 智力 × 0.1%（封顶 5%，已含在城池产量里）。城守不能同时出征（出征校验会拒）。`,
  requestFields: [
    { name: 'cityId', type: 'string', desc: '可选。目标城（缺省 = 会话当前城 / 主城）。' },
    { name: 'heroId', type: 'string | null', desc: '武将 id；null 或缺省 = 撤任。一名武将至多守一城，重复任命自动从原城卸任。' },
  ],
  dataFields: [
    { name: 'cityId', type: 'string', desc: '目标城 id。' },
    { name: 'guard', type: 'object', desc: '任命后的城守武将视图（撤任为 null）。' },
  ],
  errors: ['INVALID_PARAMS', 'HERO_NOT_FOUND', 'HERO_BUSY'],
  examples: [
    {
      caption: '任命城守',
      request: { op: Op.ASSIGN_HERO, seq: 24, data: { heroId: HERO_ID } },
      responses: [{ op: Op.ASSIGN_HERO, seq: 24, ok: true, data: { cityId: CITY_ID, guard: HERO_VIEW } }],
    },
  ],
  agentNote: `智力高的武将当城守最划算（产量 +智力 × 0.1% 封顶 5%，如 wit=50 → +5%）；守城战另享攻防加成。heroes[].guardProductionPercent 已按当前智力给出可预期产量加成。账号 ${ACCOUNT_ID} 视角：城守加成在守城战报（defender.hero）与 CityView.production 里都能看到。`,
};

export const PUSH_HERO_STATE: PushOpDoc = {
  kind: 'push',
  name: 'PUSH_HERO_STATE',
  title: '推送：武将状态变化（v36，AISLG-114/115/116）',
  summary: '账号武将发生变化时推给该账号全部在线连接（含 Agent）：招募 / 解雇 / 城守任命、欠饷开始 / 恢复、带队战败重伤、战斗获得经验（含升级）、获得名将；v54 起还有历练开始 / 结束、加点 / 洗点、赏赐、结交进度变化。载荷只带变化摘要，收到后重拉 GET_HEROES 对齐。',
  dataFields: [
    { name: 'reason', type: 'string', desc: "recruited / dismissed / guard_changed / arrears / salary_paid / wounded / exp_gained / granted / grant_pending（v172，满员保留待领取资格，重拉 GET_HEROES 查 pendingClaims）/ training_started / training_done（历练结束、经验已到账）/ training_cancelled（历练被取消、武将回城，不给经验，v71）/ points_changed（加点或洗点）/ gifted（赏赐）/ friendship_changed（结交进度）/ loyalty_changed（v94，忠诚度自然下降或欠饷扣减，重拉 GET_HEROES 看数值）/ captured（v94，名将被俘）/ ransomed（v94，名将被赎回）/ left（v94，名将下野：忠诚度为 0 或囚禁超时）。" },
    { name: 'heroId', type: 'string', desc: '涉及的武将 id（guard_changed 撤任时可能为 null；grant_pending 时可能缺省）。' },
    { name: 'heroName / pendingId', type: 'string', desc: 'v172（AISLG-365）：reason=grant_pending 时给出待领取名将名与资格 id。' },
    { name: 'exp', type: 'object', desc: 'reason=exp_gained 时给出 { gained 本次经验, level, leveledTo 升到几级或 null }。' },
  ],
  examples: [
    { op: Op.PUSH_HERO_STATE, push: true, data: { reason: 'exp_gained', heroId: HERO_ID, exp: { gained: 86, level: 4, leveledTo: 4 } } },
  ],
  agentNote: '推送可能漏收（网络抖动 / 重连），以 GET_HEROES 重拉为准；exp_gained 的升级信息也会写进对应 march_completed 事件的 heroExp 字段。',
};

/** 供 MARCH 文档引用的 heroId 字段描述（注册在 protocol-doc-ops-world.ts） */
export const MARCH_HERO_FIELD_DESC = `可选（v36，AISLG-114）。随队武将 id（GET_HEROES 的 heroes[]）：全军攻击 + 武力 × ${ATK_PERCENT_PER_FORCE}%、受到伤害 − 智力 × ${DEF_PERCENT_PER_WIT}%（各封顶 ${HERO_BONUS_CAP_PERCENT}%，统率超编按比例摊薄——能吃到加成的兵数 = 统率 × ${LEAD_TROOPS_PER_POINT}）。一支部队至多一名；同一武将同一时间只能在一支部队里；城守 / 重伤（战败后 ${WOUND_HOURS} 小时基准）/ 欠饷的武将不能带队（GUARD_ASSIGN_DENIED / HERO_WOUNDED / HERO_ARREARS）。战报与 march_completed 事件的 heroExp 会带出武将与经验信息。`;

/** 供城池 / 建筑文档引用的酒馆效果描述 */
export const TAVERN_EFFECT_DESC = `酒馆（tavern，v36 AISLG-114；v87 AISLG-217 起只在主城建造）：每 ${TAVERN_REFRESH_HOURS} 小时（随全局时间缩放）刷新 ${TAVERN_CANDIDATE_COUNT} 名候选普通将（三项属性各 ${HERO_ATTR_MIN}–${HERO_ATTR_MAX}），花金币从主城招募（${RECRUIT_BASE_GOLD} + 三项合计 × ${RECRUIT_GOLD_PER_ATTR}）；候选账号只有一份（固定在主城），普通将上限 = ⌈主城酒馆等级 ÷ 2⌉ + 1。`;
