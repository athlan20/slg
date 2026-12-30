// GET_CITIES_STATE（op 161，v149，AISLG-328；AISLG-378 改为无锁只读内存推演）：
// fetchRawCitiesData 在 readPool 上用集合查询取回所选城池原始快照后，在这里复用
// common/src/production.ts 的 computeCitySettlement 按 settled_at -> db_now 纯计算推进
// 产量 / 人口 / 野地储量，不开写事务、不加 FOR UPDATE、不回写 cities 或 world_tiles。

import type pg from 'pg';
import type { ArmyCounts, TroopKind } from '../../common/src/protocol';
import {
  computeArmyFoodUsePerHour,
  computeCitySettlement,
  productionPerHour,
  type BuildingLevels,
  type ProducedResource,
} from '../../common/src/production';
import { populationGrowthPerHour } from '../../common/src/rules';
import type { TechLevels } from '../../common/src/tech';
import { guardProductionPercent } from '../../common/src/hero';
import { expansionDecayMultiplier, fixedCityTierWeight } from '../../common/src/city-economy';
import { FAMOUS_PRODUCTION_BONUS_PERCENT } from '../../common/src/famous-city';
import type { TerritoryRow } from '../../common/src/world';
import {
  activeCityHarvestUntil,
  activeHarvestTileKeys,
  activeTileHarvestUntil,
} from '../../common/src/harvest-order';
import {
  applyReserveUpdates,
  territoryDisplayRates,
} from '../../common/src/wilderness-reserve';
import type { CitiesStateSelection } from '../../common/src/batch-cities';
import type { RecruitRow, BuildRow, MarchRow } from './views';
import { fetchRawCitiesData, type BatchAccountRow, type BatchCityRow, type BatchGuardRow } from './cities-state-data';


export interface BatchCitySnapshot {
  row: BatchCityRow;
  isMain: boolean;
  fixedCityId: number | null;
  effectName: string | null;
  levels: BuildingLevels;
  territory: TerritoryRow[];
  guard: BatchGuardRow | null;
  expansionMultiplier: number;
  army: ArmyCounts;
  queue: BuildRow[];
  recruitQueue: RecruitRow[];
  marches: MarchRow[];
  assistsOutCount: number;
  ralliesOutCount: number;
  inBattle: boolean;
  resources: Record<ProducedResource, number>;
  population: number;
  armyFoodUsePerHour: number;
  displayRates: Record<ProducedResource, number>;
  populationGrowthPerHour: number;
  harvestOrderUntil: string | null;
  harvestTileUntil: Map<string, Date>;
}

export interface LoadedCitiesState {
  account: BatchAccountRow;
  techs: TechLevels;
  mainCityId: string;
  cities: BatchCitySnapshot[];
}

export type CitiesStateLoadResult =
  | { kind: 'ok'; data: LoadedCitiesState }
  | { kind: 'invalid' }
  | { kind: 'internal' };

function addTroops(target: Partial<Record<TroopKind, number>>, troops: Partial<Record<TroopKind, number>> | null | undefined): void {
  for (const [troop, raw] of Object.entries(troops ?? {})) {
    const count = Math.floor(Number(raw ?? 0));
    if (count > 0) {
      target[troop as TroopKind] = (target[troop as TroopKind] ?? 0) + count;
    }
  }
}

export async function loadCitiesState(
  pool: pg.Pool,
  accountId: string,
  selection: CitiesStateSelection,
): Promise<CitiesStateLoadResult> {
  const raw = await fetchRawCitiesData(pool, accountId, selection);
  if (raw.kind !== 'ok') {
    return raw;
  }
  const data = raw.data;
  const { account, techs, mainCityId, fixedById, expansionWeight, nowDate } = data;
  const nowMs = nowDate.getTime();
  const luoyangBonusPercent = account.luoyang_holder ? 5 : 0;
  const snapshots: BatchCitySnapshot[] = [];

  for (const row of data.rows) {
    const levels = data.levelsByCity.get(row.id) ?? ({} as BuildingLevels);
    const territory = data.territoryByCity.get(row.id) ?? [];
    const guard = data.guardByCity.get(row.id) ?? null;
    const guardPercent = guard ? guardProductionPercent(guard.wit) : 0;
    const isMain = row.id === mainCityId;
    const fixedTier = fixedById.get(row.id);
    const expansionMultiplier = !isMain && fixedTier
      ? (fixedCityTierWeight(fixedTier) || 1) * expansionDecayMultiplier(expansionWeight)
      : 1;
    const bonusPercent = (row.famous_name ? FAMOUS_PRODUCTION_BONUS_PERCENT : 0) + luoyangBonusPercent;
    const army = data.armyByCity.get(row.id) as ArmyCounts;
    const marches = data.marchesByFrom.get(row.id) ?? [];
    const assists = data.assistsByCity.get(row.id) ?? [];
    const rallies = data.ralliesByCity.get(row.id) ?? [];
    const fieldTroops: Partial<Record<TroopKind, number>> = {};
    addTroops(fieldTroops, data.tileArmyByCity.get(row.id));
    for (const march of marches) addTroops(fieldTroops, march.troops);
    for (const assist of assists) addTroops(fieldTroops, assist.troops);
    for (const rally of rallies) addTroops(fieldTroops, rally.troops);
    const armyFoodUse = computeArmyFoodUsePerHour(army, fieldTroops, techs);

    const allHarvestRows = data.harvestByCity.get(row.id) ?? [];
    const settledAtMs = row.settled_at.getTime();
    const settlementHarvestRows = allHarvestRows.filter(
      (effect) => effect.starts_at.getTime() < nowMs && effect.ends_at.getTime() > settledAtMs,
    );
    const settled = computeCitySettlement({
      city: row,
      levels,
      now: nowDate,
      territory,
      foodUsePerHour: armyFoodUse,
      bonusPercent,
      techs,
      guardPercent,
      expansionMultiplier,
      harvestRows: settlementHarvestRows,
    });
    applyReserveUpdates(territory, settled.reserves.updates);

    const territoryKeys = new Set(territory.map((tile) => `${tile.x},${tile.y}`));
    const activeRows = allHarvestRows.filter(
      (effect) =>
        effect.starts_at.getTime() <= nowMs &&
        effect.ends_at.getTime() > nowMs &&
        (effect.target_type === 'city' || (effect.x !== null && effect.y !== null && territoryKeys.has(`${effect.x},${effect.y}`))),
    );
    const cityHarvestUntil = activeCityHarvestUntil(activeRows, row.id, nowDate);
    const tileHarvestUntil = activeTileHarvestUntil(activeRows, row.id, nowDate);
    const boostedKeys = activeHarvestTileKeys(activeRows, nowDate);
    const displayRates = productionPerHour(
      levels,
      territoryDisplayRates(territory, boostedKeys),
      bonusPercent,
      techs,
      guardPercent,
      expansionMultiplier,
      cityHarvestUntil !== null,
    );
    const growthPerHour = populationGrowthPerHour(levels.house) * expansionMultiplier;
    snapshots.push({
      row,
      isMain,
      fixedCityId: data.fixedCityIdByCity.get(row.id) ?? null,
      effectName: data.effectNameByCity.get(row.id) ?? null,
      levels,
      territory,
      guard,
      expansionMultiplier,
      army,
      queue: data.buildsByCity.get(row.id) ?? [],
      recruitQueue: data.recruitsByCity.get(row.id) ?? [],
      marches,
      assistsOutCount: assists.length,
      ralliesOutCount: rallies.length,
      inBattle: data.inBattle.has(row.id),
      resources: settled.resources,
      population: settled.population,
      armyFoodUsePerHour: armyFoodUse,
      displayRates,
      populationGrowthPerHour: growthPerHour,
      harvestOrderUntil: cityHarvestUntil ? cityHarvestUntil.toISOString() : null,
      harvestTileUntil: tileHarvestUntil,
    });
  }

  return { kind: 'ok', data: { account, techs, mainCityId, cities: snapshots } };
}
