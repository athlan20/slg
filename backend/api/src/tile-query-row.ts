import type { ObservedTileFact } from '../../common/src/fog-db';
import type { TroopKind } from '../../common/src/protocol';
import type { DefenseScoutView } from '../../common/src/protocol-defense';
import type { TileRow } from '../../common/src/world-db';

/** 地图查询的联表行：占领者信息、驻军总数与请求账号的侦察快照一并取回 */
export interface TileQueryRow extends TileRow {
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
  owner_item_truce_until?: Date | null;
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
  world_revision?: string;
  wild_hero?: string | null;
  wild_lead?: number | null;
  wild_force?: number | null;
  wild_wit?: number | null;
  wild_claimed?: boolean | null;
}

export interface ObservedTile<T> {
  tile: T;
  fact: ObservedTileFact | null;
}

export function observedTile<T>(row: TileQueryRow, tile: T): ObservedTile<T> {
  if (row.world_revision === undefined || row.facility_level === undefined || row.wild_hero === undefined ||
      typeof row.wild_claimed !== 'boolean' || row.owner_city_id === undefined || row.owner_account_id === undefined ||
      row.owner_username === undefined || row.owner_city_name === undefined || row.npc === undefined ||
      row.kind === undefined || row.terrain === undefined || row.level === undefined) {
    return { tile, fact: null };
  }
  return {
    tile,
    fact: {
      x: row.x,
      y: row.y,
      kind: row.kind,
      terrain: row.terrain,
      level: Number(row.level ?? 0),
      ownerCityId: row.owner_city_id,
      ownerAccountId: row.owner_account_id,
      ownerUsername: row.owner_username,
      ownerCityName: row.owner_city_name,
      famous: Object.hasOwn(row.npc ?? {}, 'famous'),
      wildFamous: row.wild_hero !== null && !row.wild_claimed,
      facilityLevel: Math.max(0, Number(row.facility_level ?? 0)),
      worldRevision: row.world_revision,
    },
  };
}
