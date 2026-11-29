import type {
  HeroSpecialty, FormationKind, UniqueSkillConditionKind, UniqueSkillTroopGroup, UniqueSkillView,
} from './api/protocol-combat';
import { getLang } from './i18n/lang';

const SPECIALTY_NAMES: Record<HeroSpecialty, [string, string]> = {
  infantry: ['步兵统御', 'Infantry command'], ranged: ['远程指挥', 'Ranged command'],
  cavalry: ['骑兵突击', 'Cavalry command'], siege: ['攻城专精', 'Siege command'],
  assault: ['奋勇进攻', 'Assault'], defense: ['沉着坚守', 'Defense'],
};
const SPECIALTY_EFFECTS: Record<HeroSpecialty, [string, string]> = {
  infantry: ['提升义兵、长枪兵和刀盾兵的攻防', 'Improves militia, pikemen and swordsmen attack and defense'],
  ranged: ['提升弓箭兵和床弩的攻击', 'Improves archer and ballista attack'],
  cavalry: ['提升轻骑兵和铁骑兵的攻防', 'Improves light and heavy cavalry attack and defense'],
  siege: ['仅攻城战中提升床弩和冲车的攻防', 'Improves ballista and ram attack and defense during sieges only'],
  assault: ['提升战斗兵种的攻击', 'Improves combat troop attack'],
  defense: ['降低战斗兵种受到的伤害', 'Reduces damage taken by combat troops'],
};
const FORMATION_NAMES: Record<FormationKind, [string, string]> = {
  balanced: ['均衡：刀盾＋弓箭', 'Balanced: swordsmen + archers'],
  infantry: ['步兵：长枪＋刀盾', 'Infantry: pikemen + swordsmen'],
  ranged: ['远程：刀盾＋弓箭', 'Ranged: swordsmen + archers'],
  cavalry: ['骑兵：轻骑＋弓箭', 'Cavalry: cavalry + archers'],
};

export function specialtyName(kind: HeroSpecialty): string {
  return SPECIALTY_NAMES[kind][getLang() === 'zh' ? 0 : 1];
}
export function specialtyEffect(kind: HeroSpecialty): string {
  return SPECIALTY_EFFECTS[kind][getLang() === 'zh' ? 0 : 1];
}
export function formationName(kind: FormationKind): string {
  return FORMATION_NAMES[kind][getLang() === 'zh' ? 0 : 1];
}
export function combatText(zh: string, en: string): string {
  return getLang() === 'zh' ? zh : en;
}

export function specialtyBonusText(bonus: { atkPercent: number; defPercent: number }, scale = 1): string {
  const attack = Math.round(bonus.atkPercent * scale * 10) / 10;
  const defense = Math.round(bonus.defPercent * scale * 10) / 10;
  return combatText(`攻击 +${attack}% · 减伤 ${defense}%`, `Attack +${attack}% · Damage reduction ${defense}%`);
}

// ---- 唯一名将的专属特技（v120，AISLG-272）：界面只做展示，加成由服务端权威结算 ----

/** 常驻部分的兵种分组名（协议里的 troopGroup，与 SPECIALTY_RULES 的现成分组一一对应） */
const TROOP_GROUP_NAMES: Record<UniqueSkillTroopGroup, [string, string]> = {
  infantry: ['步兵（义兵、长枪兵、刀盾兵等）', 'infantry (militia, pikemen, swordsmen, …)'],
  ranged: ['远程（弓箭兵、床弩等）', 'ranged (archers, ballistae, …)'],
  cavalry: ['骑兵（轻骑兵、铁骑兵等）', 'cavalry (light and heavy cavalry, …)'],
  siege: ['攻城器械（床弩、冲车，只在攻城战生效）', 'siege engines (ballistae, rams — in sieges only)'],
  combat: ['全部作战兵（不含民夫、辎重车）', 'all combat troops (excluding porters and supply wagons)'],
};

/** 条件里指定的势力名（与服务端 faction.ts 一致） */
const CONDITION_FACTIONS: Record<string, [string, string]> = {
  liangzhou: ['凉州军', 'the Liangzhou Rebels'],
  wuhuan: ['乌桓', 'the Wuhuan'],
  nanman: ['南蛮', 'the Nanman'],
  shanyue: ['山越', 'the Shanyue'],
  heishan: ['黑山军', 'the Heishan Army'],
};

export function uniqueSkillName(skill: UniqueSkillView): string {
  return getLang() === 'zh' ? skill.name : skill.nameEn;
}

function percent(value: number): string {
  return `${Math.round(value * 10) / 10}`;
}

/** 常驻部分：匹配兵种的攻击 / 减伤（世界战斗按统率摊薄，竞技场与将星塔满额） */
export function uniqueSkillResidentText(skill: UniqueSkillView): string {
  const group = TROOP_GROUP_NAMES[skill.troopGroup][getLang() === 'zh' ? 0 : 1];
  const atk = percent(skill.atkPercent);
  const def = percent(skill.defPercent);
  return combatText(
    `${group} 攻击 +${atk}% · 减伤 ${def}%`,
    `${group}: attack +${atk}% · damage reduction ${def}%`,
  );
}

/** 条件部分的一句话（写清楚打什么、加成多少） */
export function uniqueSkillConditionText(skill: UniqueSkillView): string {
  const zh = getLang() === 'zh';
  const atk = percent(skill.condition.atkPercent);
  const def = percent(skill.condition.defPercent);
  const bonus = zh ? `全军攻击 +${atk}%、减伤 +${def}%` : `all troops attack +${atk}%, damage reduction +${def}%`;
  const target = skill.condition.target ? CONDITION_FACTIONS[skill.condition.target] ?? [skill.condition.target, skill.condition.target] : null;
  const kinds: Record<UniqueSkillConditionKind, [string, string]> = {
    faction: [
      `攻打${target ? target[0] : ''}（老巢、势力城、围城军）时，${bonus}`,
      `against ${target ? target[1] : ''} (lair, faction city or siege army): ${bonus}`,
    ],
    any_faction: [
      `攻打任意一家势力（老巢、势力城、围城军）时，${bonus}`,
      `against any faction (lair, faction city or siege army): ${bonus}`,
    ],
    other_factions: [
      `攻打其余四家势力（老巢、势力城、围城军）时，${bonus}`,
      `against the other four factions (lair, faction city or siege army): ${bonus}`,
    ],
    yellow_turban_or_any_faction: [
      `攻打黄巾（营地、老巢）或任意一家势力（老巢、势力城、围城军）时，${bonus}`,
      `against the Yellow Turban (camp or lair) or any faction (lair, faction city or siege army): ${bonus}`,
    ],
  };
  return kinds[skill.condition.kind][zh ? 0 : 1];
}

/** 悬停全文：常驻 + 条件 + 生效口径（含「守城抵御这家势力的围城也算」与不触发的场合） */
export function uniqueSkillDetail(skill: UniqueSkillView): string {
  return [
    `${uniqueSkillName(skill)}`,
    uniqueSkillResidentText(skill),
    uniqueSkillConditionText(skill),
    combatText(
      '条件部分只在打势力老巢 / 势力城 / 围城军（守城抵御其围城也算）或黄巾时生效；打玩家、普通 NPC 城、名城、竞技场、将星塔都不触发。常驻部分按统率摊薄，不受 20% 封顶。',
      'The condition part only triggers against a faction lair / faction city / siege army (defending a city against its siege counts) or the Yellow Turban; never against players, ordinary NPC cities, famous cities, the arena or the star tower. The standing part dilutes by command and is not subject to the 20% cap.',
    ),
  ].join(' · ');
}

/** 一行展示（武将详情 / 名将图鉴共用）：特技名 + 常驻 + 条件 */
export function uniqueSkillLine(skill: UniqueSkillView): string {
  return [uniqueSkillResidentText(skill), uniqueSkillConditionText(skill)].join(combatText(' · ', ' · '));
}
