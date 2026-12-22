// 将星塔规则（v55，AISLG-146；v163，AISLG-345 扩充至 110 层）：单机爬塔。
// 1~100 层保持原规则不变；101~110 层为「名将试炼」高层段（见 star-tower-high.ts），全员名将幻影、
// 独立带兵公式 1000 + lead * 16 × 层倍率、阵型/专长/110 层常驻特技阶梯，首通附礼金奖励。
// 玩家排好的阵容（与竞技场共用）逐层挑战，只能打「已通过的最高层 + 1」。
// 对战沿用竞技场的三局两胜（playArenaMatch），不消耗真实兵力、不改武将状态。第一次通过某层发奖励，
// 之后重打不再发。本文件只放纯规则与数值，存取在 star-tower-db.ts，API 与 Worker 共用。

import { ALL_FAMOUS_HEROES, HERO_LEVEL_MAX, rollHeroName } from './hero';
import { uniqueSkillViewOf } from './hero-unique-skill';
import { ARENA_ARMY_BASE, ARENA_ARMY_PER_LEAD, seededRng, type ArenaFighter, type ArenaMatchOptions } from './arena';
import {
  getStarTowerHighFloor,
  isStarTowerHighFloor,
  STAR_TOWER_HIGH_ARMY_BASE,
  STAR_TOWER_HIGH_ARMY_PER_LEAD,
  STAR_TOWER_HIGH_START_FLOOR,
  starTowerHighEnemyArmySize,
} from './star-tower-high';

export {
  getStarTowerHighFloor,
  isStarTowerHighFloor,
  STAR_TOWER_HIGH_ARMY_BASE,
  STAR_TOWER_HIGH_ARMY_PER_LEAD,
  STAR_TOWER_HIGH_START_FLOOR,
  STAR_TOWER_HIGH_FLOORS,
  type StarTowerHighFloorConfig,
} from './star-tower-high';

// ---- 数值（1~100 层保持 v55 原值不变） ----

/** 塔的总层数（v163：100 → 110） */
export const STAR_TOWER_FLOORS = 110;
/** 每隔多少层是 Boss 层 */
export const STAR_TOWER_BOSS_EVERY = 10;
/** 敌方属性的基础值（第 1 层）；占位 */
export const STAR_TOWER_BASE_ATTR = 22;
/** 每层敌方属性增加量；占位（第 100 层约 82，已超出普通将上限，名将 / 幻影之外的强度留待校准） */
export const STAR_TOWER_ATTR_PER_FLOOR = 0.6;
/** Boss 层敌方属性额外加成；占位 */
export const STAR_TOWER_BOSS_ATTR_BONUS = 12;
/** 首通奖励金币：基础 + 每层 × 层号，Boss 层再加 BOSS_GOLD；占位 */
export const STAR_TOWER_GOLD_BASE = 2_000;
export const STAR_TOWER_GOLD_PER_FLOOR = 500;
export const STAR_TOWER_BOSS_GOLD = 20_000;
/** 首通奖励武将经验（给阵容里每名武将）：基础 + 每层 × 层号，Boss 层翻倍；占位 */
export const STAR_TOWER_EXP_BASE = 40;
export const STAR_TOWER_EXP_PER_FLOOR = 4;
/** 每人保留的战报条数（超出的旧战报在写入新战报时删除） */
export const STAR_TOWER_REPORT_KEEP = 50;

/** 三个号位的属性偏移（统率型 / 武力型 / 智力型），与竞技场系统守擂者同一套写法 */
const ENEMY_OFFSETS: ReadonlyArray<[number, number, number]> = [
  [6, -3, -3],
  [-3, 6, -3],
  [-3, -3, 6],
];

/** 是否 Boss 层（每 BOSS_EVERY 层，即第 10、20、…… 层） */
export function isStarTowerBossFloor(floor: number): boolean {
  return floor > 0 && floor % STAR_TOWER_BOSS_EVERY === 0;
}

/** 每层敌方武将数：固定 3 名，与竞技场三个号位一一对应，不会出现缺人轮空（原 1–3 名递增方案因轮空被判必胜，v55 改为固定 3 名） */
export const STAR_TOWER_ENEMY_COUNT = 3;

/** 某层敌方的基础属性（三项的中位数，各号位在此上下偏移） */
export function starTowerBaseAttr(floor: number): number {
  const high = getStarTowerHighFloor(floor);
  if (high) {
    return high.baseAttr;
  }
  const bossBonus = isStarTowerBossFloor(floor) ? STAR_TOWER_BOSS_ATTR_BONUS : 0;
  return Math.round(STAR_TOWER_BASE_ATTR + floor * STAR_TOWER_ATTR_PER_FLOOR + bossBonus);
}

/**
 * 某层的敌方阵容（按层号确定，固定种子）。
 * - 1~100 层：普通层用随机武将名；Boss 层用名将幻影（仅借名展示）。
 * - 101~110 层（名将试炼）：全员名将幻影（10 层 30 人互不重复），带阵型、专长（104+）与常驻特技（110）。
 */
export function starTowerFloorEnemies(floor: number): ArenaFighter[] {
  const high = getStarTowerHighFloor(floor);
  if (high) {
    const level = Math.min(HERO_LEVEL_MAX, Math.max(1, Math.round(high.baseAttr / 3)));
    return high.heroes.map((heroName, i) => {
      const [dl, df, dw] = ENEMY_OFFSETS[i];
      const specialty = high.specialties[i];
      const uniqueSkill = high.activateUniqueSkill ? uniqueSkillViewOf(heroName) : null;
      return {
        name: `${heroName}·幻影`,
        lead: Math.max(1, high.baseAttr + dl),
        force: Math.max(1, high.baseAttr + df),
        wit: Math.max(1, high.baseAttr + dw),
        level,
        formation: high.formations[i],
        ...(specialty ? { specialty } : {}),
        ...(uniqueSkill ? { uniqueSkill } : {}),
      };
    });
  }
  const rng = seededRng(0x5a7 * 1000 + floor);
  const base = starTowerBaseAttr(floor);
  const level = Math.max(1, Math.round(base / 3));
  const boss = isStarTowerBossFloor(floor);
  const count = STAR_TOWER_ENEMY_COUNT;
  const out: ArenaFighter[] = [];
  for (let i = 0; i < count; i += 1) {
    const [dl, df, dw] = ENEMY_OFFSETS[i];
    const name = boss
      ? `${ALL_FAMOUS_HEROES[(floor / STAR_TOWER_BOSS_EVERY + i) % ALL_FAMOUS_HEROES.length].name}·幻影`
      : rollHeroName(rng);
    out.push({
      name,
      lead: Math.max(1, base + dl),
      force: Math.max(1, base + df),
      wit: Math.max(1, base + dw),
      level,
    });
  }
  return out;
}

/** 某层的对战参数覆盖：1~100 层返回 undefined（沿用竞技场公式）；101~110 层返回专属带兵公式与敌方倍率 */
export function starTowerMatchOptions(floor: number): ArenaMatchOptions | undefined {
  const high = getStarTowerHighFloor(floor);
  if (!high) {
    return undefined;
  }
  return {
    armyFormula: { base: STAR_TOWER_HIGH_ARMY_BASE, perLead: STAR_TOWER_HIGH_ARMY_PER_LEAD },
    defenderArmyMultiplier: high.armyMultiplier,
  };
}

/** 某层敌方单号位兵力规模（用于下发展示） */
export function starTowerEnemyArmySize(lead: number, floor: number): number {
  const high = getStarTowerHighFloor(floor);
  if (high) {
    return starTowerHighEnemyArmySize(lead, high.armyMultiplier);
  }
  return ARENA_ARMY_BASE + Math.max(0, Math.floor(lead)) * ARENA_ARMY_PER_LEAD;
}

/** 某层阶段元数据（用于 GET_STAR_TOWER 下发） */
export function starTowerFloorStage(floor: number): {
  kind: 'standard' | 'famous_trial';
  theme?: string;
  themeEn?: string;
  armyBase: number;
  armyPerLead: number;
  armyMultiplier: number;
} {
  const high = getStarTowerHighFloor(floor);
  if (high) {
    return {
      kind: 'famous_trial',
      theme: high.theme,
      themeEn: high.themeEn,
      armyBase: STAR_TOWER_HIGH_ARMY_BASE,
      armyPerLead: STAR_TOWER_HIGH_ARMY_PER_LEAD,
      armyMultiplier: high.armyMultiplier,
    };
  }
  return {
    kind: 'standard',
    armyBase: ARENA_ARMY_BASE,
    armyPerLead: ARENA_ARMY_PER_LEAD,
    armyMultiplier: 1,
  };
}

/** 某层首通奖励（金币、武将经验与礼金；1~100 层礼金恒为 0，经验按阵容里每名武将各得一份） */
export function starTowerReward(floor: number): { gold: number; exp: number; gift: number } {
  const high = getStarTowerHighFloor(floor);
  if (high) {
    return { ...high.reward };
  }
  const boss = isStarTowerBossFloor(floor);
  const gold = STAR_TOWER_GOLD_BASE + floor * STAR_TOWER_GOLD_PER_FLOOR + (boss ? STAR_TOWER_BOSS_GOLD : 0);
  const exp = (STAR_TOWER_EXP_BASE + floor * STAR_TOWER_EXP_PER_FLOOR) * (boss ? 2 : 1);
  return { gold, exp, gift: 0 };
}

/** 下一层（已通过最高层 + 1）；全部通关返回 null */
export function nextStarTowerFloor(bestFloor: number): number | null {
  const next = Math.max(0, Math.floor(bestFloor)) + 1;
  return next <= STAR_TOWER_FLOORS ? next : null;
}
