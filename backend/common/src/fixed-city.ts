// 固定城的对外视图（AISLG-316）：静态配置与落位 / 登记在 fixed-cities.ts 与 fixed-cities-db.ts
// （同事负责）；本文件只把 fixed_cities 行 + 归属查询组装成 GET_STATE 的 fixedCities 项。
// 归属不写进 fixed_cities：被占领的固定城是 world_tiles.kind='city' + cities 行，按坐标关联。
import { eliteTroopOfFixedCity, fixedCitySpecialtyName, type FixedCityDef } from './fixed-cities';
import { famousEffectView, famousThemeBuildingOf, type FamousEffectView } from './famous-effects';
import type { BuildingKind, TroopKind } from './protocol';

/** fixed_cities 表的一行（仅本季已刷出的城；归属按坐标 JOIN 得到） */
export type FixedCityRow = FixedCityDef;

/** GET_STATE data.fixedCities 的一项：配置字段 + 当前城主 + 是否本人持有 */
export interface FixedCityView extends FixedCityDef {
  /** 当前城主账号 id；无主（NPC 驻守）为 null */
  ownerId: string | null;
  /** 当前城主账号昵称；无主为 null */
  ownerName: string | null;
  /** 请求账号是否持有这座城（ownerId === 请求账号 id） */
  mine: boolean;
  /** 占领该固定城后在当地军营可招募的专属兵种（AISLG-337；无专属兵为 null） */
  eliteTroop: TroopKind | null;
  /** 占领该固定城后生效的特色效果（AISLG-338；非 8 座特色城为 null） */
  famousEffect: FamousEffectView | null;
  /** 占领该固定城后上限提升至 25 级的主题建筑（AISLG-338；非 8 座特色城为 null） */
  themeBuilding: BuildingKind | null;
}

/** 把 fixed_cities + 归属查询结果组装成对外的固定城视图 */
export function fixedCityView(
  row: FixedCityDef & { owner_id?: string | null; owner_name?: string | null },
  accountId: string,
): FixedCityView {
  const ownerId = row.owner_id ?? null;
  const specialty = fixedCitySpecialtyName(row.id);
  return {
    id: row.id,
    name: row.name,
    tier: row.tier,
    x: row.x,
    y: row.y,
    ownerId,
    ownerName: ownerId ? (row.owner_name ?? null) : null,
    mine: ownerId !== null && ownerId === accountId,
    eliteTroop: eliteTroopOfFixedCity(row.id),
    famousEffect: famousEffectView(specialty),
    themeBuilding: famousThemeBuildingOf(specialty),
  };
}