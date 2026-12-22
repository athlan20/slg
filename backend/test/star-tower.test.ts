// 将星塔规则（v55，AISLG-146；v163，AISLG-345 扩充至 110 层）的单元测试：层数与 Boss 层、敌方人数与属性递增、
// 同一层敌方固定、101~110 名将试炼配置与唯一名将特技、首通奖励（含礼金）、下一层与全部通关边界、
// 以及沿用竞技场三局两胜与专属带兵公式的对战校准。不碰数据库（数据库链路见 star-tower-high-db.test.ts）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { ALL_FAMOUS_HEROES } from '../common/src/hero';
import { uniqueSkillViewOf } from '../common/src/hero-unique-skill';
import { playArenaMatch, seededRng, standardArmySize, type ArenaFighter } from '../common/src/arena';
import type { FormationKind } from '../common/src/army-formation';
import {
  STAR_TOWER_BOSS_EVERY,
  STAR_TOWER_ENEMY_COUNT,
  STAR_TOWER_FLOORS,
  STAR_TOWER_HIGH_ARMY_BASE,
  STAR_TOWER_HIGH_ARMY_PER_LEAD,
  STAR_TOWER_HIGH_FLOORS,
  STAR_TOWER_HIGH_START_FLOOR,
  isStarTowerBossFloor,
  isStarTowerHighFloor,
  nextStarTowerFloor,
  starTowerBaseAttr,
  starTowerEnemyArmySize,
  starTowerFloorEnemies,
  starTowerFloorStage,
  starTowerMatchOptions,
  starTowerReward,
} from '../common/src/star-tower';

test('每 10 层一个 Boss 层，共 110 层（100 与 110 均为 Boss，105 不是）', () => {
  assert.equal(STAR_TOWER_FLOORS, 110);
  assert.equal(STAR_TOWER_BOSS_EVERY, 10);
  assert.equal(isStarTowerBossFloor(10), true);
  assert.equal(isStarTowerBossFloor(100), true);
  assert.equal(isStarTowerBossFloor(105), false);
  assert.equal(isStarTowerBossFloor(110), true);
  assert.equal(isStarTowerBossFloor(9), false);
  assert.equal(isStarTowerBossFloor(0), false);
});

test('敌方固定 3 名，与三个号位一一对应（不出现缺人轮空）', () => {
  assert.equal(STAR_TOWER_ENEMY_COUNT, 3);
  for (let floor = 1; floor <= STAR_TOWER_FLOORS; floor += 1) {
    assert.equal(starTowerFloorEnemies(floor).length, 3, `第 ${floor} 层人数`);
  }
});

test('同一层的敌方阵容固定（不入库，按层号重算结果一致）', () => {
  for (const floor of [1, 7, 10, 42, 100, 101, 105, 110]) {
    assert.deepEqual(starTowerFloorEnemies(floor), starTowerFloorEnemies(floor), `第 ${floor} 层`);
  }
});

test('敌方属性都是正整数，三项属性各不相同（号位有偏向）', () => {
  for (let floor = 1; floor <= STAR_TOWER_FLOORS; floor += 1) {
    for (const e of starTowerFloorEnemies(floor)) {
      for (const v of [e.lead, e.force, e.wit, e.level]) {
        assert.ok(Number.isInteger(v) && v >= 1, `第 ${floor} 层属性 ${v}`);
      }
    }
  }
  const [a, b, c] = starTowerFloorEnemies(10);
  assert.ok(a.lead > a.force && b.force > b.lead && c.wit > c.lead);
});

test('Boss 层敌将用名将的幻影名，普通层用随机武将名', () => {
  for (const e of starTowerFloorEnemies(20)) {
    assert.ok(e.name.endsWith('·幻影'), e.name);
  }
  for (const e of starTowerFloorEnemies(3)) {
    assert.ok(!e.name.endsWith('·幻影'), e.name);
  }
});

test('首通奖励随层数增加；Boss 层金币与经验更厚', () => {
  assert.ok(starTowerReward(2).gold > starTowerReward(1).gold);
  assert.ok(starTowerReward(2).exp > starTowerReward(1).exp);
  const plain = starTowerReward(9);
  const boss = starTowerReward(10);
  assert.ok(boss.gold > plain.gold + 10_000, '金币含 Boss 额外奖励');
  assert.ok(boss.exp >= plain.exp * 2 - 10, '经验 Boss 层翻倍');
});

test('下一层：从已通过的最高层 + 1 开始，全部通关后为 null', () => {
  assert.equal(nextStarTowerFloor(0), 1);
  assert.equal(nextStarTowerFloor(9), 10);
  assert.equal(nextStarTowerFloor(99), 100);
  assert.equal(nextStarTowerFloor(100), 101);
  assert.equal(nextStarTowerFloor(109), 110);
  assert.equal(nextStarTowerFloor(110), null);
  assert.equal(nextStarTowerFloor(-3), 1);
});

test('1~100 层保持既有带兵公式与 0 礼金，不影响 1~100 层与竞技场', () => {
  for (let floor = 1; floor <= 100; floor += 1) {
    assert.equal(isStarTowerHighFloor(floor), false);
    assert.equal(starTowerMatchOptions(floor), undefined);
    assert.equal(starTowerReward(floor).gift, 0);
    assert.equal(starTowerEnemyArmySize(50, floor), standardArmySize(50));
    assert.equal(starTowerFloorStage(floor).kind, 'standard');
  }
  assert.equal(starTowerBaseAttr(100), 94);
});

test('101~110 层名将试炼：30 名全来自 ALL_FAMOUS_HEROES 且互不重复，属性严格递增，阵型/专长/特技梯度完整', () => {
  assert.equal(STAR_TOWER_HIGH_START_FLOOR, 101);
  assert.equal(STAR_TOWER_HIGH_FLOORS.length, 10);
  const allFamousNames = new Set(ALL_FAMOUS_HEROES.map((h) => h.name));
  const seen = new Set<string>();
  let prevBase = 93;
  for (let floor = 101; floor <= 110; floor += 1) {
    assert.equal(isStarTowerHighFloor(floor), true);
    const base = starTowerBaseAttr(floor);
    assert.ok(base > prevBase, `第 ${floor} 层基础属性 ${base} 应严格大于 ${prevBase}`);
    prevBase = base;
    const enemies = starTowerFloorEnemies(floor);
    assert.equal(enemies.length, 3);
    for (const e of enemies) {
      assert.ok(e.name.endsWith('·幻影'), e.name);
      const rawName = e.name.slice(0, -3);
      assert.ok(allFamousNames.has(rawName), `${rawName} 不在 ALL_FAMOUS_HEROES`);
      assert.ok(!seen.has(rawName), `名将 ${rawName} 在 101~110 层重复出现`);
      seen.add(rawName);
      assert.ok(e.formation, `第 ${floor} 层 ${e.name} 缺少阵型`);
    }
    if (floor === 101) {
      assert.ok(enemies.every((e) => e.formation !== 'infantry'), '101 层不放反骑枪阵');
    }
    if (floor >= 104) {
      assert.ok(enemies.every((e) => Boolean(e.specialty)), `第 ${floor} 层应配置专长`);
    } else {
      assert.ok(enemies.every((e) => !e.specialty), `第 ${floor} 层不应配置专长`);
    }
    if (floor === 110) {
      for (const e of enemies) {
        const rawName = e.name.slice(0, -3);
        const expectedSkill = uniqueSkillViewOf(rawName);
        assert.ok(expectedSkill, `110 层 Boss ${rawName} 必须拥有常驻特技`);
        assert.deepEqual(e.uniqueSkill, expectedSkill);
      }
    } else {
      assert.ok(enemies.every((e) => !e.uniqueSkill), `第 ${floor} 层不应激活常驻特技`);
    }
    const opts = starTowerMatchOptions(floor);
    assert.deepEqual(opts?.armyFormula, {
      base: STAR_TOWER_HIGH_ARMY_BASE,
      perLead: STAR_TOWER_HIGH_ARMY_PER_LEAD,
    });
    assert.ok((opts?.defenderArmyMultiplier ?? 0) > 0);
  }
  assert.equal(seen.size, 30);
});

test('101~110 层首通奖励表（金币 / 经验 / 礼金）精确匹配规格', () => {
  const expected: Record<number, { gold: number; exp: number; gift: number }> = {
    101: { gold: 80_000, exp: 1_500, gift: 10 },
    102: { gold: 95_000, exp: 1_800, gift: 10 },
    103: { gold: 110_000, exp: 2_200, gift: 20 },
    104: { gold: 125_000, exp: 2_600, gift: 20 },
    105: { gold: 170_000, exp: 4_000, gift: 30 },
    106: { gold: 155_000, exp: 3_500, gift: 30 },
    107: { gold: 170_000, exp: 4_200, gift: 40 },
    108: { gold: 185_000, exp: 5_000, gift: 40 },
    109: { gold: 200_000, exp: 6_000, gift: 50 },
    110: { gold: 500_000, exp: 15_000, gift: 50 },
  };
  let totalGift = 0;
  for (let floor = 101; floor <= 110; floor += 1) {
    assert.deepEqual(starTowerReward(floor), expected[floor], `第 ${floor} 层奖励`);
    totalGift += starTowerReward(floor).gift;
  }
  assert.equal(totalGift, 300);
});

test('101~110 层真实战斗校准：平滑过渡、早期名将止步中段、成型名将需克制通关 110', () => {
  const winRate = (team: ArenaFighter[], floor: number, forms: [FormationKind, FormationKind, FormationKind], runs = 400): number => {
    const mine = team.map((f, i) => ({ ...f, formation: forms[i] }));
    const enemies = starTowerFloorEnemies(floor);
    const opts = starTowerMatchOptions(floor);
    let wins = 0;
    for (let i = 1; i <= runs; i += 1) {
      if (playArenaMatch(mine, enemies, seededRng(20260 + floor * 1000 + i * 17), opts).challengerWon) {
        wins += 1;
      }
    }
    return wins / runs;
  };
  const normal9: ArenaFighter[] = [
    { name: 'n1', lead: 42, force: 38, wit: 34, level: 10 },
    { name: 'n2', lead: 38, force: 44, wit: 32, level: 10 },
    { name: 'n3', lead: 36, force: 36, wit: 40, level: 9 },
  ];
  const earlyFamous: ArenaFighter[] = [
    { name: 'e1', lead: 80, force: 60, wit: 55, level: 12 },
    { name: 'e2', lead: 75, force: 68, wit: 52, level: 12 },
    { name: 'e3', lead: 70, force: 58, wit: 62, level: 12 },
  ];
  const endFamous: ArenaFighter[] = [
    { name: 'm1', lead: 120, force: 115, wit: 115, level: 35 },
    { name: 'm2', lead: 115, force: 125, wit: 110, level: 35 },
    { name: 'm3', lead: 115, force: 110, wit: 125, level: 35 },
  ];

  const n101 = winRate(normal9, 101, ['cavalry', 'cavalry', 'infantry']);
  const n102 = winRate(normal9, 102, ['cavalry', 'cavalry', 'infantry']);
  const n103 = winRate(normal9, 103, ['balanced', 'balanced', 'balanced']);
  assert.ok(n101 >= 0.40 && n101 <= 0.85, `常规将 101 层胜率 ${(n101 * 100).toFixed(1)}% 应在 40%~85%`);
  assert.ok(n102 >= 0.15 && n102 <= 0.60, `常规将 102 层胜率 ${(n102 * 100).toFixed(1)}% 应在 15%~60%`);
  assert.ok(n103 <= 0.10, `常规将 103 层胜率 ${(n103 * 100).toFixed(1)}% 应 ≤10%`);

  const e110 = winRate(earlyFamous, 110, ['balanced', 'balanced', 'balanced']);
  assert.equal(e110, 0, `早期名将 110 层胜率 ${(e110 * 100).toFixed(1)}% 应为 0%`);

  const m110Counter = winRate(endFamous, 110, ['balanced', 'balanced', 'balanced'], 600);
  const m110Cav = winRate(endFamous, 110, ['cavalry', 'cavalry', 'cavalry'], 600);
  assert.ok(m110Counter >= 0.30 && m110Counter <= 0.45, `成型名将克制 110 层胜率 ${(m110Counter * 100).toFixed(1)}% 应在 30%~45%`);
  assert.ok(m110Cav <= 0.05, `成型名将 3×骑兵 110 层胜率 ${(m110Cav * 100).toFixed(1)}% 应 ≤5%`);
});

test('对战沿用三局两胜：强的一方赢，弱的一方输', () => {
  const strong: ArenaFighter[] = [
    { name: 'A', lead: 90, force: 90, wit: 90, level: 30 },
    { name: 'B', lead: 90, force: 90, wit: 90, level: 30 },
    { name: 'C', lead: 90, force: 90, wit: 90, level: 30 },
  ];
  const weak: ArenaFighter[] = [
    { name: 'a', lead: 5, force: 5, wit: 5, level: 1 },
    { name: 'b', lead: 5, force: 5, wit: 5, level: 1 },
    { name: 'c', lead: 5, force: 5, wit: 5, level: 1 },
  ];
  assert.equal(playArenaMatch(strong, weak, seededRng(7)).challengerWon, true);
  assert.equal(playArenaMatch(weak, strong, seededRng(7)).challengerWon, false);
});

test('弱阵容打第 1 层不再必胜：敌方 3 名，三个弱将的胜率远低于 100%', () => {
  const mine: ArenaFighter[] = [
    { name: 'x', lead: 1, force: 1, wit: 1, level: 1 },
    { name: 'y', lead: 1, force: 1, wit: 1, level: 1 },
    { name: 'z', lead: 1, force: 1, wit: 1, level: 1 },
  ];
  const enemies = starTowerFloorEnemies(1);
  let wins = 0;
  for (let seed = 1; seed <= 200; seed += 1) {
    if (playArenaMatch(mine, enemies, seededRng(seed)).challengerWon) {
      wins += 1;
    }
  }
  assert.ok(wins < 200, `胜场 ${wins}/200 不应全胜`);
});
