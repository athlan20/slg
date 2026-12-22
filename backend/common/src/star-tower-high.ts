// 将星塔 101~110 层「名将试炼」静态配置（v163，AISLG-345）。
// 仅作用于 101~110 层，不影响 1~100 层与竞技场既有公式。
// 30 名敌将全部来自 ALL_FAMOUS_HEROES 且 10 层内互不重复；110 层 3 位 Boss 选用拥有常驻专属特技的唯一名将。

import type { FormationKind } from './army-formation';
import type { HeroSpecialty } from './hero-specialty';

/** 高层段（名将试炼）起始层号 */
export const STAR_TOWER_HIGH_START_FLOOR = 101;
/** 高层段专属带兵公式：base + floor(lead) * perLead（挑战方与守塔方共用，敌方再乘 armyMultiplier） */
export const STAR_TOWER_HIGH_ARMY_BASE = 1000;
export const STAR_TOWER_HIGH_ARMY_PER_LEAD = 16;

export interface StarTowerHighFloorConfig {
  floor: number;
  theme: string;
  themeEn: string;
  baseAttr: number;
  armyMultiplier: number;
  heroes: readonly [string, string, string];
  formations: readonly [FormationKind, FormationKind, FormationKind];
  specialties: readonly [HeroSpecialty | null, HeroSpecialty | null, HeroSpecialty | null];
  /** 是否激活对应名将的常驻专属特技（仅 110 层终极 Boss） */
  activateUniqueSkill: boolean;
  reward: { gold: number; exp: number; gift: number };
}

/**
 * 101~110 层完整配置表（经 scripts/star-tower-high-calibration 或等效模拟校准）：
 * - 101~103：无专长，101 层不放反骑枪阵，102 层起混搭阵型；
 * - 104~109：配置契合专长，105 层为中段名将节点（奖励略高）；
 * - 110：终极 Boss 层（10 的倍数，首通全服播报 star_tower_cleared），激活 3 位唯一名将常驻特技。
 */
export const STAR_TOWER_HIGH_FLOORS: ReadonlyArray<StarTowerHighFloorConfig> = [
  {
    floor: 101,
    theme: '江东宿将',
    themeEn: 'Jiangdong Veterans',
    baseAttr: 94,
    armyMultiplier: 0.60,
    heroes: ['黄盖', '凌统', '太史慈'],
    formations: ['balanced', 'balanced', 'ranged'],
    specialties: [null, null, null],
    activateUniqueSkill: false,
    reward: { gold: 80_000, exp: 1_500, gift: 10 },
  },
  {
    floor: 102,
    theme: '河北锐士',
    themeEn: 'Hebei Vanguard',
    baseAttr: 97,
    armyMultiplier: 0.65,
    heroes: ['颜良', '文丑', '高顺'],
    formations: ['balanced', 'infantry', 'ranged'],
    specialties: [null, null, null],
    activateUniqueSkill: false,
    reward: { gold: 95_000, exp: 1_800, gift: 10 },
  },
  {
    floor: 103,
    theme: '虎卫铁军',
    themeEn: 'Tiger Guard',
    baseAttr: 101,
    armyMultiplier: 0.73,
    heroes: ['典韦', '许褚', '夏侯渊'],
    formations: ['infantry', 'cavalry', 'ranged'],
    specialties: [null, null, null],
    activateUniqueSkill: false,
    reward: { gold: 110_000, exp: 2_200, gift: 20 },
  },
  {
    floor: 104,
    theme: '奇谋鬼才',
    themeEn: 'Master Strategists',
    baseAttr: 104,
    armyMultiplier: 0.78,
    heroes: ['荀彧', '庞统', '郭嘉'],
    formations: ['balanced', 'ranged', 'infantry'],
    specialties: ['defense', 'ranged', 'assault'],
    activateUniqueSkill: false,
    reward: { gold: 125_000, exp: 2_600, gift: 20 },
  },
  {
    floor: 105,
    theme: '江东三杰',
    themeEn: 'Three Heroes of Jiangdong',
    baseAttr: 108,
    armyMultiplier: 0.85,
    heroes: ['孙策', '周瑜', '陆逊'],
    formations: ['cavalry', 'ranged', 'infantry'],
    specialties: ['cavalry', 'ranged', 'defense'],
    activateUniqueSkill: false,
    reward: { gold: 170_000, exp: 4_000, gift: 30 },
  },
  {
    floor: 106,
    theme: '曹魏良将',
    themeEn: 'Wei Stalwarts',
    baseAttr: 111,
    armyMultiplier: 0.90,
    heroes: ['张辽', '徐晃', '张郃'],
    formations: ['cavalry', 'infantry', 'ranged'],
    specialties: ['cavalry', 'infantry', 'ranged'],
    activateUniqueSkill: false,
    reward: { gold: 155_000, exp: 3_500, gift: 30 },
  },
  {
    floor: 107,
    theme: '无双猛将',
    themeEn: 'Peerless Champions',
    baseAttr: 115,
    armyMultiplier: 0.96,
    heroes: ['吕布', '甘宁', '马超'],
    formations: ['cavalry', 'infantry', 'cavalry'],
    specialties: ['assault', 'infantry', 'cavalry'],
    activateUniqueSkill: false,
    reward: { gold: 170_000, exp: 4_200, gift: 40 },
  },
  {
    floor: 108,
    theme: '蜀汉五虎',
    themeEn: 'Five Tiger Generals',
    baseAttr: 118,
    armyMultiplier: 1.02,
    heroes: ['关羽', '张飞', '赵云'],
    formations: ['cavalry', 'infantry', 'balanced'],
    specialties: ['cavalry', 'assault', 'defense'],
    activateUniqueSkill: false,
    reward: { gold: 185_000, exp: 5_000, gift: 40 },
  },
  {
    floor: 109,
    theme: '乱世巨擘',
    themeEn: 'Titans of Chaos',
    baseAttr: 122,
    armyMultiplier: 1.06,
    heroes: ['曹操', '司马懿', '诸葛亮'],
    formations: ['infantry', 'cavalry', 'ranged'],
    specialties: ['assault', 'defense', 'ranged'],
    activateUniqueSkill: false,
    reward: { gold: 200_000, exp: 6_000, gift: 50 },
  },
  {
    floor: 110,
    theme: '天命终极',
    themeEn: 'Supreme Mandate',
    baseAttr: 126,
    armyMultiplier: 1.15,
    heroes: ['韩遂', '蹋顿', '张角'],
    formations: ['cavalry', 'cavalry', 'cavalry'],
    specialties: ['cavalry', 'cavalry', 'defense'],
    activateUniqueSkill: true,
    reward: { gold: 500_000, exp: 15_000, gift: 50 },
  },
];

const HIGH_FLOOR_BY_NUM = new Map<number, StarTowerHighFloorConfig>(
  STAR_TOWER_HIGH_FLOORS.map((cfg) => [cfg.floor, cfg]),
);

/** 是否为 101~110 名将试炼层 */
export function isStarTowerHighFloor(floor: number): boolean {
  return HIGH_FLOOR_BY_NUM.has(floor);
}

/** 获取 101~110 层的配置（1~100 或越界返回 null） */
export function getStarTowerHighFloor(floor: number): StarTowerHighFloorConfig | null {
  return HIGH_FLOOR_BY_NUM.get(floor) ?? null;
}

/** 101~110 层敌方实际带兵规模（挑战方基数 × 守塔方倍率） */
export function starTowerHighEnemyArmySize(lead: number, armyMultiplier: number): number {
  const base = STAR_TOWER_HIGH_ARMY_BASE + Math.max(0, Math.floor(lead)) * STAR_TOWER_HIGH_ARMY_PER_LEAD;
  return Math.max(1, Math.round(base * armyMultiplier));
}
