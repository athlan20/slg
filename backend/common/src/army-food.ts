// 全军小时耗粮（v14，AISLG-58 起并入结算；v74 协防；v72 补给科技）：从 production.ts 拆出以
// 控制单文件行数（AISLG-317），行为与历史口径完全一致，production.ts 再导出保持原有引用路径。
//
// 城内驻军 ×CITY_TROOP_FOOD_MULTIPLIER（0.5） + 行军中（含返程）、野地驻军、协防与联盟集结
// ×FIELD_TROOP_FOOD_MULTIPLIER（1.0，仍是城内的 2 倍；v180 AISLG-412 起全军耗粮统一减半）。
// 读取时现查现算，不做事件驱动缓存，编成变化自然生效。
// 未知兵种按 0 计。v72（AISLG-192）：补给科技按每级 −3% 缩短耗粮（城内 / 行军 / 驻守同口径）；
// techs 未传时按城池所属账号现查，保证所有结算路径口径一致。
// 须在城池行已锁定的同一事务内调用，与结算取同一时刻的编成。
//
// 粮食（毛产量与耗粮）完全排除在固定城扩张折扣之外（AISLG-317），所以这里不参与折扣计算。

import type pg from 'pg';
import { armyFoodUsePerHour } from './troops';
import { supplyReductionPercent, type TechLevels } from './tech';
import { scaledRate } from './time-scale';
import { TROOP_KINDS, type TroopKind } from './protocol';

/** 城内驻军的耗粮倍数（v180 AISLG-412 起由 1 减半为 0.5，与野外部队保持 1:2 比例） */
export const CITY_TROOP_FOOD_MULTIPLIER = 0.5;

/** 野外部队（行军中 / 野地驻军 / 协防 / 集结）的耗粮倍数（v180 AISLG-412 起由 2 减半为 1，仍是城内的 2 倍） */
export const FIELD_TROOP_FOOD_MULTIPLIER = 1;

/** 全军耗粮与同批读取的城内驻军 / 在外部队计数（供 lockCityForMarch 复用，避免重复查表，AISLG-352） */
export interface ArmyFoodSnapshot {
  foodUsePerHour: number;
  cityArmy: Record<TroopKind, number>;
  /** 进行中非商队行军数 */
  deployMarches: number;
  /** 派出协防数 */
  deployAssists: number;
  /** 进行中/待命联盟集结数 */
  deployRallies: number;
}

/** 纯计算全军小时耗粮（城内 ×CITY_TROOP_FOOD_MULTIPLIER + 野外部队 ×FIELD_TROOP_FOOD_MULTIPLIER，含补给科技与时间缩放） */
export function computeArmyFoodUsePerHour(
  cityArmy: Partial<Record<TroopKind, number>>,
  fieldCounts: Partial<Record<TroopKind, number>>,
  techs?: Partial<TechLevels>,
): number {
  const supply = supplyReductionPercent(techs);
  const gross =
    CITY_TROOP_FOOD_MULTIPLIER * armyFoodUsePerHour(cityArmy) +
    FIELD_TROOP_FOOD_MULTIPLIER * armyFoodUsePerHour(fieldCounts);
  return scaledRate(gross * (1 - supply / 100));
}

export async function loadArmyFoodSnapshot(
  client: pg.Pool | pg.PoolClient,
  cityId: string,
  techs?: Partial<TechLevels>,
  opts: { hasTerritory?: boolean } = {},
): Promise<ArmyFoodSnapshot> {
  const city = await client.query(`SELECT troop, count FROM city_army WHERE city_id = $1`, [cityId]);
  const garrison = opts.hasTerritory === false
    ? { rows: [] }
    : await client.query(
        `SELECT ta.troop AS troop, ta.count AS count
         FROM tile_army ta JOIN world_tiles wt ON wt.x = ta.x AND wt.y = ta.y
         WHERE wt.owner_city_id = $1`,
        [cityId],
      );
  const marching = await client.query(
    `SELECT purpose, troops FROM marches WHERE from_city_id = $1 AND status = 'marching'`,
    [cityId],
  );
  // v74（AISLG-194）：协防部队的粮食由派出方出发城承担，按野外部队口径（1 倍，城内的 2 倍）计
  const assisting = await client.query(`SELECT troops FROM city_assist WHERE from_city_id = $1`, [cityId]);
  // v167（AISLG-348）：待命或行军中的联盟集结部队，按野外部队口径（1 倍，城内的 2 倍）由出发城承担
  const rallying = await client.query(
    `SELECT m.troops FROM alliance_rally_members m
     JOIN alliance_rallies r ON r.id = m.rally_id
     WHERE m.from_city_id = $1 AND r.status IN ('gathering', 'marching')`,
    [cityId],
  );
  const cityArmy = Object.fromEntries(TROOP_KINDS.map((kind) => [kind, 0])) as Record<TroopKind, number>;
  for (const row of city.rows as Array<{ troop: TroopKind; count: number }>) {
    if (row.troop in cityArmy) {
      cityArmy[row.troop] = Number(row.count);
    }
  }
  const fieldCounts: Partial<Record<TroopKind, number>> = {};
  const addField = (troop: string, count: number): void => {
    const value = Math.floor(count);
    if (value > 0) {
      fieldCounts[troop as TroopKind] = (fieldCounts[troop as TroopKind] ?? 0) + value;
    }
  };
  for (const row of garrison.rows as Array<{ troop: TroopKind; count: number }>) {
    addField(row.troop, row.count);
  }
  let deployMarches = 0;
  for (const row of marching.rows as Array<{ purpose?: string; troops: Partial<Record<TroopKind, number>> | null }>) {
    if (row.purpose !== 'caravan') {
      deployMarches += 1;
    }
    for (const [troop, count] of Object.entries(row.troops ?? {})) {
      addField(troop, count ?? 0);
    }
  }
  for (const row of assisting.rows as Array<{ troops: Partial<Record<TroopKind, number>> | null }>) {
    for (const [troop, count] of Object.entries(row.troops ?? {})) {
      addField(troop, count ?? 0);
    }
  }
  for (const row of rallying.rows as Array<{ troops: Partial<Record<TroopKind, number>> | null }>) {
    for (const [troop, count] of Object.entries(row.troops ?? {})) {
      addField(troop, count ?? 0);
    }
  }
  let supply = techs ? supplyReductionPercent(techs) : null;
  if (supply === null) {
    const techRes = await client.query(
      `SELECT t.level FROM account_techs t JOIN cities c ON c.account_id = t.account_id
       WHERE c.id = $1 AND t.tech = 'supply'`,
      [cityId],
    );
    supply = supplyReductionPercent({ supply: techRes.rowCount ? Number(techRes.rows[0].level) : 0 });
  }
  const gross =
    CITY_TROOP_FOOD_MULTIPLIER * armyFoodUsePerHour(cityArmy) +
    FIELD_TROOP_FOOD_MULTIPLIER * armyFoodUsePerHour(fieldCounts);
  return {
    foodUsePerHour: scaledRate(gross * (1 - supply / 100)),
    cityArmy,
    deployMarches,
    deployAssists: assisting.rows.length,
    deployRallies: rallying.rows.length,
  };
}

export async function loadArmyFoodUsePerHour(
  client: pg.Pool | pg.PoolClient,
  cityId: string,
  techs?: Partial<TechLevels>,
  opts?: { hasTerritory?: boolean },
): Promise<number> {
  return (await loadArmyFoodSnapshot(client, cityId, techs, opts)).foodUsePerHour;
}
