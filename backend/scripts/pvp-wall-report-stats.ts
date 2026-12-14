// AISLG-313：本地汇总 GET_BATTLE_REPORTS 导出的 data.reports 数组，只输出分箱后的统计。
// 用法：npm exec -- tsx scripts/pvp-wall-report-stats.ts <reports.json> [双方最低参考战力]
import { readFileSync } from 'node:fs';
import { armyPower } from '../common/src/battle';
import { armyTotal } from '../common/src/hero';
import { isTroopKind, type TroopKind } from '../common/src/protocol';

type Army = Partial<Record<TroopKind, number>>;

interface Sample {
  won: boolean;
  attackerLosses: number;
  defenderLosses: number;
  attackerLossRate: number;
  defenderLossRate: number | null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readArmy(value: unknown, index: number): Army {
  const fields = record(value);
  if (!fields) throw new Error(`第 ${index + 1} 条战报缺少编成或战损`);
  const army: Army = {};
  for (const [kind, count] of Object.entries(fields)) {
    if (!isTroopKind(kind) || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new Error(`第 ${index + 1} 条战报的兵种或数量无效`);
    }
    army[kind] = count;
  }
  return army;
}

function ratioBand(ratio: number): string {
  if (ratio < 1) return '<1×';
  if (ratio < 1.5) return '1–<1.5×';
  if (ratio < 2) return '1.5–<2×';
  return '≥2×';
}

function ramBand(percent: number): string {
  if (percent === 0) return '0%';
  if (percent < 5) return '>0–<5%';
  if (percent < 10) return '5–<10%';
  return '≥10%';
}

function printGroup(label: string, samples: Sample[]): void {
  const sum = (field: keyof Sample) => samples.reduce((total, sample) => total + Number(sample[field] ?? 0), 0);
  const count = samples.length;
  const defenderCount = samples.filter((sample) => sample.defenderLossRate !== null).length;
  const defenderRate = defenderCount ? `${(100 * sum('defenderLossRate') / defenderCount).toFixed(1)}%` : '—';
  console.log(`| ${label} | ${count} | ${(100 * sum('won') / count).toFixed(1)}% | ${(sum('attackerLosses') / count).toFixed(1)} | ${(100 * sum('attackerLossRate') / count).toFixed(1)}% | ${(sum('defenderLosses') / count).toFixed(1)} | ${defenderRate} |`);
}

function main(): void {
  const path = process.argv[2];
  const minPower = Number(process.argv[3] ?? 0);
  if (!path || !Number.isSafeInteger(minPower) || minPower < 0) {
    throw new Error('用法：npm exec -- tsx scripts/pvp-wall-report-stats.ts <reports.json> [双方最低参考战力]');
  }
  let reports: unknown;
  try {
    reports = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('无法读取战报 JSON');
  }
  if (!Array.isArray(reports)) throw new Error('输入须是由 data.reports 合成的 JSON 数组');

  const seen = new Set<number>();
  const groups = new Map<string, Sample[]>();
  for (const [index, value] of reports.entries()) {
    const report = record(value);
    if (!report) throw new Error(`第 ${index + 1} 条战报格式无效`);
    if (report.role !== 'attacker' || (report.kind !== 'pvp_raid' && report.kind !== 'pvp_conquest')) continue;
    const { id, won, kind } = report;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || typeof won !== 'boolean') {
      throw new Error(`第 ${index + 1} 条战报缺少有效的 id 或胜负`);
    }
    if (seen.has(id)) continue;
    seen.add(id);

    const attacker = record(report.attacker);
    const defender = record(report.defender);
    const attackerArmy = readArmy(attacker?.troops, index);
    const defenderArmy = readArmy(defender?.troops, index);
    const attackerUnits = armyTotal(attackerArmy);
    const defenderUnits = armyTotal(defenderArmy);
    const attackerPower = armyPower(attackerArmy);
    const defenderPower = armyPower(defenderArmy);
    if (attackerUnits === 0 || attackerPower < minPower || defenderPower < minPower) continue;

    const attackerLosses = armyTotal(readArmy(attacker?.losses, index));
    const defenderLosses = armyTotal(readArmy(defender?.losses, index));
    const ramPercent = 100 * (attackerArmy.siege_ram ?? 0) / attackerUnits;
    const label = `${kind === 'pvp_raid' ? '掠夺' : '征服'} / ${defenderPower ? ratioBand(attackerPower / defenderPower) : '无驻军'} / ${ramBand(ramPercent)}`;
    const samples = groups.get(label) ?? [];
    samples.push({
      won,
      attackerLosses,
      defenderLosses,
      attackerLossRate: attackerLosses / attackerUnits,
      defenderLossRate: defenderUnits ? defenderLosses / defenderUnits : null,
    });
    groups.set(label, samples);
  }

  console.log(`双方最低参考战力 ${minPower}。\n`);
  if (!groups.size) {
    console.log('没有符合条件的玩家攻城战报。');
    return;
  }
  const publishable = [...groups].filter(([, samples]) => samples.length >= 5);
  if (publishable.length < groups.size) console.log('少于 5 场的分组已隐藏。\n');
  if (!publishable.length) return;
  console.log('| 类别 / 攻守参考战力比 / 开战时冲车占比 | 样本 | 攻方胜率 | 攻方场均战损 | 攻方场均战损率 | 守方场均战损 | 守方场均战损率 |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const [label, samples] of publishable.sort(([a], [b]) => a.localeCompare(b))) printGroup(label, samples);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : '战报统计失败');
  process.exitCode = 1;
}
