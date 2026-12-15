// 持城集合变化前的分段结算（AISLG-317）。
//
// 分城非粮 / 人口折扣按「账号名下固定分城的等效城数」确定（见 city-economy.ts），而
// 城池资源是懒结算的：一次结算把 settled_at 到当前时刻的整段区间按**当前**折扣入账。
// 于是占下 / 失去一座固定城时，若不在变更前先结算，新折扣会追溯作用到变更前的旧区间
// （占城 → 追溯扣减后方守军的粮食以外的产出；失城 → 追溯增产），这正是验收第 5 条要
// 排除的情形。
//
// 调用约定（占领限制由 AISLG-316 实现，这里只提供「变更前结算」这一步）：
// - 在锁序 cities → world_tiles 的**城池阶段**、地块锁之前调用，传变更时刻与受影响账号；
// - 本函数按城市 id 升序加锁，尽量避免与其它路径的加锁顺序构成死锁环；
// - 城池行已锁在同一事务里时重复加锁无害，重复结算的区间为空、不产生额外产出。

import type pg from 'pg';
import { loadAccountFixedCities } from './city-economy';
import {
  loadArmyFoodUsePerHour,
  loadBuildingLevels,
  settleCityProduction,
  type CityProductionRow,
} from './production';
import { loadTerritory } from './world-db';

/** 把单城生产结算到 target（缺省取数据库 now）；返回是否结算了现存城行 */
export async function settleCityToMoment(
  client: pg.PoolClient,
  cityId: string,
  target: Date | null = null,
): Promise<boolean> {
  const res = await client.query(
    `SELECT id, gold, wood, food, stone, iron,
            settled_at, gold_rem, food_rem, wood_rem, stone_rem, iron_rem,
            population, population_rem
     FROM cities WHERE id = $1 FOR UPDATE`,
    [cityId],
  );
  if (!res.rowCount) {
    return false;
  }
  const row = res.rows[0] as CityProductionRow;
  const levels = await loadBuildingLevels(client, cityId);
  const territory = await loadTerritory(client, cityId);
  const armyFoodUsePerHour = await loadArmyFoodUsePerHour(client, cityId);
  let settleTo = target;
  if (!settleTo) {
    const nowRes = await client.query(`SELECT now() AS now`);
    settleTo = (nowRes.rows[0] as { now: Date }).now;
  }
  const anchor = settleTo > row.settled_at ? settleTo : row.settled_at;
  await settleCityProduction(client, row, levels, anchor, territory, armyFoodUsePerHour);
  return true;
}

/**
 * 固定分城集合即将变化：把受影响账号名下**全部**固定分城结算到变更时刻（旧折扣覆盖旧区间）。
 * accountIds 通常传攻守双方；返回实际结算的城池 id（升序，便于测试断言）。
 */
export async function settleExpansionBeforeOwnershipChange(
  client: pg.PoolClient,
  accountIds: readonly (string | null | undefined)[],
  target: Date | null = null,
): Promise<string[]> {
  const cityIds = new Set<string>();
  for (const accountId of new Set(accountIds)) {
    if (!accountId) {
      continue;
    }
    for (const city of await loadAccountFixedCities(client, accountId)) {
      cityIds.add(city.id);
    }
  }
  const settled: string[] = [];
  for (const cityId of [...cityIds].sort()) {
    if (await settleCityToMoment(client, cityId, target)) {
      settled.push(cityId);
    }
  }
  return settled;
}