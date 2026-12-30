// 数据库行到协议视图的映射，以及城池状态查询导出（handlers 与 notify 共用）。
// 写路径锁城结算见 city-snapshot.ts；无锁只读查询见 city-state-read.ts（AISLG-378）。

import {
  isMarchPurpose,
  type BuildView,
  type CityView,
  type InitiatorRole,
  type MarchView,
  type RecruitView,
  type TroopKind,
} from '../../common/src/protocol';
import {
  productionPerHour,
  storageCaps,
  type ProducedResource,
} from '../../common/src/production';
import {
  wallBasePercent,
  buildingLevelMaxes,
  popCap,
  populationGrowthPerHour,
} from '../../common/src/rules';
import { cityActionCosts, cityBuildingRecords } from '../../common/src/main-only-view';
import { toFullArmyCounts } from '../../common/src/battle';
import {
  TERRAIN_INFO,
  clusterBonusMultiplier,
  territoryClusterSizes,
  wildernessBonusRate,
} from '../../common/src/world';
import { territoryFacilityView } from '../../common/src/facility-db';
import {
  advanceTile,
  effectiveGatherOf,
  territoryDisplayRates,
} from '../../common/src/wilderness-reserve';
import { reserveViewFrom } from './reserve-view';
import { cityTitle, nobilityName } from '../../common/src/nobility';
import { getTimeScale } from '../../common/src/time-scale';
import { selfTruceNextAvailableAt, settleDurability } from '../../common/src/protection';
import { cityLevelOf } from '../../common/src/branch-city';
import { readCargo } from '../../common/src/transport';
import { projectStarvation } from '../../common/src/starvation';
import { deployLimit, isGovernmentCapped, towerStats } from '../../common/src/building-effects';
import { eliteTroopOf, famousEffectView, famousTowerPercent, famousWallExtraPercent } from '../../common/src/famous-effects';
import { eliteTroopOfFixedCity } from '../../common/src/fixed-cities';
import { constructionReductionPercent, defenseExtraPercent, repairPercent } from '../../common/src/tech';
import { defenseCap } from '../../common/src/city-defense';
import { defenseCraftView, defenseStockTotal } from '../../common/src/city-defense-db';
import { assistCap } from '../../common/src/city-assist';
import { loadCityArmy, lockCitySnapshot, type CitySnapshot } from './city-snapshot';
import { loadCityState } from './city-state-read';

export { loadCityArmy, lockCitySnapshot, loadCityState, type CitySnapshot };

export interface BuildRow {
  id: string;
  account_id: string;
  city_id: string;
  kind: string;
  status: string;
  level: number;
  /** 连续升级目标（v22 AISLG-43）：整链终点等级；单级与建造为 null */
  to_level?: number | null;
  initiator: string;
  started_at: Date;
  /** 排队中（status='queued'）为 null */
  due_at: Date | null;
  completed_at: Date | null;
}

export function buildView(row: BuildRow): BuildView {
  const status: BuildView['status'] =
    row.status === 'completed'
      ? 'completed'
      : row.status === 'queued'
        ? 'queued'
        : row.status === 'cancelled'
          ? 'cancelled'
          : 'building';
  return {
    id: row.id,
    cityId: row.city_id,
    kind: row.kind as BuildView['kind'],
    status,
    level: row.level,
    toLevel: row.to_level ?? null,
    initiator: (row.initiator === 'agent' ? 'agent' : 'player') as InitiatorRole,
    startedAt: row.started_at.toISOString(),
    dueAt: row.due_at ? row.due_at.toISOString() : null,
    completedAt: row.completed_at ? row.completed_at.toISOString() : null,
  };
}

/** 征兵行（recruits 表；形态对齐 BuildRow） */
export interface RecruitRow {
  id: string;
  account_id: string;
  city_id: string;
  troop: string;
  count: number;
  status: string;
  initiator: string;
  started_at: Date;
  /** 排队中为 null */
  due_at: Date | null;
  completed_at: Date | null;
}

export function recruitView(row: RecruitRow): RecruitView {
  const status: RecruitView['status'] =
    row.status === 'completed'
      ? 'completed'
      : row.status === 'queued'
        ? 'queued'
        : row.status === 'cancelled'
          ? 'cancelled'
          : 'recruiting';
  return {
    id: row.id,
    cityId: row.city_id,
    troop: row.troop as TroopKind,
    count: row.count,
    status,
    initiator: (row.initiator === 'agent' ? 'agent' : 'player') as InitiatorRole,
    startedAt: row.started_at.toISOString(),
    dueAt: row.due_at ? row.due_at.toISOString() : null,
    completedAt: row.completed_at ? row.completed_at.toISOString() : null,
  };
}

/** 行军行（marches 表；troops 为按兵种的 jsonb 快照） */
export interface MarchRow {
  id: string;
  account_id: string;
  from_city_id: string;
  x: number;
  /** 迷雾（AISLG-224 复核）：盲打校验被拒（到达原路返回）；撤回时的实际位置与时刻 */
  fog_denied?: boolean;
  fog_turn_x?: number | null;
  fog_turn_y?: number | null;
  fog_turn_at?: Date | null;
  y: number;
  troops: Partial<Record<TroopKind, number>> | null;
  purpose: string;
  status: string;
  initiator: string;
  started_at: Date;
  arrive_at: Date;
  resolved_at: Date | null;
  /** v26：运输货物（jsonb），非运输行军为 null */
  cargo?: unknown;
  /** v28：截击的移动目标 id，其余为 null */
  target_id?: string | null;
  /** v35（AISLG-112）：截击埋伏开始的时刻（到了先埋伏；此时 arrive_at 为预计接战时刻），其余为 null */
  ambush_at?: Date | null;
  /** v36（AISLG-114）：随队武将 id（返程行军沿用，回城后自然释放），其余为 null */
  hero_id?: string | null;
  /** v86（AISLG-211）：金蝉脱壳已用（同一支返程部队只能用一次），其余为 false */
  stratagem_used?: boolean;
}

export function marchView(row: MarchRow): MarchView {
  return {
    id: row.id,
    fromCityId: row.from_city_id,
    x: row.x,
    y: row.y,
    troops: toFullArmyCounts(row.troops ?? {}),
    purpose: isMarchPurpose(row.purpose) ? row.purpose : 'attack',
    status: row.status === 'arrived' ? 'arrived' : row.status === 'returned' ? 'returned' : 'marching',
    initiator: (row.initiator === 'agent' ? 'agent' : 'player') as InitiatorRole,
    startedAt: row.started_at.toISOString(),
    arriveAt: row.arrive_at.toISOString(),
    resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
    targetId: row.target_id ?? null,
    cargo: readCargo(row.cargo),
    ambushAt: row.ambush_at ? new Date(row.ambush_at).toISOString() : null,
    heroId: row.hero_id ?? null,
    // v86（AISLG-211）：金蝉脱壳用过就置灰（同一支返程部队只能用一次）
    stratagemUsed: row.stratagem_used === true,
  };
}

/** 本城在外部队数（v30，AISLG-80）：进行中的行军（含返程）+ 本城占领野地的驻军（每块野地算一支）；交易所商队不带兵，不占名额 */
export function deployCountOf(snap: Pick<CitySnapshot, 'marches' | 'territory'> & { assistsOut?: unknown[]; ralliesOutCount?: number }): number {
  const troopMarches = snap.marches.filter((march) => march.purpose !== 'caravan').length;
  return troopMarches + snap.territory.length + (snap.assistsOut?.length ?? 0) + (snap.ralliesOutCount ?? 0);
}

/** 按建筑类型展开数量（0/1）与等级两张映射（v7 起为九种建筑） */
export function toCityView(snap: CitySnapshot, now?: Date): CityView {
  const queue = snap.queue.map(buildView);
  // v87（AISLG-217）：主城 = 账号最早创建的城；分城的建筑清单 / 等级 / 成本不含酒馆与书院
  const isMainCity = snap.cityId === snap.mainCityId;
  const records = cityBuildingRecords(snap.levels, isMainCity);
  const viewNow = now ?? snap.dbNow ?? new Date();
  const viewNowMs = viewNow.getTime();
  const harvestCityActive = Boolean(snap.harvestCityUntil && snap.harvestCityUntil.getTime() > viewNowMs);
  const harvestTileKeys = new Set<string>();
  for (const [key, until] of snap.harvestTileUntil ?? []) {
    if (until.getTime() > viewNowMs) {
      harvestTileKeys.add(key);
    }
  }
  const production = productionPerHour(
    snap.levels, territoryDisplayRates(snap.territory, harvestTileKeys), snap.productionBonusPercent + snap.luoyangBonusPercent, snap.techs, snap.guardProductionPercent,
    snap.expansion.multiplier,
    harvestCityActive,
  );
  const roundedProduction = {} as Record<ProducedResource, number>;
  for (const key of Object.keys(production) as Array<keyof typeof production>) {
    roundedProduction[key] = Math.round(production[key]);
  }
  // v34（AISLG-107）：预计断粮时间 = 当前粮食 ÷（粮毛产量 − 全军耗粮）；已断粮为当前时刻，不会断粮为 null
  const starvation = projectStarvation(snap.resources.food, production.food - snap.armyFoodUsePerHour, viewNowMs);
  // AISLG-378：连片连通块每城只计算一次，避免 territory.map 内形成 O(N^2) CPU 热点
  const clusterSizes = territoryClusterSizes(snap.territory);
  return {
    id: snap.cityId,
    name: snap.name,
    // v24（AISLG-58）：城池等级 = 该城官府等级（原 cities.level 恒为 1，不再作为口径）
    level: cityLevelOf(snap.levels.government),
    // v76（AISLG-197）：城池称号（按官府等级；都城只给主城）与账号爵位
    title: cityTitle(snap.levels.government, snap.cityId === snap.mainCityId),
    nobility: { index: snap.nobility, name: nobilityName(snap.nobility) },
    resources: snap.resources,
    // v5 单实例：数量恒为 0/1；等级才是权威状态
    buildings: records.buildings,
    levels: records.levels,
    // v6：下一步动作成本（未建=建造成本，已建未满级=升级成本）
    costs: cityActionCosts(snap.levels, isMainCity, snap.effectName, constructionReductionPercent(snap.techs)),
    // v63（AISLG-167；AISLG-338 迁移至对应固定城）：各建筑等级上限；主题建筑为 25，其余 20
    levelMax: buildingLevelMaxes(snap.effectName),
    farms: records.buildings.farm ?? 0,
    production: roundedProduction,
    population: {
      current: snap.population,
      cap: popCap(snap.levels.house),
      // AISLG-317：固定分城的人口增长与非粮同幅递减（上限不打折）
      growthPerHour: populationGrowthPerHour(snap.levels.house) * snap.expansion.multiplier,
    },
    storage: storageCaps(snap.levels, snap.techs),
    army: { ...snap.army },
    // v85（AISLG-212）：伤兵 / 俘虏 / 逃兵（池子为空时三组 troops 全 0、earliestExpireAt 为 null）
    wounded: snap.troopPools.wounded,
    captives: snap.troopPools.captive,
    deserters: snap.troopPools.deserter,
    // v14：军队小时耗粮（production.food 为毛产量；净粮 = production.food − 本值）
    armyFoodUsePerHour: Math.round(snap.armyFoodUsePerHour),
    // v84（AISLG-209）：敌情（遣散按钮据此置灰；服务端仍以 CITY_IN_BATTLE 复核）
    inBattle: snap.inBattle,
    // v86（AISLG-211）：生效中的计谋效果（欺敌 / 十面埋伏 / 趁火打劫）
    stratagems: snap.stratagems,
    // v20：全局时间缩放（AISLG-38）——客户端本地折算时长（冷却剩余等）用
    timeScale: getTimeScale(),
    truceUntil: snap.truceUntil ? snap.truceUntil.toISOString() : null,
    itemTruceUntil: snap.itemTruceUntil && snap.itemTruceUntil.getTime() > viewNowMs ? snap.itemTruceUntil.toISOString() : null,
    itemTruceNextAt: snap.itemTruceNextAt && snap.itemTruceNextAt.getTime() > viewNowMs ? snap.itemTruceNextAt.toISOString() : null,
    harvestOrderUntil: snap.harvestCityUntil && snap.harvestCityUntil.getTime() > viewNowMs ? snap.harvestCityUntil.toISOString() : null,
    newbieUntil: snap.newbieUntil ? snap.newbieUntil.toISOString() : null,
    shieldUntil: snap.shieldUntil ? snap.shieldUntil.toISOString() : null,
    shieldNextAt: (() => {
      const next = selfTruceNextAvailableAt(snap.shieldUsedAt);
      return next && next.getTime() > viewNowMs ? next.toISOString() : null;
    })(),
    // v40（AISLG-124）：分城城防值（主城 null；免战截止前不回涨，之后按小时惰性结算到满）
    durability:
      snap.cityId === snap.mainCityId
        ? null
        : snap.famousName === '洛阳'
          ? Math.max(0, Math.min(100, Number(snap.durability ?? 100)))
          : settleDurability(snap.durability, snap.durabilitySettledAt, snap.truceUntil, viewNow, repairPercent(snap.techs)),
    famousName: snap.famousName,
    fixedCityId: snap.fixedCityId,
    eliteTroop: eliteTroopOfFixedCity(snap.fixedCityId) ?? eliteTroopOf(snap.famousName),
    famousExpiresAt: snap.famousExpiresAt ? snap.famousExpiresAt.toISOString() : null,
    productionBonusPercent: snap.productionBonusPercent,
    luoyangBonusPercent: snap.luoyangBonusPercent,
    famousEffect: famousEffectView(snap.effectName),
    guard: snap.guardHero
      ? { heroId: snap.guardHero.id, ...snap.guardHero, bonusPercent: snap.guardProductionPercent }
      : null,
    recruitQueue: snap.recruitQueue.map(recruitView),
    // v73（AISLG-193）：城防器械库存与打造队列（上限 = 城墙等级 × 60，四种器械共用）
    defenses: {
      cap: defenseCap(snap.levels.wall ?? 0),
      stock: { trap: 0, chevaux: 0, rolling_log: 0, boulder: 0, ...snap.defenseStock } as Record<'trap' | 'chevaux' | 'rolling_log' | 'boulder', number>,
      total: defenseStockTotal(snap.defenseStock),
      queue: snap.defenseCrafts.map(defenseCraftView),
    },
    // v74（AISLG-194）：协防列表（城主 / 派出方各自可见）与接收上限
    assistIn: snap.assistsIn,
    assistOut: snap.assistsOut,
    assistCap: assistCap(snap.effectName),
    defenseBonus: wallBasePercent(snap.levels.wall) + defenseExtraPercent(snap.techs) + famousWallExtraPercent(snap.effectName),
    techs: { ...snap.techs },
    // v30（AISLG-80）：在外部队 = 行军中（含返程）+ 驻守野地；上限 = 校场等级（未建按 1）
    // v117（AISLG-269）：上限改成生效值 max(1, min(校场等级, 官府等级))，并给出校场实际等级与被官府压住的标记
    // v130（AISLG-297）：上限扩大 5 倍 = max(1, min(校场等级, 官府等级)) × 5（未建保底 5）
    starveAt: starvation.starveAtMs === null ? null : new Date(starvation.starveAtMs).toISOString(),
    mutinyNextAt: snap.mutinyNextAt ? snap.mutinyNextAt.toISOString() : null,
    deploy: {
      count: deployCountOf(snap),
      limit: deployLimit(snap.levels.parade_ground, snap.levels.government),
      paradeLevel: snap.levels.parade_ground,
      governmentCapped: isGovernmentCapped(snap.levels.parade_ground, snap.levels.government),
    },
    tower: towerStats(snap.levels.arrow_tower, famousTowerPercent(snap.effectName)),
    marches: snap.marches.map(marchView),
    territory: snap.territory.map((tile) => {
      const step = advanceTile(tile, viewNow, viewNow, true);
      const tileKey = `${tile.x},${tile.y}`;
      const tileHarvestUntil = snap.harvestTileUntil?.get(tileKey) ?? null;
      const clusterSize = clusterSizes.get(tileKey) ?? 1;
      return {
        x: tile.x,
        y: tile.y,
        terrain: tile.terrain,
        level: tile.level,
        resource: TERRAIN_INFO[tile.terrain].resource,
        bonusRate: wildernessBonusRate(tile.terrain, tile.level),
        gatherRate: Math.round(effectiveGatherOf(step.reserve, step.cap, step.drain)),
        garrison: tile.garrison,
        clusterSize,
        clusterBonusPercent: Math.round((clusterBonusMultiplier(clusterSize) - 1) * 100),
        reserve: reserveViewFrom(step, true),
        harvestOrderUntil: tileHarvestUntil && tileHarvestUntil.getTime() > viewNowMs ? tileHarvestUntil.toISOString() : null,
        // 视野半径按地块地形给有效的（丘陵上的野地 +2）：与 fog-db 的实际视野同一口径（AISLG-233）
        facility: territoryFacilityView(snap.facilities.get(tileKey) ?? null, tile.terrain),
      };
    }),
    queue,
    building: queue.find((item) => item.status === 'building') ?? null,
  };
}
