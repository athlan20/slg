// 世界地图与地块的视图映射及查询（v12）。handlers-world 与 notify 共用；
// 野地 / NPC 数值规则见 common/src/world.ts，本文件只做行到视图的映射。

import { tileFilter, type TileArea } from '../../common/src/tile-area';
import { campRowFromJson, ytTileCampView } from '../../common/src/yellow-turban-db';
import { loadBranchStanding, type BranchStanding } from '../../common/src/branch-city-db';
import { cityOccupyView } from './city-occupy-view';
import pg from 'pg';
import { nobilityName } from '../../common/src/nobility';
import {
  TROOP_KINDS,
  type FamousTileView,
  type NpcStockTier,
  type TerrainKind,
  type TileDetailView,
  type TileKind,
  type TileOwnerView,
  type TileProtectionView,
  type ReserveView,
  type TileView,
  type TroopKind,
} from '../../common/src/protocol';
import { armyPower } from '../../common/src/battle';
import { settleDurability } from '../../common/src/protection';
import { repairPercent } from '../../common/src/tech';
import { degradeDefenses, loadCityDefenses } from '../../common/src/city-defense-db';
import { loadCityAssists } from '../../common/src/city-assist-db';
import type { DefenseScoutView } from '../../common/src/protocol-defense';
import { nativeGarrisonFromState } from '../../common/src/native-garrison';
import { advanceTile, effectiveGatherOf, type TileReserveStep } from '../../common/src/wilderness-reserve';
import { reserveViewFrom } from './reserve-view';
import { FAMOUS_PRODUCTION_BONUS_PERCENT, famousRecoversAt, famousStage } from '../../common/src/famous-city';
import { famousEffectView } from '../../common/src/famous-effects';
import type { TileRow } from '../../common/src/world-db';
import { facilityBuildingView, tileFacilityView } from '../../common/src/facility-db';
import { factionDefOf } from '../../common/src/faction';
import { getFactionEnabled } from '../../common/src/faction-config';
import { TILE_SELECT, DETAIL_SELECT, OBSERVED_TILE_SELECT, OBSERVED_DETAIL_SELECT } from './tile-select';
import { observedTile, type TileQueryRow, type ObservedTile } from './tile-query-row';
import type { Coord } from '../../common/src/fog-db';
import {
  TERRAIN_INFO,
  npcStockTierOf,
  wildernessBonusRate,
  type NpcCitySnapshot,
} from '../../common/src/world';

function ownerRelationOf(value: string | null | undefined, ownerAccountId: string, requesterAccountId?: string): TileOwnerView['relation'] {
  if (value === 'self' || value === 'ally' || value === 'friendly' || value === 'hostile' || value === 'neutral') {
    return value;
  }
  return requesterAccountId && ownerAccountId === requesterAccountId ? 'self' : 'neutral';
}

function emptyArmy(): Record<TroopKind, number> {
  const army = {} as Record<TroopKind, number>;
  for (const kind of TROOP_KINDS) {
    army[kind] = 0;
  }
  return army;
}

function isTerrain(value: unknown): value is TerrainKind {
  return typeof value === 'string' && value in TERRAIN_INFO;
}

function isTileKind(value: unknown): value is TileKind {
  return value === 'wilderness' || value === 'npc_city' || value === 'city';
}

/**
 * 势力归属（v99，AISLG-239）：被某方势力吞并的 NPC 城（归属在 npc 快照里）与老巢地块。
 * 开关关闭时恒为 null（关闭时不得有任何势力内容，与上线前一致）。
 */
function factionView(row: TileQueryRow): TileView['faction'] {
  if (!getFactionEnabled()) {
    return null;
  }
  const lair = factionDefOf(row.faction_lair);
  if (lair) {
    // v101（AISLG-241）：本季已灭亡的老巢是废墟（不能出征 / 侦察 / 占领）
    const destroyed = !!row.lair_destroyed_at;
    return { key: lair.key, name: lair.name, nameEn: lair.nameEn, isLair: true, ...(destroyed ? { destroyed } : {}) };
  }
  if (row.kind !== 'npc_city' || !row.npc) {
    return null;
  }
  const def = factionDefOf((row.npc as NpcCitySnapshot).faction);
  return def ? { key: def.key, name: def.name, nameEn: def.nameEn, isLair: false } : null;
}

/** 名城标识（v24 AISLG-56）：阶段按当前时刻惰性推导，对全服可见（地图悬浮提示用） */
function famousView(row: TileQueryRow): FamousTileView | null {
  const famous = row.kind === 'npc_city' ? (row.npc as NpcCitySnapshot | null)?.famous : undefined;
  if (!famous) {
    return null;
  }
  const now = new Date();
  const recoversAt = famousRecoversAt(famous, now);
  return {
    name: famous.name,
    stage: famousStage(famous, now),
    bonusPercent: FAMOUS_PRODUCTION_BONUS_PERCENT,
    recoversAt: recoversAt ? recoversAt.toISOString() : null,
    effect: famousEffectView(famous.name),
  };
}

/** 玩家城与他人占领野地的保护状态视图（v38 城池 / v39 野地）：自己的地与非玩家目标返回 null */
function protectionView(row: TileQueryRow, requesterAccountId?: string): TileProtectionView | null {
  if (!row.owner_account_id) {
    return null;
  }
  if (row.kind !== 'city' && row.kind !== 'wilderness') {
    return null;
  }
  const itemUntil = row.kind === 'city' && row.owner_item_truce_until && row.owner_item_truce_until > new Date()
    ? row.owner_item_truce_until.toISOString() : null;
  if (row.owner_account_id === requesterAccountId) {
    return itemUntil ? { newbieUntil: null, truceUntil: null, shieldUntil: null, ownerChangedUntil: null, itemTruceUntil: itemUntil } : null;
  }
  return {
    ...(itemUntil ? { itemTruceUntil: itemUntil } : {}),
    newbieUntil: row.owner_newbie_until ? row.owner_newbie_until.toISOString() : null,
    // 城级被动免战只保护城本身，不保护野地（v39：野地的 truceUntil 恒 null）
    truceUntil: row.kind === 'city' && row.owner_city_truce_until ? row.owner_city_truce_until.toISOString() : null,
    shieldUntil: row.owner_shield_until ? row.owner_shield_until.toISOString() : null,
    // 换主保护只作用于野地（v39）
    ownerChangedUntil: row.kind === 'wilderness' && row.owner_changed_until ? row.owner_changed_until.toISOString() : null,
  };
}

/** 他人分城的当前城防值（v40，AISLG-124）：非 null 即分城（可被「占领」攻打）；
 *  主城 / 野地 / NPC 城 / 自己的城为 null。按免战后回涨惰性结算展示 */
function durabilityView(row: TileQueryRow, requesterAccountId?: string): number | null {
  if (
    row.kind !== 'city' ||
    !row.owner_account_id ||
    row.owner_account_id === requesterAccountId ||
    (row.owner_created_at ?? null) === null ||
    (row.owner_main_created_at ?? null) === null ||
    // 建城时刻 = 账号最早建城时刻 → 主城（永不被占领），无城防值
    (row.owner_created_at as Date).getTime() === (row.owner_main_created_at as Date).getTime()
  ) {
    return null;
  }
  return settleDurability(
    row.durability ?? null,
    row.durability_settled_at ?? null,
    row.owner_city_truce_until ?? null,
    new Date(),
    repairPercent({ repair: row.owner_repair_level ?? 0 }),
  );
}

export function tileView(row: TileQueryRow, requesterAccountId?: string): TileView {
  // NPC 城池的驻军总数由侦察快照解锁（v17）：未侦察为 0，与 garrisonDetail / npc /
  // scoutedAt 字段一致；野地与玩家城的驻军保持实时可见（玩家对抗阶段的情报规则另行设计）
  let garrison: number;
  if (row.kind === 'npc_city') {
    const intel = row.intel_garrison;
    // v27：rough / kinds 情报的总数取范围中值（rough 的 garrison 全 0，不能直接求和）
    garrison = row.intel_total && row.intel_detail !== 'exact' && row.intel_detail !== null
      ? Math.round((row.intel_total.min + row.intel_total.max) / 2)
      : intel ? Object.values(intel).reduce((sum, count) => sum + Math.max(0, count ?? 0), 0) : 0;
  } else {
    garrison = Math.max(0, row.garrison ?? 0);
  }
  let owner: TileOwnerView | null = null;
  if (row.owner_city_id && row.owner_account_id && row.owner_username && row.owner_city_name) {
    owner = {
      accountId: row.owner_account_id,
      username: row.owner_username,
      cityId: row.owner_city_id,
      cityName: row.owner_city_name,
      nobility: Math.max(0, Number(row.owner_nobility ?? 0)),
      nobilityName: nobilityName(Number(row.owner_nobility ?? 0)),
      // v119（AISLG-271）：展示称号 / 冠军标记 / 是否主城（冠军主城画金色描边）
      displayTitle: row.owner_display_title ?? null,
      champion: row.owner_champion === true,
      mainCity: row.owner_is_main_city === true,
      ally: row.owner_is_ally === true,
      relation: ownerRelationOf(row.owner_relation, row.owner_account_id, requesterAccountId),
      canAssist: row.owner_can_assist === true,
    };
  }
  // NPC 城池库存档位（v23 AISLG-55）：对全服可见（只给档位不给数值，精确值走侦察）
  let npcStockTier: NpcStockTier | null = null;
  if (row.kind === 'npc_city' && row.npc) {
    npcStockTier = npcStockTierOf(row.level, (row.npc as NpcCitySnapshot).stock ?? null);
  }
  return {
    x: row.x,
    y: row.y,
    terrain: isTerrain(row.terrain) ? row.terrain : 'plain',
    kind: isTileKind(row.kind) ? row.kind : 'wilderness',
    level: row.level,
    owner,
    garrison,
    npcStockTier,
    famous: famousView(row),
    // 名城任期（v111，AISLG-259）：被玩家占领的名城给到期时刻；本账号在该城的到期封禁给截止时刻
    famousExpiresAt: row.kind === 'city' && row.owner_famous_expires_at ? row.owner_famous_expires_at.toISOString() : null,
    bannedUntil: row.requester_ban_until ? row.requester_ban_until.toISOString() : null,
    camp: campOf(row),
    protection: protectionView(row, requesterAccountId),
    durability: durabilityView(row, requesterAccountId),
    wildFamous: wildFamousMarked(row),
    reserve: reserveOf(row, garrison, requesterAccountId),
    // 遗迹 / 名将处所（v93）：默认无；开启迷雾时由 fog-view.ts 的 applySiteViews 按探索状态补上
    relic: null,
    heroSite: null,
    // 望楼（v97，AISLG-232）：能看到这块地就能看到有望楼与等级（不含建造进度）
    facility: facilityOf(row),
    // 势力归属（v99，AISLG-239）：势力城 / 老巢地块；开关关闭时恒为 null
    faction: factionView(row),
    // 最近一次成功掠夺时间（v175，AISLG-392）：实时视野地图摘要与 GET_TILE 同名同口径，零额外 SQL
    plunderedAt: row.plundered_at ? row.plundered_at.toISOString() : null,
    // 战争迷雾（v92）：视图默认实时可见；开启迷雾时由 fog-view.ts 按探索状态改写
    fog: 'visible',
    seenAt: null,
  };
}

/**
 * 野地储量视图（v61，AISLG-165）：只对野地有值。档位对所有人可见；数值与预计时刻仅归属方与侦察过该地块的账号可见。
 * 推进口径：有主地块从归属方的结算时刻起算（采集只在归属期间发生），无主地块只按恢复计算。
 */
function reserveOf(row: TileQueryRow, garrison: number, requesterAccountId?: string): ReserveView | null {
  const step = reserveStepOf(row, garrison);
  if (!step) {
    return null;
  }
  const visible = (Boolean(row.owner_city_id) && row.owner_account_id === requesterAccountId) || row.intel_at != null;
  return reserveViewFrom(step, visible);
}

/** 野地的当前储量推进结果（只读；非野地为 null）。归属方地块从其结算时刻起算，无主地块只按恢复计算 */
function reserveStepOf(row: TileQueryRow, garrison: number): TileReserveStep | null {
  if (row.kind !== 'wilderness' || !isTerrain(row.terrain)) {
    return null;
  }
  const owned = Boolean(row.owner_city_id);
  const now = new Date();
  return advanceTile(
    { x: row.x, y: row.y, terrain: row.terrain, level: row.level, garrison, reserve: row.reserve, reserve_at: row.reserve_at },
    owned ? (row.owner_settled_at ?? now) : now,
    now,
    owned,
  );
}

/** 望楼视图（v97，AISLG-232）：还在建第一级（level = 0）时不给——别人只看到已经盖好的望楼 */
function facilityOf(row: Pick<TileQueryRow, 'facility_kind' | 'facility_level'>): TileView['facility'] {
  return tileFacilityView(
    row.facility_kind ? { kind: row.facility_kind, level: Math.max(0, Number(row.facility_level ?? 0)) } : null,
  );
}

/** 在野名将标记（v54；v104 AISLG-245 改为按账号）：落位在此且**本账号**尚未拥有（已拥有则标记撤下，
 *  名将归属见 GET_HEROES 的 famousClaims） */
function wildFamousMarked(row: TileQueryRow): boolean {
  return Boolean(row.wild_hero) && !row.wild_claimed;
}

/** 地块上的黄巾营地 / 老巢视图（v29 AISLG-76）；没有为 null */
function campOf(row: TileQueryRow): TileView['camp'] {
  const camp = campRowFromJson(row.camp_json ?? null);
  return camp ? ytTileCampView(camp) : null;
}

/** 窗口式地图查询（坐标已由调用方钳制；按行序返回）。accountId 用于 NPC 城驻军的侦察掩蔽 */
export function loadWorldWindow(
  q: pg.Pool | pg.PoolClient, x: number, y: number, w: number, h: number, accountId?: string,
): Promise<TileView[]> {
  return loadWorldArea(q, accountId, x, y, w, h);
}

export function loadWorldArea(
  q: pg.Pool | pg.PoolClient, accountId: string | undefined, ...area: TileArea
): Promise<TileView[]> {
  return queryWorldArea(q, accountId, TILE_SELECT, area, row => tileView(row, accountId));
}

export function loadObservedWorldArea(
  q: pg.PoolClient, accountId: string, ...area: TileArea
): Promise<ObservedTile<TileView>[]> {
  return queryWorldArea(q, accountId, OBSERVED_TILE_SELECT, area, row => observedTile(row, tileView(row, accountId)));
}

async function queryWorldArea<T>(
  q: pg.Pool | pg.PoolClient, accountId: string | undefined, select: string, area: TileArea, project: (row: TileQueryRow) => T,
): Promise<T[]> {
  const filter = tileFilter(area, 2, 'wt.');
  const { rows } = await q.query<TileQueryRow>(
    `${select} WHERE ${filter.sql} ORDER BY wt.y, wt.x`,
    [accountId ?? null, ...filter.values],
  );
  return rows.map(project);
}

/** 单格详情：野地收益预览 / NPC 城池驻军与库存（需侦察，v13）/ 驻军按兵种展开 */
export async function loadTileDetail(
  q: pg.Pool | pg.PoolClient,
  x: number,
  y: number,
  accountId?: string,
): Promise<TileDetailView | null> {
  const details = await loadTileDetails(q, [{ x, y }], accountId);
  return details[0] ?? null;
}

interface DetailRow extends TileQueryRow {
  army: Record<TroopKind, number>;
  remaining: import('../../common/src/native-garrison').TroopCounts | null;
  updated_at: Date;
  now: Date;
  building_to: number | null;
  finish_at: Date | null;
  fixed_city_id: number | null;
  owner_famous_name: string | null;
  owner_government: number;
  discard_cooldown: boolean;
}

export function loadTileDetails(
  q: pg.Pool | pg.PoolClient, points: readonly Coord[], accountId?: string,
): Promise<TileDetailView[]> {
  return queryTileDetails(q, points, accountId, DETAIL_SELECT, (_row, detail) => detail);
}

export function loadObservedTileDetails(
  q: pg.PoolClient, points: readonly Coord[], accountId: string,
): Promise<ObservedTile<TileDetailView>[]> {
  return queryTileDetails(q, points, accountId, OBSERVED_DETAIL_SELECT, observedTile);
}

async function queryTileDetails<T>(
  q: pg.Pool | pg.PoolClient, points: readonly Coord[], accountId: string | undefined, select: string,
  project: (row: DetailRow, detail: TileDetailView) => T,
): Promise<T[]> {
  const filter = tileFilter([points], 2, 'wt.');
  const { rows } = await q.query<DetailRow>(`${select} WHERE ${filter.sql}`, [accountId ?? null, ...filter.values]);
  const standing = accountId && rows.some(row => row.kind === 'city' || row.kind === 'npc_city')
    ? await loadBranchStanding(q, accountId) : null;
  const details: T[] = [];
  for (const row of rows) details.push(project(row, await tileDetailOf(q, row, accountId, standing)));
  return details;
}

async function tileDetailOf(
  q: pg.Pool | pg.PoolClient, row: DetailRow, accountId?: string, standing: BranchStanding | null = null,
): Promise<TileDetailView> {
  const view = tileView(row, accountId);
  const npc = row.npc as NpcCitySnapshot | null;
  const tileGarrison = row.kind === 'city' ? emptyArmy() : row.army;
  const garrisonTotal = Object.values(tileGarrison).reduce((sum, count) => sum + count, 0);
  // NPC 城池详情走侦察门控（v13）：未侦察为 null；已侦察返回最近一次快照（scoutedAt 为快照时间）。
  // 野地 / 玩家城池的驻军构成与野地收益保持 v12 的实时可见（玩家对抗阶段的情报规则另行设计）
  let npcView: TileDetailView['npc'] = null;
  if (row.kind === 'npc_city' && npc && row.intel_garrison) {
    const stock = row.intel_stock ?? {};
    npcView = {
      garrison: row.intel_garrison,
      ...(row.intel_detail ? { scoutDetail: row.intel_detail } : {}),
      ...(row.intel_total ? { garrisonTotal: row.intel_total } : {}),
      stock: {
        gold: stock.gold ?? 0,
        wood: stock.wood ?? 0,
        food: stock.food ?? 0,
        stone: stock.stone ?? 0,
        iron: stock.iron ?? 0,
      },
    };
  }
  // 侦察过的地块一律给出最近一次快照时间（v23，AISLG-62：此前仅 NPC 城池返回；
  // 字段原本就有，只是把 scout_intel 的联表值对非 NPC 地块也透出，无新增字段）
  const scoutedAt = row.intel_at ? row.intel_at.toISOString() : null;
  // v73（AISLG-193）：自己的城给精确库存；他人的城只给最近一次侦察快照（按侦察科技降级）
  let defenses: DefenseScoutView | null = null;
  if (row.kind === 'city' && row.owner_city_id) {
    if (accountId !== undefined && row.owner_account_id === accountId) {
      defenses = degradeDefenses(await loadCityDefenses(q, row.owner_city_id), 'exact');
    } else if (row.intel_defenses) {
      defenses = row.intel_defenses;
    }
  }
  const reserveStep = reserveStepOf(row, garrisonTotal);
  const detail: TileDetailView = {
    ...view,
    cityOccupy: cityOccupyView(row, standing, accountId),
    garrisonDetail: row.kind === 'npc_city' ? (npcView ? npcView.garrison : emptyArmy()) : tileGarrison,
    nativePower:
      // 营地格（v29 AISLG-76）的守军是营地的（TileView.camp 给范围），不是野地原住守军
      row.kind === 'wilderness' && !row.owner_city_id && !row.camp_json
        ? armyPower(nativeGarrisonFromState(row, row))
        : 0,
    wilderness:
      row.kind === 'wilderness' && isTerrain(row.terrain)
        ? {
            resource: TERRAIN_INFO[row.terrain].resource,
            bonusRate: wildernessBonusRate(row.terrain, row.level),
            gatherRate: row.owner_city_id && reserveStep
              ? Math.round(effectiveGatherOf(reserveStep.reserve, reserveStep.cap, reserveStep.drain))
              : 0,
          }
        : null,
    npc: npcView,
    scoutedAt,
    defenses,
    assists: await assistsOf(q, row, accountId),
    // 望楼的建造进度只给占着这块地的城的主人（v97，AISLG-232）
    facilityBuilding:
      accountId !== undefined && row.owner_account_id === accountId && row.kind === 'wilderness'
        ? facilityBuildingView({ kind: row.facility_kind ?? '', building_to: row.building_to, finish_at: row.finish_at })
        : null,
    wildFamousIntel: wildFamousDetail(row, scoutedAt !== null),
  };
  return detail;
}

/** 城防器械 / 协防的可见性：自己的城与盟友的城给出协防明细（v74），其余为 null */
async function assistsOf(
  q: pg.Pool | pg.PoolClient,
  row: TileQueryRow,
  accountId?: string,
): Promise<import('../../common/src/protocol-assist').AssistView[] | null> {
  if (row.kind !== 'city' || !row.owner_city_id) {
    return null;
  }
  const own = accountId !== undefined && row.owner_account_id === accountId;
  const side = row.owner_relation === 'ally' || row.owner_relation === 'friendly' || row.owner_is_ally === true;
  return own || side ? await loadCityAssists(q, row.owner_city_id) : null;
}

/** 在野名将详情（v54；v104 按账号）：本账号未拥有才给出；名字与属性只对侦察过的账号开放 */
function wildFamousDetail(row: TileQueryRow, scouted: boolean): TileDetailView['wildFamousIntel'] {
  if (!wildFamousMarked(row)) {
    return null;
  }
  if (!scouted) {
    return { scouted: false, name: null, attrs: null };
  }
  return {
    scouted: true,
    name: row.wild_hero ?? null,
    attrs: { lead: row.wild_lead ?? 0, force: row.wild_force ?? 0, wit: row.wild_wit ?? 0 },
  };
}
