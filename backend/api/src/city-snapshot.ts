// 写路径的城池快照与行锁结算（自 views.ts 拆出，AISLG-378）。
// - lockCitySnapshot：在调用方事务内锁定 cities 行并把生产推进到 db_now 落库；
//   透传已加载的 techs / guard / bonusPercent / expansion，避免同事务内重复查库。
// - 只读无锁查询见 city-state-read.ts（loadCitySnapshotReadonly / loadCityState）。

import pg from 'pg';
import {
  TROOP_KINDS,
  type TroopKind,
  type TroopPoolKind,
  type TroopPoolView,
} from '../../common/src/protocol';
import {
  loadArmyFoodUsePerHour,
  loadBuildingLevels,
  settleCityProduction,
  type BuildingLevels,
  type CityProductionRow,
} from '../../common/src/production';
import { loadCityGuard } from '../../common/src/hero-db';
import { loadCityTroopPools } from '../../common/src/troop-pools-db';
import { guardProductionPercent } from '../../common/src/hero';
import { type TerritoryRow } from '../../common/src/world';
import { loadTerritory } from '../../common/src/world-db';
import { loadCityFacilities, type FacilityRow } from '../../common/src/facility-db';
import { applyReserveUpdates } from '../../common/src/wilderness-reserve';
import { FAMOUS_PRODUCTION_BONUS_PERCENT } from '../../common/src/famous-city';
import { cityInBattle } from '../../common/src/city-battle';
import { loadCityExpansion, type CityExpansion } from '../../common/src/city-economy';
import { effectiveFamousEffectName } from '../../common/src/fixed-cities';
import { loadFixedCityByCityId } from '../../common/src/fixed-city-db';
import { type TechLevels } from '../../common/src/tech';
import {
  loadCityDefenses,
  loadDefenseCrafts,
  type DefenseCraftRow,
} from '../../common/src/city-defense-db';
import { loadAssistsFromCity, loadCityAssists } from '../../common/src/city-assist-db';
import { countCityRallyDeployments } from '../../common/src/alliance-rally-db';
import type { AssistOutView, AssistView } from '../../common/src/protocol-assist';
import { loadTechLevels } from '../../common/src/tech-db';
import { cityStratagemView, loadActiveCityEffects } from '../../common/src/stratagem-db';
import type { CityStratagemView } from '../../common/src/protocol-stratagem';
import { currentCityId } from './city-scope';
import { loadActiveHarvestRowsForCity } from '../../common/src/harvest-order-db';
import { activeCityHarvestUntil, activeTileHarvestUntil } from '../../common/src/harvest-order';
import type { BuildRow, MarchRow, RecruitRow } from './views';

/** 事务内 / 只读推演的城池快照：结算后的资源、人口、建筑等级与建造队列（在建 + 排队） */
export interface CitySnapshot {
  cityId: string;
  name: string;
  /** 城池数字等级（提升条件待设计，当前恒为 1） */
  cityLevel: number;
  /** 城池在世界中的坐标（未分配时为 null；出征以它计算行军距离） */
  x: number | null;
  y: number | null;
  levels: BuildingLevels;
  resources: { gold: number; wood: number; food: number; stone: number; iron: number };
  /** 结算后的当前人口（懒结算推进到读取时刻） */
  population: number;
  /** 城内驻军，按兵种统计 */
  army: Record<TroopKind, number>;
  /** 全军小时耗粮（v14 新增，v180 AISLG-412 统一减半）：城内 0.5 倍 + 行军/野地驻军/协防/集结 1 倍；结算与视图取同一值 */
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
  /** 读取快照对应的数据库时刻（AISLG-378：视图与推演对齐同一时钟） */
  dbNow?: Date;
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
     ORDER BY created_at, id LIMIT 1 FOR UPDATE`,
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
  const armyFoodUsePerHour = await loadArmyFoodUsePerHour(client, row.id, techs);
  // v36（AISLG-115）：城守（产量加成 + 守城加成的数据源）
  const guard = await loadCityGuard(client, row.id);
  // AISLG-317：固定分城折扣（展示与结算同一个出口，粮食不受影响）
  const expansion = await loadCityExpansion(client, row.id);
  // AISLG-337/338：按坐标识别固定城编号，解析专属兵、特色效果与 25 级主题建筑归属（不写 famous_name，保留固定城经济规则）
  const fixedCity = await loadFixedCityByCityId(client, row.id);
  const effectName = effectiveFamousEffectName(row.famous_name, fixedCity ? fixedCity.id : null);
  // v38（AISLG-122）：账号级保护状态（新手保护 / 主动免战 / 洛阳加成）；提前读出供结算透传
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
  const productionBonusPercent = row.famous_name ? FAMOUS_PRODUCTION_BONUS_PERCENT : 0;
  const luoyangBonusPercent = accountRow?.luoyang_holder ? 5 : 0;
  const settled = await settleCityProduction(
    client,
    row,
    levels,
    row.db_now,
    territory,
    armyFoodUsePerHour,
    {
      techs,
      guard,
      bonusPercent: productionBonusPercent + luoyangBonusPercent,
      expansion,
    },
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
  const mainCityId = expansion.mainCityId ?? row.id;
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
    productionBonusPercent,
    luoyangBonusPercent,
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
    dbNow: row.db_now,
  };
}
