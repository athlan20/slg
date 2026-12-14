// AISLG-313：用真实结算入口跑旧墙与候选墙的配对模拟。用法：npm exec -- tsx scripts/pvp-wall-calibration.ts [400]
import { seededRng } from '../common/src/arena';
import { armyPower, pvpWallDefensePercent, resolveBattle, wallDefensePercent } from '../common/src/battle';
import { towerStats } from '../common/src/building-effects';
import type { DefenseStock } from '../common/src/city-defense';
import { famousWallExtraPercent } from '../common/src/famous-effects';
import { armyTotal } from '../common/src/hero';
import type { TroopKind } from '../common/src/protocol';
import { combatTechBonus, defenseExtraPercent } from '../common/src/tech';

type Army = Partial<Record<TroopKind, number>>;
type Mix = Array<{ kind: TroopKind; weight: number }>;

const RUNS = Number(process.argv[2] ?? 400);
if (!Number.isSafeInteger(RUNS) || RUNS < 1) throw new Error('每组局数必须是正整数');

const SEED = 20261214;
const DEFENDER: Army = { swordsman: 900, archer: 350, pikeman: 200, ballista: 50 };
const DEFENSES: DefenseStock = { trap: 240, chevaux: 180, rolling_log: 120, boulder: 60 };
const TECHS = { defense: 10, combat: 10, protection: 10, riding: 10, archery: 10 };
const MIXES: Record<string, Mix> = {
  步弓骑: [
    { kind: 'swordsman', weight: 40 }, { kind: 'archer', weight: 30 },
    { kind: 'pikeman', weight: 10 }, { kind: 'iron_cavalry', weight: 20 },
  ],
  弓弩: [{ kind: 'swordsman', weight: 20 }, { kind: 'archer', weight: 50 }, { kind: 'ballista', weight: 30 }],
};

function buildAttacker(mix: Mix, ratio: number, ramShare: number): Army {
  const units = Math.round(armyTotal(DEFENDER) * ratio);
  const rams = Math.round(units * ramShare / 100);
  const others = units - rams;
  const army: Army = { siege_ram: rams };
  let weight = 0;
  let allocated = 0;
  for (const entry of mix) {
    weight += entry.weight;
    const throughCurrentKind = Math.round(others * weight / 100);
    army[entry.kind] = throughCurrentKind - allocated;
    allocated = throughCurrentKind;
  }
  return army;
}

interface Scenario {
  wallLevel: number;
  mix: string;
  unitRatio: number;
  ramShare: number;
  noTower?: boolean;
  noDefenses?: boolean;
}

function compare(scenario: Scenario): string {
  const { wallLevel, mix, unitRatio, ramShare, noTower, noDefenses } = scenario;
  const attacker = buildAttacker(MIXES[mix], unitRatio, ramShare);
  const extra = defenseExtraPercent(TECHS) + (wallLevel > 20 ? famousWallExtraPercent('洛阳') : 0);
  const oldWall = wallDefensePercent(wallLevel, extra);
  const newWall = pvpWallDefensePercent(wallLevel, extra);
  const options = {
    siege: true,
    tower: noTower ? null : towerStats(20),
    defenses: noDefenses ? null : DEFENSES,
    attackerTech: combatTechBonus(TECHS),
    defenderTech: combatTechBonus(TECHS),
  };
  const metrics = [oldWall, newWall].map((wallDefensePercent) => {
    let wins = 0;
    let attackerLosses = 0;
    let defenderLosses = 0;
    for (let run = 0; run < RUNS; run += 1) {
      const result = resolveBattle(attacker, DEFENDER, { ...options, wallDefensePercent, rng: seededRng(SEED + run) });
      wins += Number(result.attackerWon);
      attackerLosses += armyTotal(result.attacker.losses);
      defenderLosses += armyTotal(result.defender.losses);
    }
    return { winRate: 100 * wins / RUNS, attackerLosses: attackerLosses / RUNS, defenderLosses: defenderLosses / RUNS };
  });
  const winRate = metrics.map((metric) => `${metric.winRate.toFixed(1)}%`).join(' → ');
  const attackLoss = metrics.map((metric) => metric.attackerLosses.toFixed(1)).join(' → ');
  const defendLoss = metrics.map((metric) => metric.defenderLosses.toFixed(1)).join(' → ');
  const powerRatio = armyPower(attacker) / armyPower(DEFENDER);
  const wall = `${wallLevel} 级${wallLevel > 20 ? '洛阳' : ''} (${oldWall}% → ${newWall}%)`;
  const defense = `${noTower ? 0 : 20} / ${noDefenses ? 0 : 600}`;
  return `| ${wall} | ${defense} | ${mix} | ${unitRatio.toFixed(2)} | ${powerRatio.toFixed(2)} | ${ramShare}% | ${winRate} | ${attackLoss} | ${defendLoss} |`;
}

console.log(`每组 ${RUNS} 对；随机种子 ${SEED}–${SEED + RUNS - 1}；合成场景。\n`);
console.log('| 城墙及减伤 | 箭塔等级 / 器械数 | 攻方配兵 | 人数比 | 战力比 | 冲车占比 | 攻方胜率 | 场均攻方战损 | 场均守方战损 |');
console.log('| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |');

for (const mix of Object.keys(MIXES)) {
  for (const unitRatio of [1.1, 1.4, 1.7]) {
    for (const ramShare of [0, 5, 10]) {
      console.log(compare({ wallLevel: 20, mix, unitRatio, ramShare }));
    }
  }
}

const comparison = { mix: '步弓骑', unitRatio: 1.4, ramShare: 5 };
for (const wallLevel of [10, 11, 15, 25]) {
  console.log(compare({ ...comparison, wallLevel }));
}
console.log(compare({ ...comparison, wallLevel: 20, noTower: true }));
console.log(compare({ ...comparison, wallLevel: 20, noDefenses: true }));
