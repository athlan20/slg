// 世界地图与地块的视图映射及查询（v12）。handlers-world 与 notify 共用；
// 野地 / NPC 数值规则见 common/src/world.ts，本文件只做行到视图的映射。

import { tileFilter, type TileArea } from '../../common/src/tile-area';
import { campRowFromJson, ytTileCampView } from '../../common/src/yellow-turban-db';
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
import { loadNativeGarrison } from '../../common/src/native-garrison';
import { advanceTile, effectiveGatherOf, type TileReserveStep } from '../../common/src/wilderness-reserve';
import { reserveViewFrom } from './reserve-view';
import { FAMOUS_PRODUCTION_BONUS_PERCENT, famousRecoversAt, famousStage } from '../../common/src/famous-city';
import { famousEffectView } from '../../common/src/famous-effects';
import { loadTileArmy, type TileRow } from '../../common/src/world-db';
import { facilityBuildingView, loadFacility, tileFacilityView } from '../../common/src/facility-db';
import { factionDefOf } from '../../common/src/faction';
import { getFactionEnabled } from '../../common/src/faction-config';
import { honorTitleJoinSql } from '../../common/src/honor-title';
import {
  TERRAIN_INFO,
  npcStockTierOf,
  wildernessBonusRate,
  type NpcCitySnapshot,
} from '../../common/src/world';

/** 地图查询的联表行：占领者信息、驻军总数与请求账号的侦察快照一并取回 */
interface TileQueryRow extends TileRow {
  /** 野地储量（v61）与归属方城池的结算时刻（储量推进到当前时刻须从结算时刻起算） */
  owner_settled_at?: Date | null;
  owner_account_id: string | null;
  /** 占领者与请求账号同一联盟（v67，AISLG-182；自己不算盟友） */
  owner_is_ally?: boolean;
  /** 本账号能否向城主协防（v95，AISLG-226）：同联盟或友盟（relation = friendly，不含冷却期）；自己为 false */
  owner_can_assist?: boolean | null;
  owner_username: string | null;
  owner_nobility?: number | null;
  /** 展示称号与冠军标记（v119，AISLG-271）：行军 honorTitleJoinSql 的联表值 */
  owner_display_title?: string | null;
  owner_champion?: boolean | null;
  /** 城池格是否为该账号的主城（v119）：建城时刻 = 账号最早建城时刻 */
  owner_is_main_city?: boolean | null;
  owner_relation?: string | null;
  owner_city_name: string | null;
  garrison: number | null;
  /** 请求账号对该地块的侦察快照（scout_intel.detail 拆列）；未侦察均为 null */
  intel_garrison: Record<TroopKind, number> | null;
  /** 侦察快照里的城防器械（v73，AISLG-193） */
  intel_defenses?: DefenseScoutView | null;
  intel_stock: Partial<Record<'gold' | 'wood' | 'food' | 'stone' | 'iron', number>> | null;
  intel_at: Date | null;
  /** 侦察详细度与总兵力范围（v27 AISLG-77；历史情报缺省 = exact） */
  intel_detail?: 'rough' | 'kinds' | 'exact' | null;
  /** 老巢格的灭亡时刻（v101，AISLG-241；null = 本季还在） */
  lair_destroyed_at?: Date | null;
  intel_total?: { min: number; max: number } | null;
  /** 进行中的黄巾营地 / 老巢（v29 AISLG-76；row_to_json，日期为字符串） */
  camp_json?: Record<string, unknown> | null;
  /** 城主的账号级保护截止（v38 AISLG-122；非城池地块为 null） */
  owner_newbie_until?: Date | null;
  owner_shield_until?: Date | null;
  /** 城主的城级被动免战截止（v38 AISLG-122；非城池地块为 null） */
  owner_city_truce_until?: Date | null;
  /** 野地换主保护截止（v39 AISLG-123；非野地为 null） */
  owner_changed_until?: Date | null;
  /** 城防值原始列与结算时刻（v40 AISLG-124；主城 / 非城池为 null） */
  durability?: number | null;
  durability_settled_at?: Date | null;
  /** 城主的最早建城时刻（判定主城：created_at 相等即主城） */
  owner_created_at?: Date | null;
  owner_main_created_at?: Date | null;
  /** 城主的「维修」科技等级（v72，AISLG-192；城防值与展示口径一致地回涨） */
  owner_repair_level?: number | null;
  /** 名城任期到期时刻（v111，AISLG-259；被玩家占领的名城才有值） */
  owner_famous_expires_at?: Date | null;
  /** 本账号在这座名城上的到期封禁截止（v111，AISLG-259；famous_expiry_bans） */
  requester_ban_until?: Date | null;
  /** 望楼（v97，AISLG-232）：地块上的设施类别与已建成等级（还在建第一级时 level 为 0）；没有设施为 null */
  facility_kind?: string | null;
  facility_level?: number | null;
  /** 在野名将落位（v54）：名字 / 属性；wild_claimed = **本账号**已拥有该名将（v104，AISLG-245 起按账号判） */
  wild_hero?: string | null;
  wild_lead?: number | null;
  wild_force?: number | null;
  wild_wit?: number | null;
  wild_claimed?: boolean | null;
}

// $1 恒为请求账号 id（NPC 城池的 garrison 掩蔽按其侦察快照判定，v17；null 匹配不到任何行）
const TILE_SELECT = `
  SELECT wt.x, wt.y, wt.terrain, wt.kind, wt.level, wt.owner_city_id, wt.npc, wt.plundered_at,
         c.account_id AS owner_account_id, a.username AS owner_username, a.nobility AS owner_nobility, c.name AS owner_city_name,
         honor_title.owner_display_title, COALESCE(honor_champion.owner_champion, false) AS owner_champion,
         (c.created_at IS NOT NULL AND c.created_at = om.first_created) AS owner_is_main_city,
         (am_me.alliance_id IS NOT NULL AND am_me.alliance_id = am_o.alliance_id AND c.account_id <> $1) AS owner_is_ally,
         (c.account_id <> $1 AND ((am_me.alliance_id IS NOT NULL AND am_me.alliance_id = am_o.alliance_id) OR r.relation = 'friendly')) AS owner_can_assist,
         CASE
           WHEN c.account_id = $1 THEN 'self'
           WHEN am_me.alliance_id IS NOT NULL AND am_me.alliance_id = am_o.alliance_id THEN 'ally'
           WHEN r.relation = 'friendly' THEN 'friendly'
           WHEN r.relation = 'hostile' THEN 'hostile'
           WHEN r.relation = 'neutral' AND r.no_attack_until > now() THEN 'friendly'
           ELSE 'neutral'
         END AS owner_relation,
         c.truce_until AS owner_city_truce_until, a.newbie_until AS owner_newbie_until, a.self_truce_until AS owner_shield_until,
         wt.owner_changed_until, c.durability, c.durability_settled_at,
         at.level AS owner_repair_level,
         c.created_at AS owner_created_at, om.first_created AS owner_main_created_at,
         COALESCE(ta.total, 0)::int AS garrison,
         si.detail->'garrison' AS intel_garrison, si.detail->'npcStock' AS intel_stock, si.scouted_at AS intel_at,
         si.detail->'defenses' AS intel_defenses,
         si.detail->>'detail' AS intel_detail, si.detail->'garrisonTotal' AS intel_total,
         row_to_json(yc) AS camp_json,
         wt.wild_hero, wt.wild_lead, wt.wild_force, wt.wild_wit, wt.faction_lair,
         fl.destroyed_at AS lair_destroyed_at,
         wt.reserve, wt.reserve_at, c.settled_at AS owner_settled_at, c.famous_expires_at AS owner_famous_expires_at,
         (SELECT b.until FROM famous_expiry_bans b
           WHERE b.famous_name = COALESCE(c.famous_name, wt.npc->'famous'->>'name')
             AND b.account_id = $1 AND b.until > now()) AS requester_ban_until,
         wf.kind AS facility_kind, wf.level AS facility_level,
         EXISTS (SELECT 1 FROM famous_heroes fh WHERE fh.name = wt.wild_hero AND fh.owner_account_id = $1) AS wild_claimed
  FROM world_tiles wt
  LEFT JOIN cities c ON c.id = wt.owner_city_id
  LEFT JOIN accounts a ON a.id = c.account_id
  LEFT JOIN account_techs at ON at.account_id = c.account_id AND at.tech = 'repair'
  LEFT JOIN alliance_members am_me ON am_me.account_id = $1
  LEFT JOIN alliance_members am_o ON am_o.account_id = c.account_id
  LEFT JOIN alliance_relations r ON r.a_id = LEAST(am_me.alliance_id, am_o.alliance_id)
    AND r.b_id = GREATEST(am_me.alliance_id, am_o.alliance_id)
  LEFT JOIN (SELECT account_id, MIN(created_at) AS first_created FROM cities GROUP BY account_id) om
    ON om.account_id = c.account_id
  LEFT JOIN (SELECT x, y, sum(count) AS total FROM tile_army GROUP BY x, y) ta
    ON ta.x = wt.x AND ta.y = wt.y
  LEFT JOIN scout_intel si ON si.account_id = $1 AND si.x = wt.x AND si.y = wt.y
  LEFT JOIN yt_camps yc ON yc.x = wt.x AND yc.y = wt.y AND yc.status = 'active'
  LEFT JOIN wilderness_facilities wf ON wf.x = wt.x AND wf.y = wt.y
  LEFT JOIN faction_lairs fl ON fl.key = wt.faction_lair
  ${honorTitleJoinSql('c.account_id')}
`;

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
  if (!row.owner_account_id || row.owner_account_id === requesterAccountId) {
    return null;
  }
  if (row.kind !== 'city' && row.kind !== 'wilderness') {
    return null;
  }
  return {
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

export async function loadWorldArea(
  q: pg.Pool | pg.PoolClient, accountId: string | undefined, ...area: TileArea
): Promise<TileView[]> {
  const filter = tileFilter(area, 2, 'wt.');
  const res = await q.query(
    `${TILE_SELECT} WHERE ${filter.sql} ORDER BY wt.y, wt.x`,
    [accountId ?? null, ...filter.values],
  );
  return (res.rows as TileQueryRow[]).map((row) => tileView(row, accountId ?? undefined));
}

/** 单格详情：野地收益预览 / NPC 城池驻军与库存（需侦察，v13）/ 驻军按兵种展开 */
export async function loadTileDetail(
  q: pg.Pool | pg.PoolClient,
  x: number,
  y: number,
  accountId?: string,
): Promise<TileDetailView | null> {
  const res = await q.query(`${TILE_SELECT} WHERE wt.x = $2 AND wt.y = $3`, [accountId ?? null, x, y]);
  if (!res.rowCount) {
    return null;
  }
  const row = res.rows[0] as TileQueryRow;
  const view = tileView(row, accountId);
  const npc = row.npc as NpcCitySnapshot | null;
  const tileGarrison = row.kind === 'city' ? emptyArmy() : await loadTileArmy(q, x, y);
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
    garrisonDetail: row.kind === 'npc_city' ? (npcView ? npcView.garrison : emptyArmy()) : tileGarrison,
    nativePower:
      // 营地格（v29 AISLG-76）的守军是营地的（TileView.camp 给范围），不是野地原住守军
      row.kind === 'wilderness' && !row.owner_city_id && !row.camp_json
        ? armyPower(await loadNativeGarrison(q, row))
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
        ? facilityBuildingView(await loadFacility(q, x, y))
        : null,
    plunderedAt: row.plundered_at ? row.plundered_at.toISOString() : null,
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
