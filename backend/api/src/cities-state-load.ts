// GET_CITIES_STATE（op 161，v149，AISLG-328）的单事务结算：
// fetchRawCitiesData 用集合查询取回所选城池快照后，在这里按 GET_STATE 同口径把产量 / 人口 / 野地储量
// 推进到事务时刻并批量落库（cities 一条 UPDATE、world_tiles 一条 UPDATE），不逐城查询 / 不逐城开事务。

import type pg from 'pg';
import type { ArmyCounts, TroopKind } from '../../common/src/protocol';
import {
  accruePopulation,
  accrueProduction,
  boostPercentOf,
  expansionRateFactor,
  FIELD_TROOP_FOOD_MULTIPLIER,
  productionPerHour,
  PRODUCED_KEYS,
  storageCaps,
  type BuildingLevels,
  type ProducedResource,
} from '../../common/src/production';
import { armyFoodUsePerHour as armyFoodOf } from '../../common/src/troops';
import { popCap, populationGrowthPerHour } from '../../common/src/rules';
import { scaledRate } from '../../common/src/time-scale';
import { supplyReductionPercent } from '../../common/src/tech';
import type { TechLevels } from '../../common/src/tech';
import { guardProductionPercent } from '../../common/src/hero';
import { expansionDecayMultiplier, fixedCityTierWeight } from '../../common/src/city-economy';
import { FAMOUS_PRODUCTION_BONUS_PERCENT } from '../../common/src/famous-city';
import { territoryBonusRates, type TerritoryRow } from '../../common/src/world';
import {
  applyReserveUpdates,
  settleTerritoryReserves,
  territoryDisplayRates,
} from '../../common/src/wilderness-reserve';
import { emitReserveDepletions, persistTileReserves } from '../../common/src/wilderness-reserve-db';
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
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const raw = await fetchRawCitiesData(client, accountId, selection);
    if (raw.kind !== 'ok') {
      await client.query('ROLLBACK');
      return raw;
    }
    const data = raw.data;
    const { account, techs, mainCityId, fixedById, expansionWeight, nowDate } = data;
    const luoyangBonusPercent = account.luoyang_holder ? 5 : 0;
    const supplyPercent = supplyReductionPercent(techs);
    const snapshots: BatchCitySnapshot[] = [];
    const cityUpdates: Array<{
      id: string;
      resources: Record<ProducedResource, number>;
      nextRems: Record<ProducedResource, number>;
      population: number;
      populationRem: number;
      settledAt: Date;
    }> = [];
    const reserveUpdates: Array<{ x: number; y: number; reserve: number; reserveAt: Date; emptyAt: Date | null }> = [];
    const depletions: Array<{ cityId: string; settle: ReturnType<typeof settleTerritoryReserves> }> = [];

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
      const grossFood = armyFoodOf(army) + FIELD_TROOP_FOOD_MULTIPLIER * armyFoodOf(fieldTroops);
      const armyFoodUse = scaledRate(grossFood * (1 - supplyPercent / 100));

      const settlementRates = productionPerHour(
        levels,
        territoryBonusRates(territory),
        bonusPercent,
        techs,
        guardPercent,
        expansionMultiplier,
      );
      const caps = storageCaps(levels, techs);
      const reserves = settleTerritoryReserves(territory, row.settled_at, nowDate);
      const gather: Partial<Record<ProducedResource, number>> = {};
      for (const key of PRODUCED_KEYS) {
        const amount = reserves.gather[key] ?? 0;
        if (amount > 0) {
          const percent = boostPercentOf(key, bonusPercent, techs, guardPercent);
          gather[key] = ((amount * (100 + percent)) / 100) * expansionRateFactor(key, expansionMultiplier);
        }
      }
      const rems = {
        gold: row.gold_rem,
        food: row.food_rem,
        wood: row.wood_rem,
        stone: row.stone_rem,
        iron: row.iron_rem,
      };
      const current = { gold: row.gold, wood: row.wood, food: row.food, stone: row.stone, iron: row.iron };
      const elapsed = nowDate.getTime() - row.settled_at.getTime();
      const { gains, rems: nextRems } = accrueProduction(
        settlementRates,
        rems,
        elapsed,
        caps,
        current,
        armyFoodUse,
        gather,
      );
      const resources = {
        gold: row.gold + gains.gold,
        wood: row.wood + gains.wood,
        food: row.food + gains.food,
        stone: row.stone + gains.stone,
        iron: row.iron + gains.iron,
      };
      const growthPerHour = populationGrowthPerHour(levels.house) * expansionMultiplier;
      const population = accruePopulation(
        row.population,
        row.population_rem,
        growthPerHour,
        popCap(levels.house),
        elapsed,
      );
      applyReserveUpdates(territory, reserves.updates);
      reserveUpdates.push(...reserves.updates);
      if (reserves.depletions.length > 0) {
        depletions.push({ cityId: row.id, settle: reserves });
      }
      const displayRates = productionPerHour(
        levels,
        territoryDisplayRates(territory),
        bonusPercent,
        techs,
        guardPercent,
        expansionMultiplier,
      );
      cityUpdates.push({
        id: row.id,
        resources,
        nextRems: nextRems as Record<ProducedResource, number>,
        population: population.current,
        populationRem: population.rem,
        settledAt: nowDate,
      });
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
        resources,
        population: population.current,
        armyFoodUsePerHour: armyFoodUse,
        displayRates,
        populationGrowthPerHour: growthPerHour,
      });
    }

    await client.query(
      `UPDATE cities c
       SET gold = v.gold, wood = v.wood, food = v.food, stone = v.stone, iron = v.iron,
           gold_rem = v.gold_rem, food_rem = v.food_rem, wood_rem = v.wood_rem,
           stone_rem = v.stone_rem, iron_rem = v.iron_rem,
           population = v.population, population_rem = v.population_rem, settled_at = v.settled_at
       FROM unnest(
         $1::uuid[], $2::int[], $3::int[], $4::int[], $5::int[], $6::int[],
         $7::int[], $8::int[], $9::int[], $10::int[], $11::int[],
         $12::int[], $13::int[], $14::timestamptz[]
       ) AS v(id, gold, wood, food, stone, iron, gold_rem, food_rem, wood_rem, stone_rem, iron_rem,
              population, population_rem, settled_at)
       WHERE c.id = v.id`,
      [
        cityUpdates.map((u) => u.id),
        cityUpdates.map((u) => u.resources.gold),
        cityUpdates.map((u) => u.resources.wood),
        cityUpdates.map((u) => u.resources.food),
        cityUpdates.map((u) => u.resources.stone),
        cityUpdates.map((u) => u.resources.iron),
        cityUpdates.map((u) => u.nextRems.gold),
        cityUpdates.map((u) => u.nextRems.food),
        cityUpdates.map((u) => u.nextRems.wood),
        cityUpdates.map((u) => u.nextRems.stone),
        cityUpdates.map((u) => u.nextRems.iron),
        cityUpdates.map((u) => u.population),
        cityUpdates.map((u) => u.populationRem),
        cityUpdates.map((u) => u.settledAt),
      ],
    );
    await persistTileReserves(client, reserveUpdates);
    for (const entry of depletions) {
      await emitReserveDepletions(client, entry.cityId, entry.settle);
    }
    await client.query('COMMIT');
    return { kind: 'ok', data: { account, techs, mainCityId, cities: snapshots } };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
