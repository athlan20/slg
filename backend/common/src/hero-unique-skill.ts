// 唯一名将的专属特技（v120，AISLG-272）：16 名全服唯一的唯一名将（名城 8 / 黄巾 3 / 势力首领 5）
// 各有一个专属特技，分两部分：
// - 常驻部分：指定兵种的攻击 % / 减伤 %，用法与普通将特长（hero-specialty.ts）完全一样——
//   只对匹配兵种生效，世界战斗按统率摊薄，竞技场 / 将星塔按满额算；攻城组只在攻城战生效。
//   数值约为同类普通特长的 1.6–2 倍（见下表与需求标定结论）。
// - 条件部分：满足来历相关的条件时，**全军**再加攻击 % / 减伤 %，同样按统率摊薄；
//   竞技场 / 将星塔里不触发（那两处没有「战斗对象」概念，见 arena.ts）。
// 两部分都直接加在武将原有的攻击 / 减伤百分比上，不受 20% 封顶限制。
// 29 名在野名将（wild）与普通将都没有专属特技（uniqueSkill 为 null）。
// 条件只针对五方势力（与黄巾），判定三种：指定势力 / 任意势力 / 其他势力（首领自己那家已被打掉），
// 黄巾三兄弟另外把黄巾营地与黄巾老巢算进条件。打玩家、打普通 NPC 城、名城、竞技场、将星塔都不触发。
// 特技跟着武将走：被俘、转手后新主人照样能用（只看 account_heroes.name，不另存状态）。

import type { TroopKind } from './protocol';
import type { FactionKey } from './protocol-faction';
import { COMBAT_TROOPS, SPECIALTY_RULES } from './hero-specialty';

/** 条件部分的判定口径（协议对外字段） */
export type UniqueSkillConditionKind =
  | 'faction'                      // 指定一家势力（老巢、势力城、围城军）
  | 'any_faction'                  // 五家里任意一家
  | 'other_factions'               // 除了自己出身那家以外的四家（只用于势力首领）
  | 'yellow_turban_or_any_faction'; // 黄巾营地 / 黄巾老巢，或五家里任意一家

/** 常驻部分匹配的兵种分组（前端用来写「骑兵 / 步兵 / 远程 / 攻城 / 全部作战兵」） */
export type UniqueSkillTroopGroup = 'infantry' | 'ranged' | 'cavalry' | 'siege' | 'combat';

/** 条件部分（协议对外字段） */
export interface UniqueSkillConditionView {
  kind: UniqueSkillConditionKind;
  /** kind='faction' 时指定的那一家；其余三种为 null */
  target: FactionKey | null;
  atkPercent: number;
  defPercent: number;
}

/** 专属特技的对外结构（GET_HEROES / 战报 / 竞技场快照共用；引擎按它结算） */
export interface UniqueSkillView {
  /** 稳定标识（不随界面语言变） */
  key: string;
  name: string;
  nameEn: string;
  /** 常驻部分的兵种分组（troops 的现成分组名） */
  troopGroup: UniqueSkillTroopGroup;
  /** 常驻部分匹配的兵种（分组展开） */
  troops: TroopKind[];
  atkPercent: number;
  defPercent: number;
  /** 只在攻城战生效（攻城组） */
  siegeOnly: boolean;
  condition: UniqueSkillConditionView;
}

/** 规则本体 = 对外结构 + 出身势力（'other_factions' 判定用，不进协议） */
export interface UniqueSkillRule extends UniqueSkillView {
  /** 势力首领的出身势力（其余 11 名为 null） */
  originFaction: FactionKey | null;
}

const INFANTRY_TROOPS = SPECIALTY_RULES.infantry.troops;
const RANGED_TROOPS = SPECIALTY_RULES.ranged.troops;
const CAVALRY_TROOPS = SPECIALTY_RULES.cavalry.troops;
const SIEGE_TROOPS = SPECIALTY_RULES.siege.troops;

function skill(
  key: string,
  name: string,
  nameEn: string,
  troopGroup: UniqueSkillTroopGroup,
  atkPercent: number,
  defPercent: number,
  condition: UniqueSkillConditionView,
  originFaction: FactionKey | null = null,
): UniqueSkillRule {
  const groupTroops: Record<UniqueSkillTroopGroup, readonly TroopKind[]> = {
    infantry: INFANTRY_TROOPS,
    ranged: RANGED_TROOPS,
    cavalry: CAVALRY_TROOPS,
    siege: SIEGE_TROOPS,
    combat: COMBAT_TROOPS,
  };
  return {
    key,
    name,
    nameEn,
    troopGroup,
    troops: [...groupTroops[troopGroup]],
    atkPercent,
    defPercent,
    siegeOnly: troopGroup === 'siege',
    condition,
    originFaction,
  };
}

/**
 * 16 名唯一名将的专属特技（键 = 名将名）。数值来自需求表（AISLG-272），
 * 常驻部分按 `calibrate:specialties` 的标定结论取普通特长的 1.6–2 倍，
 * 条件部分只对 NPC 势力（与黄巾）生效、不影响玩家之间的对抗，所以给得更高。
 */
export const UNIQUE_SKILLS: Record<string, UniqueSkillRule> = {
  吕布: skill('feijiang', '飞将', 'Flying General', 'cavalry', 15, 6,
    { kind: 'any_faction', target: null, atkPercent: 6, defPercent: 3 }),
  马超: skill('xiliang_jinmachao', '西凉锦马超', 'Splendid Ma Chao of Xiliang', 'cavalry', 12, 5,
    { kind: 'faction', target: 'liangzhou', atkPercent: 10, defPercent: 5 }),
  徐晃: skill('changqu', '长驱', 'Long Drive', 'siege', 12, 4,
    { kind: 'faction', target: 'liangzhou', atkPercent: 10, defPercent: 5 }),
  张郃: skill('qiaobian', '巧变', 'Adaptable Tactics', 'combat', 0, 4,
    { kind: 'faction', target: 'wuhuan', atkPercent: 10, defPercent: 5 }),
  颜良: skill('hebei_shangjiang', '河北上将', 'General of Hebei', 'infantry', 5, 3,
    { kind: 'faction', target: 'heishan', atkPercent: 10, defPercent: 5 }),
  张飞: skill('wanrendi', '万人敌', 'Match for Ten Thousand', 'infantry', 6, 2,
    { kind: 'faction', target: 'nanman', atkPercent: 10, defPercent: 5 }),
  黄忠: skill('baibu_chuanyang', '百步穿杨', 'Hundred-Step Shot', 'ranged', 5, 0,
    { kind: 'faction', target: 'nanman', atkPercent: 10, defPercent: 5 }),
  甘宁: skill('baiqi_jieying', '百骑劫营', 'Hundred Riders Raid', 'combat', 5, 0,
    { kind: 'faction', target: 'shanyue', atkPercent: 10, defPercent: 5 }),
  张角: skill('taipingdao', '太平道', 'Way of Great Peace', 'combat', 0, 4,
    { kind: 'yellow_turban_or_any_faction', target: null, atkPercent: 8, defPercent: 4 }),
  张宝: skill('digong_jiangjun', '地公将军', 'General of the Earth', 'combat', 5, 0,
    { kind: 'yellow_turban_or_any_faction', target: null, atkPercent: 8, defPercent: 4 }),
  张梁: skill('rengong_jiangjun', '人公将军', 'General of Humanity', 'infantry', 4, 4,
    { kind: 'yellow_turban_or_any_faction', target: null, atkPercent: 8, defPercent: 4 }),
  韩遂: skill('jiuqu_huanghe', '九曲黄河', 'Nine Bends of the Yellow River', 'cavalry', 12, 5,
    { kind: 'other_factions', target: null, atkPercent: 10, defPercent: 5 }, 'liangzhou'),
  蹋顿: skill('wuhuan_tuqi', '乌桓突骑', 'Wuhuan Chargers', 'cavalry', 15, 0,
    { kind: 'other_factions', target: null, atkPercent: 10, defPercent: 5 }, 'wuhuan'),
  孟获: skill('qiqin_bujiang', '七擒不降', 'Seven Captures, Never Yielding', 'infantry', 3, 6,
    { kind: 'other_factions', target: null, atkPercent: 10, defPercent: 5 }, 'nanman'),
  // 竞技场标定 70.1%（400 局）/ 70.4%（1000 局）超过 70%：按需求规则常驻的攻与减伤都 × 0.8 后取整到 0.5%，
  // 5% / 2% → 4% / 1.5%（改完复测 66.6% / 1000 局 67.4%，见表末的标定记录）
  费栈: skill('shanyue_gongshou', '山越弓手', 'Shanyue Archers', 'ranged', 4, 1.5,
    { kind: 'other_factions', target: null, atkPercent: 10, defPercent: 5 }, 'shanyue'),
  张燕: skill('feiyan', '飞燕', 'Flying Swallow', 'combat', 3, 2,
    { kind: 'other_factions', target: null, atkPercent: 10, defPercent: 5 }, 'heishan'),
};

// 标定记录（`npm --prefix backend run calibrate:specialties`，常驻部分在竞技场下的胜率，2026-11-28）：
// 步兵 / 远程 / 全部作战兵组按同阵型（infantry / ranged / balanced）对同兵力无特长军队、两边轮换取平均。
// 张郃 63.1% · 颜良 63.8% · 张飞 63.5% · 黄忠 65.6% · 甘宁 63.9% · 张角 63.1% · 张宝 63.9% · 张梁 64.5% ·
// 孟获 66.8% · 张燕 64.1% · 费栈 70.1%（>70% → 常驻 5% / 2% × 0.8 取整到 0.5% = 4% / 1.5%，复测 66.6% / 1000 局 67.4%）。
// 骑兵组（吕布 / 马超 / 韩遂 / 蹋顿）在竞技场骑兵模板里人数太少，无法用竞技场标定（约 50%，与普通骑兵特长
// 同一个已知限制），数值按普通骑兵特长 10% / 4% 的 1.2–1.5 倍取；攻城组（徐晃）只在攻城战生效、竞技场里
// 不触发，按普通攻城特长 8% / 3% 的 1.5 倍取。

/** 有专属特技的 16 名名将名（迁移与单测用；与 hero.ts 的 16 名唯一名将一一对应） */
export const UNIQUE_SKILL_HERO_NAMES: readonly string[] = Object.keys(UNIQUE_SKILLS);

/** 按名将名取专属特技（在野名将 / 普通将 / 未知名字返回 null） */
export function uniqueSkillOf(name: string | null | undefined): UniqueSkillRule | null {
  if (!name) {
    return null;
  }
  return UNIQUE_SKILLS[name] ?? null;
}

/** 按名将名取对外结构（去掉出身的 originFaction，按值拷贝，调用方可以随便改） */
export function uniqueSkillViewOf(name: string | null | undefined): UniqueSkillView | null {
  const rule = uniqueSkillOf(name);
  if (!rule) {
    return null;
  }
  return {
    key: rule.key,
    name: rule.name,
    nameEn: rule.nameEn,
    troopGroup: rule.troopGroup,
    troops: [...rule.troops],
    atkPercent: rule.atkPercent,
    defPercent: rule.defPercent,
    siegeOnly: rule.siegeOnly,
    condition: { ...rule.condition },
  };
}

/**
 * 本场战斗的「战斗对象」（条件部分据此判定；由 Worker 的各个战斗出口按目标给出）：
 * - faction_lair / faction_city：打这家势力的老巢 / 势力城；
 * - faction_siege_army：守城抵御这家势力的围城军（守方城守的条件部分也据此判定）；
 * - yellow_turban：打黄巾营地或黄巾老巢（只有黄巾三兄弟的条件认得它）。
 * 打玩家、打普通 NPC 城、名城、竞技场、将星塔都不传（null），条件部分不触发。
 */
export type UniqueSkillFoe =
  | { kind: 'faction_lair' | 'faction_city' | 'faction_siege_army'; faction: FactionKey }
  | { kind: 'yellow_turban' };

/**
 * 条件部分是否触发（战斗对象为 null / 无法判定一律 false）：
 * - faction：战斗对象正是指定的那一家；
 * - any_faction：五家里任意一家（黄巾不算）；
 * - other_factions：除了自己出身那家以外的四家（自己那家已被打掉，打不到就不触发）；
 * - yellow_turban_or_any_faction：黄巾营地 / 黄巾老巢，或五家里任意一家。
 */
export function uniqueSkillConditionMet(
  skill: UniqueSkillRule | null | undefined,
  foe: UniqueSkillFoe | null | undefined,
): boolean {
  if (!skill || !foe) {
    return false;
  }
  if (foe.kind === 'yellow_turban') {
    return skill.condition.kind === 'yellow_turban_or_any_faction';
  }
  switch (skill.condition.kind) {
    case 'faction':
      return skill.condition.target === foe.faction;
    case 'any_faction':
      return true;
    case 'other_factions':
      return skill.originFaction !== foe.faction;
    case 'yellow_turban_or_any_faction':
      return true;
    default:
      return false;
  }
}

const ZERO = { atkPercent: 0, defPercent: 0 };

/**
 * 一场战斗里这条特技对某个兵堆提供的攻击 / 减伤加成（百分数，已乘统率摊薄系数）：
 * 常驻部分只加在匹配兵种上（攻城组还要求本场是攻城战），条件部分触发时对**所有**兵种生效。
 * scale 取统率摊薄系数（0..1；竞技场 / 将星塔传 1）。
 */
export function uniqueSkillBonus(
  skill: UniqueSkillView | null | undefined,
  troop: TroopKind,
  scale = 1,
  siege = false,
  triggered = false,
): { atkPercent: number; defPercent: number } {
  if (!skill) {
    return ZERO;
  }
  const factor = Number.isFinite(scale) ? Math.max(0, Math.min(1, scale)) : 0;
  const resident = skill.troops.includes(troop) && (!skill.siegeOnly || siege);
  const atk = (resident ? skill.atkPercent : 0) + (triggered ? skill.condition.atkPercent : 0);
  const def = (resident ? skill.defPercent : 0) + (triggered ? skill.condition.defPercent : 0);
  return { atkPercent: atk * factor, defPercent: def * factor };
}