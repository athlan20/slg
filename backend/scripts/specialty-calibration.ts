import { FORMATION_KINDS, type FormationKind } from '../common/src/army-formation';
import { fightRound, seededRng, type ArenaFighter } from '../common/src/arena';
import { HERO_SPECIALTIES } from '../common/src/hero-specialty';
import { UNIQUE_SKILLS, uniqueSkillViewOf } from '../common/src/hero-unique-skill';

const runs = 400;
const base: ArenaFighter = { name: 'Calibration', lead: 50, force: 50, wit: 50, level: 10 };
const results: Record<string, Record<string, number>> = {};
for (const attack of FORMATION_KINDS) {
  results[attack] = {};
  for (const defend of FORMATION_KINDS) {
    let wins = 0;
    for (let i = 0; i < runs; i++) {
      if (fightRound({ ...base, formation: attack }, { ...base, formation: defend }, seededRng(10_000 + i)).challengerWon) wins++;
    }
    results[attack][defend] = Math.round(wins / runs * 1000) / 10;
  }
}
process.stdout.write(JSON.stringify({ runs, formationWinRates: results }, null, 2) + '\n');
// Each specialty is measured with its matching template against the same army without a specialty,
// averaged over both seats. Siege only applies in sieges and is not covered by arena duels.
const matching: Record<string, FormationKind> = { infantry: 'infantry', ranged: 'ranged', cavalry: 'cavalry', assault: 'balanced', defense: 'balanced' };
for (const specialty of HERO_SPECIALTIES) {
  const formation = matching[specialty];
  if (!formation) continue;
  let wins = 0;
  for (let i = 0; i < runs; i++) {
    if (fightRound({ ...base, formation, specialty }, { ...base, formation }, seededRng(20_000 + i)).challengerWon) wins++;
    if (!fightRound({ ...base, formation }, { ...base, formation, specialty }, seededRng(20_000 + i)).challengerWon) wins++;
  }
  process.stdout.write(`${specialty}: ${Math.round(wins / (runs * 2) * 1000) / 10}% vs the same ${formation} army without a specialty\n`);
}

// v120（AISLG-272；v158 原名城 8 名合入在野）：8 名唯一名将的专属特技——常驻部分在竞技场下的胜率（结构同上面的普通特长标定：
// 按匹配阵型对同兵力无特长军队、两边轮换取平均）。攻城组只在攻城战生效、骑兵组在竞技场模板里人数太少，
// 这两组的竞技场数字不能用来标定（与普通特长的攻城 / 骑兵同一个已知限制）。
const uniqueMatching: Record<string, FormationKind> = { infantry: 'infantry', ranged: 'ranged', cavalry: 'cavalry', combat: 'balanced' };
for (const [hero, rule] of Object.entries(UNIQUE_SKILLS)) {
  const formation = uniqueMatching[rule.troopGroup] ?? 'balanced';
  const view = uniqueSkillViewOf(hero);
  let wins = 0;
  for (let i = 0; i < runs; i++) {
    if (fightRound({ ...base, formation, uniqueSkill: view }, { ...base, formation }, seededRng(30_000 + i)).challengerWon) wins++;
    if (!fightRound({ ...base, formation }, { ...base, formation, uniqueSkill: view }, seededRng(30_000 + i)).challengerWon) wins++;
  }
  process.stdout.write(`${hero} ${rule.name}: ${Math.round(wins / (runs * 2) * 1000) / 10}% (${rule.troopGroup} ${rule.atkPercent}%/${rule.defPercent}%) vs the same ${formation} army without the unique skill\n`);
}
