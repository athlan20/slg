// 数据库行到协议视图的映射，以及城池状态查询。handlers 与 notify 共用。
// 城池读取自带生产懒结算：在事务内锁定行，把产量推进到数据库当前时刻后再组装视图，
// 离线累积的资源在读取这一刻落账（结算规则见 common/src/production.ts）。

import pg from 'pg';
import {
  BUILDING_KINDS,
  TROOP_KINDS,
  isMarchPurpose,
  type BuildingCounts,
  type BuildingKind,
  type BuildView,
  type CityView,
  type InitiatorRole,
  type KindActionCosts,
  type MarchView,
  type RecruitView,
  type Resources,
  type TerritoryView,
  type TroopKind,
  type TroopPoolKind,
  type TroopPoolView,
} from '../../common/src/protocol';
import {
  loadArmyFoodUsePerHour,
  loadBuildingLevels,
  productionPerHour,
  settleCityProduction,
  storageCaps,
  type BuildingLevels,
  type CityProductionRow,
  type ProducedResource,
} from '../../common/src/production';
import { loadCityGuard } from '../../common/src/hero-db';
import { loadCityTroopPools } from '../../common/src/troop-pools-db';
import { guardProductionPercent } from '../../common/src/hero';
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
  type TerritoryRow,
} from '../../common/src/world';
import { loadTerritory } from '../../common/src/world-db';
import { loadCityFacilities, territoryFacilityView, type FacilityRow } from '../../common/src/facility-db';
import {
  advanceTile,
  applyReserveUpdates,
  effectiveGatherOf,
  territoryDisplayRates,
} from '../../common/src/wilderness-reserve';
import { reserveViewFrom } from './reserve-view';
import { cityTitle, nobilityName } from '../../common/src/nobility';
import { getTimeScale } from '../../common/src/time-scale';
import { selfTruceNextAvailableAt, settleDurability } from '../../common/src/protection';
import { cityLevelOf } from '../../common/src/branch-city';
import { FAMOUS_PRODUCTION_BONUS_PERCENT } from '../../common/src/famous-city';
import { readCargo } from '../../common/src/transport';
import { cityInBattle } from '../../common/src/city-battle';
import { projectStarvation } from '../../common/src/starvation';
import { loadCityExpansion, type CityExpansion } from '../../common/src/city-economy';
import { deployLimit, isGovernmentCapped, towerStats } from '../../common/src/building-effects';
import { eliteTroopOf, famousEffectView, famousTowerPercent, famousWallExtraPercent } from '../../common/src/famous-effects';
import { effectiveFamousEffectName, eliteTroopOfFixedCity } from '../../common/src/fixed-cities';
import { loadFixedCityByCityId } from '../../common/src/fixed-city-db';
import { constructionReductionPercent, defenseExtraPercent, repairPercent, type TechLevels } from '../../common/src/tech';
import { defenseCap } from '../../common/src/city-defense';
import {
  defenseCraftView,
  defenseStockTotal,
  loadCityDefenses,
  loadDefenseCrafts,
  type DefenseCraftRow,
} from '../../common/src/city-defense-db';
import { assistCap } from '../../common/src/city-assist';
import { loadAssistsFromCity, loadCityAssists } from '../../common/src/city-assist-db';
import { countCityRallyDeployments } from '../../common/src/alliance-rally-db';
import type { AssistOutView, AssistView } from '../../common/src/protocol-assist';
import { loadTechLevels } from '../../common/src/tech-db';
import { cityStratagemView, loadActiveCityEffects } from '../../common/src/stratagem-db';
import type { CityStratagemView } from '../../common/src/protocol-stratagem';
import { currentCityId } from './city-scope';
import { loadActiveHarvestRowsForCity } from '../../common/src/harvest-order-db';
import { activeCityHarvestUntil, activeHarvestTileKeys, activeTileHarvestUntil } from '../../common/src/harvest-order';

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

/** 事务内的城池快照：结算后的资源、人口、建筑等级与建造队列（在建 + 排队） */
export interface CitySnapshot {
  cityId: string;
  name: string;
  /** 城池数字等级（提升条件待设计，当前恒为 1） */
  cityLevel: number;
  /** 城池在世界中的坐标（未分配时为 null；出征以它计算行军距离） */
  x: number | null;
  y: number | null;
  levels: BuildingLevels;
  resources: Resources;
  /** 结算后的当前人口（懒结算推进到读取时刻） */
  population: number;
  /** 城内驻军，按兵种统计 */
  army: Record<TroopKind, number>;
  /** 全军小时耗粮（v14）：城内 1 倍 + 行军/野地驻军 ×2；结算与视图取同一值 */
  armyFoodUsePerHour: number;
  /** 在建在前，排队按入队顺序 */
  queue: BuildRow[];
  /** 征募中在前，排队按入队顺序 */
  recruitQueue: RecruitRow[];
  /** 城防器械库存（v73，恒含四个键）与打造队列 */
  defenseStock: Record<string, number>;
  defenseCrafts: DefenseCraftRow[];
  /** 协防（v74）：驻扎在本城的盟友部队与本城派出的部队 */
  assistsIn: AssistView[];
  assistsOut: AssistOutView[];
  /** 联盟集结（v167，AISLG-348）：本城参加的待命/行军中集结数量（计入校场占用） */
  ralliesOutCount?: number;
  /** 本城进行中的行军（v12） */
  marches: MarchRow[];
  /** 本城占领的野地（v12，含驻军总数） */
  territory: TerritoryRow[];
  /** 本城名下野地上的望楼（v97，AISLG-232）：键 "x,y"，按地块取用 */
  facilities: Map<string, FacilityRow>;
  /** 独占产量加成（百分数，v24 AISLG-56：名城分城 +20%）与名城名；普通城为 0 / null */
  productionBonusPercent: number;
  /** 洛阳之主联盟的全员产量加成（v79，AISLG-200；0 或 5） */
  luoyangBonusPercent: number;
  famousName: string | null;
  /** 固定城编号（AISLG-337）：位于固定城坐标时有值；普通城为 null */
  fixedCityId: number | null;
  /** 生效的名城特色 / 25 级主题建筑名（AISLG-338：固定城编号优先，回落存量旧名城 famousName） */
  effectName: string | null;
  /** 名城任期到期时刻（v111，AISLG-259）：名城的分城才有值；普通城为 null */
  famousExpiresAt: Date | null;
  /** 城守产量加成（百分数，v36 AISLG-115：四资源非金）与城守武将；未任为 0 / null */
  guardProductionPercent: number;
  guardHero: { id: string; name: string; famous: boolean; lead: number; force: number; wit: number; level: number } | null;
  /** 下一次断粮哗变时刻（v34 AISLG-107）：已断粮时有值，否则 null */
  mutinyNextAt: Date | null;
  /** 账号科技等级（v27 AISLG-77；全账号共享，作用于产量 / 储量 / 负重 / 行军 / 守城） */
  techs: TechLevels;
  /** 主城免战截止（v22 AISLG-40）：被 NPC 攻破后写入，免战期内不入袭击目标池；从未被攻破为 null */
  truceUntil: Date | null;
  itemTruceUntil: Date | null;
  itemTruceNextAt: Date | null;
  /** 新手保护截止（v38 AISLG-122，账号级）：期内别人不能侦察 / 攻击他；已出保为 null */
  newbieUntil: Date | null;
  /** 主动免战截止（v38 AISLG-122，账号级）：TRUCE 开启后写入；未开启为 null */
  shieldUntil: Date | null;
  /** 声望与爵位（v76，AISLG-197）：账号当前爵位序号（0 = 平民） */
  nobility: number;
  /** 上次开启主动免战的时刻（v38；周窗口判定用） */
  shieldUsedAt: Date | null;
  /** 分城城防值原始列（v40 AISLG-124；主城为 null；展示前需经 settleDurability 惰性结算） */
  durability: number | null;
  durabilitySettledAt: Date | null;
  /** 账号主城 id（v40：城防值只属于分城） */
  mainCityId: string;
  /** 是否有敌情（v84，AISLG-209）：本城或其名下野地正有行军在途指向，或有未结的 NPC 来袭 */
  inBattle: boolean;
  /** 伤兵 / 俘虏 / 逃兵三池（v85，AISLG-212） */
  troopPools: Record<TroopPoolKind, TroopPoolView>;
  /** 生效中的计谋效果（v86，AISLG-211）：欺敌 / 十面埋伏 / 趁火打劫 */
  stratagems: CityStratagemView;
  /** AISLG-317：固定分城的扩张折扣（非粮产出 / 人口乘数；主城与存量普通分城恒为 1） */
  expansion: CityExpansion;
  /** v171（AISLG-364）：当前生效的丰收令（单城到期时刻 / 野地 key→到期时刻） */
  harvestCityUntil: Date | null;
  harvestTileUntil: Map<string, Date>;
}

/** 在已开启的事务内锁定城池行并结算生产；调用方负责 BEGIN / COMMIT */
export async function lockCitySnapshot(
  client: pg.PoolClient,
  accountId: string,
  cityId: string | undefined = currentCityId(),
): Promise<CitySnapshot | null> {
  // cityId 缺省 = 主城（创建最早）；指定时只认本账号名下的城（分发层已校验归属）
  const sel = await client.query(
    `SELECT id, name, level, x, y, gold, wood, food, stone, iron,
            settled_at, gold_rem, food_rem, wood_rem, stone_rem, iron_rem,
            population, population_rem, truce_until, famous_name, famous_expires_at, mutiny_next_at,
            durability, durability_settled_at, now() AS db_now
     FROM cities WHERE account_id = $1 AND ($2::uuid IS NULL OR id = $2::uuid)
     ORDER BY created_at LIMIT 1 FOR UPDATE`,
    [accountId, cityId ?? null],
  );
  if (!sel.rowCount) {
    return null;
  }
  const row = sel.rows[0] as CityProductionRow & {
    name: string; level: number; x: number | null; y: number | null; db_now: Date; truce_until: Date | null; famous_name: string | null; famous_expires_at: Date | null; mutiny_next_at: Date | null;
    durability: number | null; durability_settled_at: Date | null;
  };
  const levels = await loadBuildingLevels(client, row.id);
  const techs = await loadTechLevels(client, accountId);
  const territory = await loadTerritory(client, row.id);
  // v97（AISLG-232）：本城名下野地上的望楼（等级 / 视野半径 / 进行中的建造）
  const facilities = new Map<string, FacilityRow>();
  for (const facility of await loadCityFacilities(client, row.id)) {
    facilities.set(`${facility.x},${facility.y}`, facility);
  }
  const armyFoodUsePerHour = await loadArmyFoodUsePerHour(client, row.id);
  // v36（AISLG-115）：城守（产量加成 + 守城加成的数据源）
  const guard = await loadCityGuard(client, row.id);
  // AISLG-317：固定分城折扣（展示与结算同一个出口，粮食不受影响）
  const expansion = await loadCityExpansion(client, row.id);
  // AISLG-337/338：按坐标识别固定城编号，解析专属兵、特色效果与 25 级主题建筑归属（不写 famous_name，保留固定城经济规则）
  const fixedCity = await loadFixedCityByCityId(client, row.id);
  const effectName = effectiveFamousEffectName(row.famous_name, fixedCity ? fixedCity.id : null);
  const settled = await settleCityProduction(
    client,
    row,
    levels,
    row.db_now,
    territory,
    armyFoodUsePerHour,
  );
  // 储量已推进到结算时刻：快照里的地块同步为落库值，视图与结算一致
  applyReserveUpdates(territory, settled.reserves);
  // v171（AISLG-364）：当前生效的丰收令（展示生效对象、到期时间与实际产量）
  const harvestRows = await loadActiveHarvestRowsForCity(client, row.id, accountId, row.db_now);
  const harvestCityUntil = activeCityHarvestUntil(harvestRows, row.id, row.db_now);
  const harvestTileUntil = activeTileHarvestUntil(harvestRows, row.id, row.db_now);
  const queueRes = await client.query(
    `SELECT * FROM builds
     WHERE city_id = $1 AND status IN ('building', 'queued')
     ORDER BY CASE status WHEN 'building' THEN 0 ELSE 1 END, started_at, id`,
    [row.id],
  );
  const army = await loadCityArmy(client, row.id);
  // v85（AISLG-212）：伤兵 / 俘虏 / 逃兵三池（过期行在读取侧过滤）
  const troopPools = await loadCityTroopPools(client, row.id);
  // v84（AISLG-209）：敌情判定（行军指向本城或其名下野地 / 未结的 NPC 来袭），与遣散、放弃分城同一口径
  const inBattle = await cityInBattle(client, row.id);
  // v86（AISLG-211）：本城生效中的计谋效果（欺敌 / 十面埋伏 / 趁火打劫；过期的行惰性忽略）
  const stratagems = cityStratagemView(await loadActiveCityEffects(client, row.id, row.db_now));
  // v38（AISLG-122）：账号级保护状态（新手保护 / 主动免战）
  const accountRes = await client.query(
    `SELECT a.newbie_until, a.self_truce_until, a.self_truce_used_at, a.nobility, a.item_truce_city_id, a.item_truce_until, a.item_truce_next_at,
            COALESCE(al.luoyang_holder, false) AS luoyang_holder
     FROM accounts a
     LEFT JOIN alliance_members am ON am.account_id = a.id
     LEFT JOIN alliances al ON al.id = am.alliance_id
     WHERE a.id = $1`,
    [accountId],
  );
  const accountRow = accountRes.rows[0] as
    | { newbie_until: Date | null; self_truce_until: Date | null; self_truce_used_at: Date | null; item_truce_city_id: string | null; item_truce_until: Date | null; item_truce_next_at: Date | null; nobility: number; luoyang_holder: boolean }
    | undefined;
  const recruitRes = await client.query(
    `SELECT * FROM recruits
     WHERE city_id = $1 AND status IN ('recruiting', 'queued')
     ORDER BY CASE status WHEN 'recruiting' THEN 0 ELSE 1 END, started_at, id`,
    [row.id],
  );
  const defenseStock = await loadCityDefenses(client, row.id);
  const defenseCrafts = await loadDefenseCrafts(client, row.id);
  const assistsIn = await loadCityAssists(client, row.id);
  const assistsOut = await loadAssistsFromCity(client, row.id);
  const ralliesOutCount = await countCityRallyDeployments(client, row.id);
  const marchRes = await client.query(
    `SELECT * FROM marches
     WHERE from_city_id = $1 AND status = 'marching'
     ORDER BY arrive_at, id`,
    [row.id],
  );
  // v40：主城 = 账号最早创建的城（城防值只属于分城）
  const mainRes = await client.query(
    `SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1`,
    [accountId],
  );
  const mainCityId = (mainRes.rows[0] as { id: string } | undefined)?.id ?? row.id;
  return {
    cityId: row.id,
    name: row.name,
    cityLevel: row.level,
    x: row.x,
    y: row.y,
    truceUntil: row.truce_until,
    itemTruceUntil: accountRow?.item_truce_city_id === row.id ? accountRow.item_truce_until : null,
    itemTruceNextAt: accountRow?.item_truce_next_at ?? null,
    newbieUntil: accountRow?.newbie_until ?? null,
    shieldUntil: accountRow?.self_truce_until ?? null,
    nobility: Math.max(0, Number(accountRow?.nobility ?? 0)),
    shieldUsedAt: accountRow?.self_truce_used_at ?? null,
    durability: row.durability,
    durabilitySettledAt: row.durability_settled_at,
    mainCityId,
    mutinyNextAt: row.mutiny_next_at,
    famousName: row.famous_name,
    fixedCityId: fixedCity ? fixedCity.id : null,
    effectName,
    famousExpiresAt: row.famous_name ? row.famous_expires_at : null,
    productionBonusPercent: row.famous_name ? FAMOUS_PRODUCTION_BONUS_PERCENT : 0,
    luoyangBonusPercent: accountRow?.luoyang_holder ? 5 : 0,
    guardProductionPercent: guard ? guardProductionPercent(guard.wit) : 0,
    guardHero: guard
      ? { id: guard.id, name: guard.name, famous: guard.famous, lead: guard.lead, force: guard.force, wit: guard.wit, level: guard.level }
      : null,
    techs,
    levels,
    resources: settled.resources,
    population: settled.population,
    army,
    armyFoodUsePerHour,
    inBattle,
    troopPools,
    stratagems,
    queue: queueRes.rows as BuildRow[],
    recruitQueue: recruitRes.rows as RecruitRow[],
    defenseStock,
    defenseCrafts,
    assistsIn,
    assistsOut,
    ralliesOutCount,
    marches: marchRes.rows as MarchRow[],
    territory,
    facilities,
    expansion,
    harvestCityUntil,
    harvestTileUntil,
  };
}

/** 本城在外部队数（v30，AISLG-80）：进行中的行军（含返程）+ 本城占领野地的驻军（每块野地算一支）；交易所商队不带兵，不占名额 */
export function deployCountOf(snap: Pick<CitySnapshot, 'marches' | 'territory'> & { assistsOut?: unknown[]; ralliesOutCount?: number }): number {
  const troopMarches = snap.marches.filter((march) => march.purpose !== 'caravan').length;
  return troopMarches + snap.territory.length + (snap.assistsOut?.length ?? 0) + (snap.ralliesOutCount ?? 0);
}

/** 按建筑类型展开数量（0/1）与等级两张映射（v7 起为九种建筑） */
export function toCityView(snap: CitySnapshot): CityView {
  const queue = snap.queue.map(buildView);
  // v87（AISLG-217）：主城 = 账号最早创建的城；分城的建筑清单 / 等级 / 成本不含酒馆与书院
  const isMainCity = snap.cityId === snap.mainCityId;
  const records = cityBuildingRecords(snap.levels, isMainCity);
  const viewNow = new Date();
  const harvestCityActive = Boolean(snap.harvestCityUntil && snap.harvestCityUntil.getTime() > viewNow.getTime());
  const harvestTileKeys = new Set<string>();
  for (const [key, until] of snap.harvestTileUntil ?? []) {
    if (until.getTime() > viewNow.getTime()) {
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
  const starvation = projectStarvation(snap.resources.food, production.food - snap.armyFoodUsePerHour, Date.now());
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
    itemTruceUntil: snap.itemTruceUntil && snap.itemTruceUntil > new Date() ? snap.itemTruceUntil.toISOString() : null,
    itemTruceNextAt: snap.itemTruceNextAt && snap.itemTruceNextAt > new Date() ? snap.itemTruceNextAt.toISOString() : null,
    harvestOrderUntil: snap.harvestCityUntil && snap.harvestCityUntil.getTime() > viewNow.getTime() ? snap.harvestCityUntil.toISOString() : null,
    newbieUntil: snap.newbieUntil ? snap.newbieUntil.toISOString() : null,
    shieldUntil: snap.shieldUntil ? snap.shieldUntil.toISOString() : null,
    shieldNextAt: (() => {
      const next = selfTruceNextAvailableAt(snap.shieldUsedAt);
      return next && next.getTime() > Date.now() ? next.toISOString() : null;
    })(),
    // v40（AISLG-124）：分城城防值（主城 null；免战截止前不回涨，之后按小时惰性结算到满）
    durability:
      snap.cityId === snap.mainCityId
        ? null
        : snap.famousName === '洛阳'
          ? Math.max(0, Math.min(100, Number(snap.durability ?? 100)))
          : settleDurability(snap.durability, snap.durabilitySettledAt, snap.truceUntil, new Date(), repairPercent(snap.techs)),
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
      const sizes = territoryClusterSizes(snap.territory);
      const step = advanceTile(tile, viewNow, viewNow, true);
      const tileKey = `${tile.x},${tile.y}`;
      const tileHarvestUntil = snap.harvestTileUntil?.get(tileKey) ?? null;
      return {
        x: tile.x,
        y: tile.y,
        terrain: tile.terrain,
        level: tile.level,
        resource: TERRAIN_INFO[tile.terrain].resource,
        bonusRate: wildernessBonusRate(tile.terrain, tile.level),
        gatherRate: Math.round(effectiveGatherOf(step.reserve, step.cap, step.drain)),
        garrison: tile.garrison,
        clusterSize: sizes.get(`${tile.x},${tile.y}`) ?? 1,
        clusterBonusPercent: Math.round((clusterBonusMultiplier(sizes.get(`${tile.x},${tile.y}`) ?? 1) - 1) * 100),
        reserve: reserveViewFrom(step, true),
        harvestOrderUntil: tileHarvestUntil && tileHarvestUntil.getTime() > viewNow.getTime() ? tileHarvestUntil.toISOString() : null,
        // 视野半径按地块地形给有效的（丘陵上的野地 +2）：与 fog-db 的实际视野同一口径（AISLG-233）
        facility: territoryFacilityView(snap.facilities.get(`${tile.x},${tile.y}`) ?? null, tile.terrain),
      };
    }),
    queue,
    building: queue.find((item) => item.status === 'building') ?? null,
  };
}

/** 城内驻军（按兵种统计；无行视为 0） */
export async function loadCityArmy(
  q: pg.Pool | pg.PoolClient,
  cityId: string,
): Promise<Record<TroopKind, number>> {
  const res = await q.query(`SELECT troop, count FROM city_army WHERE city_id = $1`, [cityId]);
  const army = {} as Record<TroopKind, number>;
  for (const kind of TROOP_KINDS) {
    army[kind] = 0;
  }
  for (const row of res.rows as Array<{ troop: TroopKind; count: number }>) {
    if ((TROOP_KINDS as readonly string[]).includes(row.troop)) {
      army[row.troop] = row.count;
    }
  }
  return army;
}

/** 查询账号当前城池状态（第一期每账号单城）；读取即结算，返回的产量与资源对齐同一时刻 */
export async function loadCityState(
  pool: pg.Pool,
  accountId: string,
  cityId: string | undefined = currentCityId(),
): Promise<CityView | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const snap = await lockCitySnapshot(client, accountId, cityId);
    await client.query('COMMIT');
    return snap ? toCityView(snap) : null;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
