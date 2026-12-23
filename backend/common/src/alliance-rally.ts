// 联盟集结纯规则（v167，AISLG-348）：
// - 权限判断（leader / vice）；
// - 多方合并编成、总兵力、冲车占比与预计城防伤害/波数；
// - 同步到达时长（各队单队耗时取最大值）；
// - 同兵种伤亡按开战数量比例分摊（余数归主攻/首个成员，与 city_assist 同口径）；
// - 掠夺资源按幸存部队有效负重比例分摊（余数归最大负重或首个有负重成员）；
// - 俘虏按各方参战单位数占比分摊（余数归首个成员）。

import { RESOURCE_KEYS, TROOP_KINDS, type ArmyCounts, type Resources, type TroopKind } from './protocol';
import { fullArmy } from './city-assist';
import { TROOP_POPULATION } from './troop-counter';
import { DURABILITY_MAX, siegeDamage } from './protection';
import { emptyResources } from './loot-cap';
import { RALLY_GATHER_TTL_MS, type AllianceRallySummaryView } from './protocol-alliance-rally';
import type { CombatTechBonus } from './battle-engine';

/** 联盟集结管理权限：仅盟主 / 副盟主 */
export function isRallyManager(role: string | null | undefined): boolean {
  return role === 'leader' || role === 'vice';
}

/** 集结待命过期时刻（现实时间 + 2 小时，不随 time_scale 缩放） */
export function rallyExpiresAt(now: Date = new Date()): Date {
  return new Date(now.getTime() + RALLY_GATHER_TTL_MS);
}

/** 单支参战队伍（纯函数计算输入） */
export interface RallyParty {
  id: string;
  accountId: string;
  fromCityId: string;
  troops: Partial<Record<TroopKind, number>>;
}

/** 合并攻方各队伍兵力 */
export function mergeRallyTroops(parties: readonly RallyParty[]): ArmyCounts {
  const merged = fullArmy({});
  for (const party of parties) {
    for (const kind of TROOP_KINDS) {
      merged[kind] += Math.max(0, Math.floor(party.troops[kind] ?? 0));
    }
  }
  return merged;
}

/** 单支队伍的总兵力与人口 */
export function partyStats(troops: Partial<Record<TroopKind, number>>): {
  units: number;
  population: number;
  ramCount: number;
  ramPop: number;
} {
  let units = 0;
  let population = 0;
  let ramCount = 0;
  let ramPop = 0;
  for (const kind of TROOP_KINDS) {
    const count = Math.max(0, Math.floor(troops[kind] ?? 0));
    if (count <= 0) continue;
    const pop = count * TROOP_POPULATION[kind];
    units += count;
    population += pop;
    if (kind === 'siege_ram') {
      ramCount += count;
      ramPop += pop;
    }
  }
  return { units, population, ramCount, ramPop };
}

/** 按最慢队伍对齐的统一行军秒数（无队伍返回 null） */
export function slowestTravelSeconds(travels: readonly number[]): number | null {
  if (travels.length === 0) return null;
  let max = 0;
  for (const secs of travels) {
    if (secs > max) max = secs;
  }
  return Math.max(1, Math.ceil(max));
}

/** 计算集结实时汇总（主数值基于已到位队伍，另附在途队伍数 / 兵力 / 冲车与集合点到目标的统一行军秒数） */
export function buildRallySummary(
  members: ReadonlyArray<{
    troops: Partial<Record<TroopKind, number>>;
    travelSeconds: number;
    status?: 'marching_to_rally' | 'arrived';
  }>,
  targetDurability: number | null,
  marchFromRallySeconds?: number | null,
): AllianceRallySummaryView {
  const arrived = members.filter((m) => (m.status ?? 'arrived') === 'arrived');
  const inTransit = members.filter((m) => m.status === 'marching_to_rally');
  const totalTroops = mergeRallyTroops(
    arrived.map((m, i) => ({ id: String(i), accountId: '', fromCityId: '', troops: m.troops })),
  );
  const inTransitTroops = mergeRallyTroops(
    inTransit.map((m, i) => ({ id: String(i), accountId: '', fromCityId: '', troops: m.troops })),
  );
  const { units: totalUnits, population: totalPopulation, ramCount, ramPop } = partyStats(totalTroops);
  const { units: inTransitUnits, ramCount: inTransitRamCount } = partyStats(inTransitTroops);
  const ramCountRatio = totalUnits > 0 ? ramCount / totalUnits : 0;
  const ramPopRatio = totalPopulation > 0 ? ramPop / totalPopulation : 0;
  const { damage: estimatedSiegeDamage, ramBonus: estimatedRamBonus } = siegeDamage(ramCount, totalUnits);
  const estimatedWavesFullWall = estimatedSiegeDamage > 0 ? Math.ceil(DURABILITY_MAX / estimatedSiegeDamage) : 0;
  const estimatedWavesCurrent =
    targetDurability !== null && estimatedSiegeDamage > 0
      ? Math.max(1, Math.ceil(Math.max(0, targetDurability) / estimatedSiegeDamage))
      : null;
  const unifiedSeconds =
    marchFromRallySeconds !== undefined
      ? marchFromRallySeconds
      : slowestTravelSeconds(arrived.map((m) => m.travelSeconds));
  return {
    totalUnits,
    totalPopulation,
    totalTroops,
    ramCount,
    ramPopulation: ramPop,
    ramCountRatio,
    ramPopRatio,
    estimatedSiegeDamage,
    estimatedRamBonus,
    estimatedWavesFullWall,
    estimatedWavesCurrent,
    marchFromRallySeconds: unifiedSeconds,
    arrivedCount: arrived.length,
    marchingToRallyCount: inTransit.length,
    inTransitUnits,
    inTransitRamCount,
    slowestTravelSeconds: unifiedSeconds,
  };
}

/** 按各方兵力加权的科技乘数（与 city_assist 同口径：引擎单侧只有一个科技槽） */
export function weightedRallyTechBonus(
  entries: ReadonlyArray<{ units: number; bonus: CombatTechBonus | null }>,
): CombatTechBonus | null {
  const totalUnits = entries.reduce((sum, e) => sum + Math.max(0, e.units), 0);
  if (totalUnits <= 0) return null;
  const weighted = (key: keyof CombatTechBonus): number =>
    entries.reduce((sum, e) => sum + (e.bonus?.[key] ?? 0) * Math.max(0, e.units), 0) / totalUnits;
  const atkPercent = weighted('atkPercent');
  const defPercent = weighted('defPercent');
  const cavalrySpeedPercent = weighted('cavalrySpeedPercent');
  const rangedRangePercent = weighted('rangedRangePercent');
  if (atkPercent <= 0 && defPercent <= 0 && cavalrySpeedPercent <= 0 && rangedRangePercent <= 0) {
    return null;
  }
  return { atkPercent, defPercent, cavalrySpeedPercent, rangedRangePercent };
}

/**
 * 合并攻方伤亡拆分（纯函数）：
 * - 按同兵种开战数量占比向下取整分摊到各参战队伍；
 * - 取整余数归 leadPartyId（若为空或超出开战数则顺延给仍有余量的成员，确保守恒且不超开战数量）。
 */
export function splitRallyLosses(
  parties: readonly RallyParty[],
  losses: Partial<Record<TroopKind, number>>,
  leadPartyId?: string | null,
): Map<string, ArmyCounts> {
  const result = new Map<string, ArmyCounts>();
  for (const party of parties) {
    result.set(party.id, fullArmy({}));
  }
  if (parties.length === 0) return result;
  const leadIndex = leadPartyId ? parties.findIndex((p) => p.id === leadPartyId) : -1;
  const primaryIdx = leadIndex >= 0 ? leadIndex : 0;

  for (const kind of TROOP_KINDS) {
    const totalLoss = Math.max(0, Math.floor(losses[kind] ?? 0));
    if (totalLoss <= 0) continue;
    const counts = parties.map((p) => Math.max(0, Math.floor(p.troops[kind] ?? 0)));
    const total = counts.reduce((sum, n) => sum + n, 0);
    if (total <= 0) continue;

    let allocated = 0;
    const shares = counts.map((count) => {
      const share = Math.min(count, Math.floor((totalLoss * count) / total));
      allocated += share;
      return share;
    });
    let remainder = Math.min(total, totalLoss) - allocated;
    // 余数优先归主攻 / 首个成员，其次按顺序分给尚有余量的成员
    const order = [primaryIdx, ...parties.map((_, i) => i).filter((i) => i !== primaryIdx)];
    for (const idx of order) {
      if (remainder <= 0) break;
      const room = counts[idx] - shares[idx];
      if (room > 0) {
        const give = Math.min(room, remainder);
        shares[idx] += give;
        remainder -= give;
      }
    }
    for (let i = 0; i < parties.length; i += 1) {
      const bucket = result.get(parties[i].id)!;
      bucket[kind] = shares[i];
    }
  }
  return result;
}

/**
 * 掠夺资源按幸存部队有效负重比例分摊（纯函数）：
 * - 每种资源按 floor(amount × carry_i / totalCarry) 分摊；
 * - 取整余数归 leadPartyId（若其负重 > 0），否则归首个负重 > 0 的成员；
 * - 若 totalCarry <= 0，全部返回 0。
 */
export function splitRallyLoot(
  entries: ReadonlyArray<{ id: string; carry: number }>,
  loot: Resources,
  leadPartyId?: string | null,
): Map<string, Resources> {
  const result = new Map<string, Resources>();
  for (const entry of entries) {
    result.set(entry.id, emptyResources());
  }
  const active = entries.filter((e) => e.carry > 0);
  const totalCarry = active.reduce((sum, e) => sum + e.carry, 0);
  if (totalCarry <= 0) return result;

  const leadEntry = leadPartyId ? active.find((e) => e.id === leadPartyId) : undefined;
  const remainderTargetId = leadEntry ? leadEntry.id : active[0].id;

  for (const key of RESOURCE_KEYS) {
    const amount = Math.max(0, Math.floor(loot[key] ?? 0));
    if (amount <= 0) continue;
    let allocated = 0;
    for (const entry of active) {
      const share = Math.floor((amount * entry.carry) / totalCarry);
      result.get(entry.id)![key] = share;
      allocated += share;
    }
    const remainder = amount - allocated;
    if (remainder > 0) {
      result.get(remainderTargetId)![key] += remainder;
    }
  }
  return result;
}

/** 按各方开战单位数比例分摊俘虏（余数归 leadPartyId / 首个成员） */
export function splitRallyCaptives(
  entries: ReadonlyArray<{ id: string; units: number }>,
  captives: ArmyCounts,
  leadPartyId?: string | null,
): Map<string, ArmyCounts> {
  const result = new Map<string, ArmyCounts>();
  for (const entry of entries) {
    result.set(entry.id, fullArmy({}));
  }
  const active = entries.filter((e) => e.units > 0);
  const totalUnits = active.reduce((sum, e) => sum + e.units, 0);
  if (totalUnits <= 0) return result;

  const leadEntry = leadPartyId ? active.find((e) => e.id === leadPartyId) : undefined;
  const remainderTargetId = leadEntry ? leadEntry.id : active[0].id;

  for (const kind of TROOP_KINDS) {
    const amount = Math.max(0, Math.floor(captives[kind] ?? 0));
    if (amount <= 0) continue;
    let allocated = 0;
    for (const entry of active) {
      const share = Math.floor((amount * entry.units) / totalUnits);
      result.get(entry.id)![kind] = share;
      allocated += share;
    }
    const remainder = amount - allocated;
    if (remainder > 0) {
      result.get(remainderTargetId)![kind] += remainder;
    }
  }
  return result;
}

/** 集结单队行军进度中撤回时的原地折返时长估算（按已走比例，至少 1 秒） */
export function recallReturnSeconds(
  launchedAt: Date,
  arriveAt: Date,
  now: Date,
): number {
  const totalMs = Math.max(1000, arriveAt.getTime() - launchedAt.getTime());
  const elapsedMs = Math.max(1000, Math.min(totalMs, now.getTime() - launchedAt.getTime()));
  return Math.max(1, Math.ceil(elapsedMs / 1000));
}

/** 计算第一段在途部队原地折返时的当前插值坐标（供返程行军落位） */
export function interpolateRallyPosition(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  startedAt: Date | null,
  arriveAt: Date | null,
  now: Date,
): { x: number; y: number } {
  if (!startedAt || !arriveAt) {
    return { x: fromX, y: fromY };
  }
  const totalMs = Math.max(1, arriveAt.getTime() - startedAt.getTime());
  const ratio = Math.max(0, Math.min(1, (now.getTime() - startedAt.getTime()) / totalMs));
  return {
    x: Math.round(fromX + (toX - fromX) * ratio),
    y: Math.round(fromY + (toY - fromY) * ratio),
  };
}
