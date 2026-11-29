// 唯一名将专属特技（v120，AISLG-272）的单元测试：16 名定值、兵种 / 摊薄口径、
// 条件部分的三类判定（含黄巾）、引擎与竞技场里的生效方式、名将视图与战报快照。
// 数值以需求表为准——这里逐条对照，改表就会失败。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  UNIQUE_SKILLS,
  UNIQUE_SKILL_HERO_NAMES,
  uniqueSkillBonus,
  uniqueSkillConditionMet,
  uniqueSkillOf,
  uniqueSkillViewOf,
  type UniqueSkillRule,
} from '../common/src/hero-unique-skill';
import {
  ALL_FAMOUS_HEROES,
  FAMOUS_ATTR_MAX,
  FAMOUS_ATTR_MIN,
  UNIQUE_FAMOUS_LEAD_MAX,
  UNIQUE_FAMOUS_LEAD_MIN,
  heroBattleBonus,
  rollUniqueFamousAttrs,
} from '../common/src/hero';
import { WILD_FAMOUS_NAMES } from '../common/src/hero-wild';
import { buildFamousClaims, battleBonusOf, heroView, type AccountHeroRow } from '../common/src/hero-db';
import { HERO_SCHEMA_SQL } from '../common/src/hero-schema';
import { fightRound, seededRng, type ArenaFighter } from '../common/src/arena';
import { simulateBattle } from '../common/src/battle-engine';

/** 需求表的定值（名将 → [常驻兵种组, 攻, 减伤, 条件类别, 条件势力, 条件攻, 条件减伤]） */
const TABLE: Record<string, [string, number, number, string, string | null, number, number]> = {
  吕布: ['cavalry', 15, 6, 'any_faction', null, 6, 3],
  马超: ['cavalry', 12, 5, 'faction', 'liangzhou', 10, 5],
  徐晃: ['siege', 12, 4, 'faction', 'liangzhou', 10, 5],
  张郃: ['combat', 0, 4, 'faction', 'wuhuan', 10, 5],
  颜良: ['infantry', 5, 3, 'faction', 'heishan', 10, 5],
  张飞: ['infantry', 6, 2, 'faction', 'nanman', 10, 5],
  黄忠: ['ranged', 5, 0, 'faction', 'nanman', 10, 5],
  甘宁: ['combat', 5, 0, 'faction', 'shanyue', 10, 5],
  张角: ['combat', 0, 4, 'yellow_turban_or_any_faction', null, 8, 4],
  张宝: ['combat', 5, 0, 'yellow_turban_or_any_faction', null, 8, 4],
  张梁: ['infantry', 4, 4, 'yellow_turban_or_any_faction', null, 8, 4],
  韩遂: ['cavalry', 12, 5, 'other_factions', null, 10, 5],
  蹋顿: ['cavalry', 15, 0, 'other_factions', null, 10, 5],
  孟获: ['infantry', 3, 6, 'other_factions', null, 10, 5],
  // 常驻 5% / 2% 在竞技场标定里超过 70%（70.1%），按需求规则 × 0.8 取整到 0.5% → 4% / 1.5%
  费栈: ['ranged', 4, 1.5, 'other_factions', null, 10, 5],
  张燕: ['combat', 3, 2, 'other_factions', null, 10, 5],
};

test('只有 16 名全服唯一的唯一名将有专属特技，在野名将与普通将没有', () => {
  const unique = ALL_FAMOUS_HEROES.filter((def) => def.source.kind !== 'wild').map((def) => def.name);
  assert.equal(unique.length, 16);
  assert.deepEqual([...UNIQUE_SKILL_HERO_NAMES].sort(), [...unique].sort());
  for (const name of WILD_FAMOUS_NAMES) {
    assert.equal(uniqueSkillOf(name), null, `${name} 是在野名将，不该有专属特技`);
  }
  assert.equal(uniqueSkillOf('祖茂'), null);
  assert.equal(uniqueSkillOf(null), null);
});

test('16 名唯一名将的特技名与两部分的数值与需求表一致', () => {
  for (const [hero, [troopGroup, atk, def, kind, target, cAtk, cDef]] of Object.entries(TABLE)) {
    const rule = UNIQUE_SKILLS[hero];
    assert.ok(rule, `${hero} 缺专属特技`);
    assert.equal(rule.troopGroup, troopGroup, `${hero} 常驻兵种组`);
    assert.equal(rule.atkPercent, atk, `${hero} 常驻攻`);
    assert.equal(rule.defPercent, def, `${hero} 常驻减伤`);
    assert.equal(rule.siegeOnly, troopGroup === 'siege', `${hero} 攻城组只在攻城战生效`);
    assert.equal(rule.condition.kind, kind, `${hero} 条件类别`);
    assert.equal(rule.condition.target, target, `${hero} 条件势力`);
    assert.equal(rule.condition.atkPercent, cAtk, `${hero} 条件攻`);
    assert.equal(rule.condition.defPercent, cDef, `${hero} 条件减伤`);
    assert.ok(rule.name.length > 0 && rule.nameEn.length > 0 && rule.key.length > 0);
    assert.ok(rule.troops.length > 0);
  }
  assert.equal(Object.keys(UNIQUE_SKILLS).length, 16);
});

test('势力首领的出身势力与条件类别（其他四家）', () => {
  const origins: Record<string, string> = { 韩遂: 'liangzhou', 蹋顿: 'wuhuan', 孟获: 'nanman', 费栈: 'shanyue', 张燕: 'heishan' };
  for (const [hero, faction] of Object.entries(origins)) {
    assert.equal(UNIQUE_SKILLS[hero].originFaction, faction);
    assert.equal(UNIQUE_SKILLS[hero].condition.kind, 'other_factions');
  }
  for (const hero of ['吕布', '马超', '徐晃', '张郃', '颜良', '张飞', '黄忠', '甘宁', '张角', '张宝', '张梁']) {
    assert.equal(UNIQUE_SKILLS[hero].originFaction, null);
  }
});

test('常驻部分只对匹配兵种生效，攻城组只在攻城战生效，全部作战兵不含民夫 / 辎重车', () => {
  const machao = uniqueSkillOf('马超') as UniqueSkillRule;
  assert.deepEqual(uniqueSkillBonus(machao, 'cavalry'), { atkPercent: 12, defPercent: 5 });
  assert.deepEqual(uniqueSkillBonus(machao, 'iron_cavalry'), { atkPercent: 12, defPercent: 5 });
  assert.deepEqual(uniqueSkillBonus(machao, 'pikeman'), { atkPercent: 0, defPercent: 0 });
  const xuhuang = uniqueSkillOf('徐晃') as UniqueSkillRule;
  assert.deepEqual(uniqueSkillBonus(xuhuang, 'siege_ram', 1, false), { atkPercent: 0, defPercent: 0 });
  assert.deepEqual(uniqueSkillBonus(xuhuang, 'siege_ram', 1, true), { atkPercent: 12, defPercent: 4 });
  const zhanghe = uniqueSkillOf('张郃') as UniqueSkillRule;
  assert.deepEqual(uniqueSkillBonus(zhanghe, 'pikeman'), { atkPercent: 0, defPercent: 4 });
  assert.deepEqual(uniqueSkillBonus(zhanghe, 'porter'), { atkPercent: 0, defPercent: 0 });
  assert.deepEqual(uniqueSkillBonus(zhanghe, 'supply_wagon'), { atkPercent: 0, defPercent: 0 });
});

test('条件部分触发时对全军加成，并按统率摊薄', () => {
  const lvbu = uniqueSkillOf('吕布') as UniqueSkillRule;
  // 触发：骑兵本身吃常驻 + 条件，步兵只吃条件
  assert.deepEqual(uniqueSkillBonus(lvbu, 'cavalry', 1, false, true), { atkPercent: 21, defPercent: 9 });
  assert.deepEqual(uniqueSkillBonus(lvbu, 'pikeman', 1, false, true), { atkPercent: 6, defPercent: 3 });
  // 半摊薄
  assert.deepEqual(uniqueSkillBonus(lvbu, 'pikeman', 0.5, false, true), { atkPercent: 3, defPercent: 1.5 });
  assert.deepEqual(uniqueSkillBonus(lvbu, 'pikeman', 0.5, false, false), { atkPercent: 0, defPercent: 0 });
  assert.deepEqual(uniqueSkillBonus(null, 'cavalry', 1, false, true), { atkPercent: 0, defPercent: 0 });
});

test('条件判定：指定势力 / 任意势力 / 其他四家 / 黄巾或任意势力', () => {
  const machao = uniqueSkillOf('马超') as UniqueSkillRule;
  for (const kind of ['faction_lair', 'faction_city', 'faction_siege_army'] as const) {
    assert.equal(uniqueSkillConditionMet(machao, { kind, faction: 'liangzhou' }), true, `马超打凉州军 ${kind} 应触发`);
    assert.equal(uniqueSkillConditionMet(machao, { kind, faction: 'wuhuan' }), false, '马超打乌桓不触发');
  }
  assert.equal(uniqueSkillConditionMet(machao, { kind: 'yellow_turban' }), false);
  assert.equal(uniqueSkillConditionMet(machao, null), false);

  const lvbu = uniqueSkillOf('吕布') as UniqueSkillRule;
  for (const faction of ['liangzhou', 'wuhuan', 'nanman', 'shanyue', 'heishan'] as const) {
    assert.equal(uniqueSkillConditionMet(lvbu, { kind: 'faction_lair', faction }), true, `吕布打 ${faction} 老巢都触发`);
  }
  assert.equal(uniqueSkillConditionMet(lvbu, { kind: 'yellow_turban' }), false, '吕布的条件不认黄巾');

  const hansui = uniqueSkillOf('韩遂') as UniqueSkillRule;
  assert.equal(uniqueSkillConditionMet(hansui, { kind: 'faction_lair', faction: 'liangzhou' }), false, '打自己那家不触发');
  for (const faction of ['wuhuan', 'nanman', 'shanyue', 'heishan'] as const) {
    assert.equal(uniqueSkillConditionMet(hansui, { kind: 'faction_city', faction }), true);
    assert.equal(uniqueSkillConditionMet(hansui, { kind: 'faction_siege_army', faction }), true);
  }
  assert.equal(uniqueSkillConditionMet(hansui, { kind: 'yellow_turban' }), false);

  const zhangjiao = uniqueSkillOf('张角') as UniqueSkillRule;
  assert.equal(uniqueSkillConditionMet(zhangjiao, { kind: 'yellow_turban' }), true, '张角打黄巾营地 / 老巢触发');
  assert.equal(uniqueSkillConditionMet(zhangjiao, { kind: 'faction_lair', faction: 'wuhuan' }), true, '张角打任意势力也触发');
  assert.equal(uniqueSkillConditionMet(uniqueSkillOf('张梁'), { kind: 'yellow_turban' }), true);
  assert.equal(uniqueSkillConditionMet(uniqueSkillOf('张郃'), { kind: 'faction_lair', faction: 'liangzhou' }), false);
});

test('新授予的唯一名将统率 60–75，武力 / 智力仍 45–65', () => {
  assert.equal(rollUniqueFamousAttrs(() => 0).lead, UNIQUE_FAMOUS_LEAD_MIN);
  assert.equal(rollUniqueFamousAttrs(() => 0.999999).lead, UNIQUE_FAMOUS_LEAD_MAX);
  for (let i = 0; i < 200; i += 1) {
    const attrs = rollUniqueFamousAttrs(Math.random);
    assert.ok(attrs.lead >= UNIQUE_FAMOUS_LEAD_MIN && attrs.lead <= UNIQUE_FAMOUS_LEAD_MAX);
    assert.ok(attrs.force >= FAMOUS_ATTR_MIN && attrs.force <= FAMOUS_ATTR_MAX);
    assert.ok(attrs.wit >= FAMOUS_ATTR_MIN && attrs.wit <= FAMOUS_ATTR_MAX);
  }
  // 统率 60–75 对应能吃加成的兵 1200–1500（统率 × 20）
  assert.equal(heroBattleBonus({ lead: UNIQUE_FAMOUS_LEAD_MIN, force: 50, wit: 50 }).leadCap, 1200);
  assert.equal(heroBattleBonus({ lead: UNIQUE_FAMOUS_LEAD_MAX, force: 50, wit: 50 }).leadCap, 1500);
});

test('武将视图 / 名将归属带上专属特技，在野名将与普通将为 null', () => {
  const famous = { famous: true, name: '吕布', lead: 70, force: 60, wit: 60, specialty: null } as unknown as AccountHeroRow;
  const view = heroView(famous, null, null);
  assert.equal(view.uniqueSkill?.name, '飞将');
  assert.equal(view.uniqueSkill?.nameEn, 'Flying General');
  assert.equal(view.uniqueSkill?.atkPercent, 15);
  assert.equal(view.uniqueSkill?.condition.kind, 'any_faction');
  assert.equal(view.specialty, null);

  const wild = heroView({ ...famous, name: '关羽' }, null, null);
  assert.equal(wild.uniqueSkill, null);
  const ordinary = heroView({ ...famous, famous: false, name: '吕布' }, null, null);
  assert.equal(ordinary.uniqueSkill, null, '普通将即使同名也没有专属特技');

  const claims = buildFamousClaims([], []);
  assert.equal(claims.length, ALL_FAMOUS_HEROES.length);
  assert.equal(claims.find((c) => c.name === '张角')?.uniqueSkill?.name, '太平道');
  assert.equal(claims.find((c) => c.name === '关羽')?.uniqueSkill, null);
});

test('战报快照记下本场条件部分有没有触发（特技跟着武将走：只看名字）', () => {
  const row = { famous: true, name: '马超', lead: 65, force: 50, wit: 50 } as AccountHeroRow;
  const triggered = battleBonusOf(row, 1300, { kind: 'faction_lair', faction: 'liangzhou' });
  assert.equal(triggered?.uniqueSkillTriggered, true);
  assert.equal(triggered?.uniqueSkillScale, 1);
  const notTriggered = battleBonusOf(row, 1300, { kind: 'faction_lair', faction: 'nanman' });
  assert.equal(notTriggered?.uniqueSkillTriggered, false);
  assert.equal(battleBonusOf(row, 1300)?.uniqueSkillTriggered, false, '不传战斗对象 = 不触发');
  // 统率摊薄与原有加成同口径
  const diluted = battleBonusOf(row, 2600, { kind: 'faction_city', faction: 'liangzhou' });
  assert.equal(diluted?.uniqueSkillScale, 0.5);
});

test('引擎按兵种与条件结算：常驻只加匹配兵种，条件对全军加成', () => {
  // 徐晃：攻城组 12% / 4%（只在攻城战生效），条件 凉州军 10% / 5%（对全军）
  const siegeArmy = { ballista: 120, siege_ram: 60 };
  const defenders = { swordsman: 400 };
  const xuhuang = { atkPercent: 0, defPercent: 0, uniqueSkill: uniqueSkillViewOf('徐晃'), uniqueSkillScale: 1 };
  const siegeBase = simulateBattle(siegeArmy, defenders, { siege: true, rng: seededRng(303) });
  const siegeResident = simulateBattle(siegeArmy, defenders, { siege: true, attackerHero: xuhuang, rng: seededRng(303) });
  const siegeConditional = simulateBattle(siegeArmy, defenders, {
    siege: true, attackerHero: { ...xuhuang, uniqueSkillTriggered: true }, rng: seededRng(303),
  });
  assert.ok(siegeResident.attacker.damage > siegeBase.attacker.damage, '常驻部分在攻城战里提高伤害');
  assert.ok(siegeConditional.attacker.damage > siegeResident.attacker.damage, '条件部分再对全军加成');
  // 非攻城战里攻城组不生效
  const fieldBase = simulateBattle(siegeArmy, defenders, { siege: false, rng: seededRng(303) });
  const fieldResident = simulateBattle(siegeArmy, defenders, { siege: false, attackerHero: xuhuang, rng: seededRng(303) });
  assert.equal(fieldResident.attacker.damage, fieldBase.attacker.damage);

  // 吕布：常驻只加成骑兵，步兵 / 远程只吃条件（6% / 3%）
  const mixed = { swordsman: 150, archer: 100 };
  const noCavalry = { swordsman: 400 };
  const lvbu = { atkPercent: 0, defPercent: 0, uniqueSkill: uniqueSkillViewOf('吕布'), uniqueSkillScale: 1 };
  const base = simulateBattle(mixed, noCavalry, { rng: seededRng(404) });
  const resident = simulateBattle(mixed, noCavalry, { attackerHero: lvbu, rng: seededRng(404) });
  const conditional = simulateBattle(mixed, noCavalry, {
    attackerHero: { ...lvbu, uniqueSkillTriggered: true }, rng: seededRng(404),
  });
  assert.equal(resident.attacker.damage, base.attacker.damage, '没有骑兵时常驻部分不生效');
  assert.ok(conditional.attacker.damage > resident.attacker.damage, '条件触发后步兵 / 远程也吃加成');
  // 不含特技时与旧口径完全一致
  const legacy = simulateBattle(mixed, noCavalry, {
    attackerHero: { atkPercent: 0, defPercent: 0, uniqueSkill: null }, rng: seededRng(404),
  });
  assert.deepEqual(legacy, base);
});

test('竞技场 / 将星塔：常驻部分满额生效，条件部分不触发', () => {
  const base: ArenaFighter = { name: 'Fighter', lead: 50, force: 50, wit: 50, level: 10, formation: 'balanced' };
  // 常驻骑兵组在均衡阵型（刀盾 + 弓箭）里不加成，所以吕布的胜率与无特技相同
  let withSkill = 0;
  let plain = 0;
  for (let i = 0; i < 200; i += 1) {
    if (fightRound({ ...base, uniqueSkill: uniqueSkillViewOf('吕布') }, base, seededRng(51_000 + i)).challengerWon) withSkill += 1;
    if (fightRound(base, base, seededRng(51_000 + i)).challengerWon) plain += 1;
  }
  assert.equal(withSkill, plain);
  // 孟获是步兵组：同样用步兵阵型时满额生效、明显更强（条件部分在竞技场里不触发，这里只测常驻）
  const infantry = { ...base, formation: 'infantry' as const };
  let meng = 0;
  let noSkill = 0;
  for (let i = 0; i < 400; i += 1) {
    if (fightRound({ ...infantry, uniqueSkill: uniqueSkillViewOf('孟获') }, infantry, seededRng(52_000 + i)).challengerWon) meng += 1;
    if (fightRound(infantry, infantry, seededRng(52_000 + i)).challengerWon) noSkill += 1;
  }
  assert.equal(noSkill, 200, '无特技的同阵型对局两边各赢一半');
  assert.ok(meng > noSkill, '常驻部分在竞技场里满额生效');
});

test('启动迁移把存量唯一名将的统率抬到 max(当前, 60)，只碰这 16 名、幂等', () => {
  const sql = HERO_SCHEMA_SQL.split('\n').filter((line) => line.includes('base_lead')).join('\n');
  assert.ok(sql.includes('SET base_lead = GREATEST(base_lead, 60), lead = GREATEST(lead, 60)'), '洗点基准与当前统率一起抬');
  // 抬过之后 base_lead >= 60，条件不再成立 —— 可重复执行
  assert.ok(sql.includes('WHERE famous AND base_lead < 60'), '只抬还没到 60 的行（幂等）');
  for (const name of UNIQUE_SKILL_HERO_NAMES) {
    assert.ok(sql.includes(`'${name}'`), `迁移应包含 ${name}`);
  }
  for (const name of WILD_FAMOUS_NAMES) {
    assert.ok(!sql.includes(`'${name}'`), `迁移不应包含在野名将 ${name}`);
  }
});
