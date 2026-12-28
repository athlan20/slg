// GET_CITIES_STATE（op 161，v149，AISLG-328）的响应组装：把批量结算后的快照映射成紧凑经营视图。
// 字段与 GET_STATE 的 city 同名同口径（views.ts 的 toCityView），但账号公共信息只放 account 一次，
// 不下发 territory / costs / levelMax / defenses / assistIn / assistOut / stratagems / 伤兵营三池。

import {
  type CitiesStateAccountView,
  type CityOperatingStateView,
  type GetCitiesStateResponseData,
  type ProductionRates,
} from '../../common/src/protocol';
import { buildView, marchView, recruitView } from './views';
import { cityBuildingRecords } from '../../common/src/main-only-view';
import { cityLevelOf } from '../../common/src/branch-city';
import { cityTitle, nobilityName } from '../../common/src/nobility';
import { popCap } from '../../common/src/rules';
import { storageCaps } from '../../common/src/production';
import { deployLimit, isGovernmentCapped } from '../../common/src/building-effects';
import { guardProductionPercent } from '../../common/src/hero';
import { eliteTroopOf, famousEffectView } from '../../common/src/famous-effects';
import { eliteTroopOfFixedCity } from '../../common/src/fixed-cities';
import { FAMOUS_PRODUCTION_BONUS_PERCENT } from '../../common/src/famous-city';
import { selfTruceNextAvailableAt, settleDurability } from '../../common/src/protection';
import { repairPercent } from '../../common/src/tech';
import { projectStarvation } from '../../common/src/starvation';
import { getTimeScale } from '../../common/src/time-scale';
import type { LoadedCitiesState } from './cities-state-load';

function roundRates(rates: Record<string, number>): ProductionRates {
  const out = {} as Record<keyof ProductionRates, number>;
  for (const key of Object.keys(rates) as Array<keyof ProductionRates>) {
    out[key] = Math.round(rates[key]);
  }
  return out;
}

export function toCitiesStateResponse(loaded: LoadedCitiesState): GetCitiesStateResponseData {
  const { account, techs, cities } = loaded;
  const nowMs = Date.now();
  const now = new Date(nowMs);
  const luoyangBonusPercent = account.luoyang_holder ? 5 : 0;
  const nextShield = selfTruceNextAvailableAt(account.self_truce_used_at);
  const accountView: CitiesStateAccountView = {
    nobility: {
      index: Math.max(0, Number(account.nobility ?? 0)),
      name: nobilityName(Math.max(0, Number(account.nobility ?? 0))),
    },
    techs,
    timeScale: getTimeScale(),
    luoyangBonusPercent,
    newbieUntil: account.newbie_until ? account.newbie_until.toISOString() : null,
    shieldUntil: account.self_truce_until ? account.self_truce_until.toISOString() : null,
    itemTruceNextAt: account.item_truce_next_at && account.item_truce_next_at > now ? account.item_truce_next_at.toISOString() : null,
    shieldNextAt: nextShield && nextShield.getTime() > nowMs ? nextShield.toISOString() : null,
  };

  const views: CityOperatingStateView[] = cities.map((snap) => {
    const { row, levels } = snap;
    const isMainCity = snap.isMain;
    const records = cityBuildingRecords(levels, isMainCity);
    const productionBonusPercent = row.famous_name ? FAMOUS_PRODUCTION_BONUS_PERCENT : 0;
    const starvation = projectStarvation(
      snap.resources.food,
      snap.displayRates.food - snap.armyFoodUsePerHour,
      nowMs,
    );
    const queue = snap.queue.map(buildView);
    const deployCount = snap.marches.filter((march) => march.purpose !== 'caravan').length
      + snap.territory.length
      + snap.assistsOutCount
      + snap.ralliesOutCount;
    const durability = isMainCity
      ? null
      : row.famous_name === '洛阳'
        ? Math.max(0, Math.min(100, Number(row.durability ?? 100)))
        : settleDurability(row.durability, row.durability_settled_at, row.truce_until, now, repairPercent(techs));

    return {
      id: row.id,
      name: row.name,
      isMain: isMainCity,
      level: cityLevelOf(levels.government),
      title: cityTitle(levels.government, isMainCity),
      x: row.x,
      y: row.y,
      famousName: row.famous_name,
      fixedCityId: snap.fixedCityId,
      eliteTroop: eliteTroopOfFixedCity(snap.fixedCityId) ?? eliteTroopOf(row.famous_name),
      famousExpiresAt: row.famous_name && row.famous_expires_at ? row.famous_expires_at.toISOString() : null,
      productionBonusPercent,
      famousEffect: famousEffectView(snap.effectName),
      resources: snap.resources,
      buildings: records.buildings,
      levels: records.levels,
      production: roundRates(snap.displayRates),
      population: {
        current: snap.population,
        cap: popCap(levels.house),
        growthPerHour: snap.populationGrowthPerHour,
      },
      storage: storageCaps(levels, techs),
      army: { ...snap.army },
      armyFoodUsePerHour: Math.round(snap.armyFoodUsePerHour),
      inBattle: snap.inBattle,
      deploy: {
        count: deployCount,
        limit: deployLimit(levels.parade_ground, levels.government),
        paradeLevel: levels.parade_ground,
        governmentCapped: isGovernmentCapped(levels.parade_ground, levels.government),
      },
      truceUntil: row.truce_until ? row.truce_until.toISOString() : null,
      itemTruceUntil: account.item_truce_city_id === row.id && account.item_truce_until && account.item_truce_until > now ? account.item_truce_until.toISOString() : null,
      harvestOrderUntil: snap.harvestOrderUntil,
      durability,
      starveAt: starvation.starveAtMs === null ? null : new Date(starvation.starveAtMs).toISOString(),
      mutinyNextAt: row.mutiny_next_at ? row.mutiny_next_at.toISOString() : null,
      queue,
      building: queue.find((item) => item.status === 'building') ?? null,
      recruitQueue: snap.recruitQueue.map(recruitView),
      marches: snap.marches.map(marchView),
      guard: snap.guard
        ? {
          heroId: snap.guard.id,
          name: snap.guard.name,
          famous: snap.guard.famous,
          lead: snap.guard.lead,
          force: snap.guard.force,
          wit: snap.guard.wit,
          level: snap.guard.level,
          bonusPercent: guardProductionPercent(snap.guard.wit),
        }
        : null,
    };
  });

  return { account: accountView, cities: views };
}
