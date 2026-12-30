import { marchStage } from './march-diagnostics';
import { phase } from '../../common/src/perf';
import { marchPhase } from './march-phase-timing';
// 出征 / 侦察专用轻量锁城快照（AISLG-319，AISLG-352 去重查询）：
// 与 lockCitySnapshot 保持相同锁序（cities FOR UPDATE）与资源懒结算口径，
// 仅加载出征 / 侦察校验必需的字段（建筑等级、科技、领地、驻军、在外部队数），
// 跳过 builds / recruits / defense / troopPools / inBattle / assistsIn / stratagems / guardHero 等无关查询，
// 并透传已加载的科技与驻军/行军快照，避免同一事务内重复查表。

import pg from 'pg';
import type { Resources, TroopKind } from '../../common/src/protocol';
import {
  loadArmyFoodSnapshot,
  loadBuildingLevels,
  settleCityProduction,
  type BuildingLevels,
  type CityProductionRow,
} from '../../common/src/production';
import { loadTechLevels } from '../../common/src/tech-db';
import type { TechLevels } from '../../common/src/tech';
import { loadTerritory } from '../../common/src/world-db';
import { effectiveFamousEffectName } from '../../common/src/fixed-cities';
import { moveAttackLockAt } from '../../common/src/move-city-db';
import { currentCityId } from './city-scope';

export interface MarchCitySnapshot {
  cityId: string;
  x: number | null;
  y: number | null;
  famousName: string | null;
  effectName: string | null;
  levels: BuildingLevels;
  techs: TechLevels;
  resources: Resources;
  army: Record<TroopKind, number>;
  /** 本城在外部队数：进行中非商队行军 + 名下野地数 + 派出协防数（与 deployCountOf 同口径） */
  deployCount: number;
  /** 锁城时刻的数据库时钟 */
  dbNow: Date;
  moveLock: ReturnType<typeof moveAttackLockAt>;
}

export async function lockCityForMarch(
  client: pg.PoolClient,
  accountId: string,
  cityId: string | undefined = currentCityId(),
): Promise<MarchCitySnapshot | null> {
  const sel = await client.query(
    `SELECT id, x, y, gold, wood, food, stone, iron,
            settled_at, gold_rem, food_rem, wood_rem, stone_rem, iron_rem,
            population, population_rem, famous_name, move_lock_until, now() AS db_now,
            (SELECT f.id FROM fixed_cities f WHERE f.x = cities.x AND f.y = cities.y) AS fixed_id
     FROM cities WHERE account_id = $1 AND ($2::uuid IS NULL OR id = $2::uuid)
     ORDER BY created_at LIMIT 1 FOR UPDATE`,
    [accountId, cityId ?? null],
  );
  if (!sel.rowCount) {
    return null;
  }
  const row = sel.rows[0] as CityProductionRow & {
    x: number | null;
    y: number | null;
    famous_name: string | null;
    db_now: Date;
    move_lock_until: Date | null;
    fixed_id: number | null;
  };
  // AISLG-377：snapshot_ms 覆盖锁城后的建筑/科技/领地/驻军快照查询（父阶段 city_ms 的子阶段）
  const { levels, techs, territory, foodSnap } = await marchPhase('snapshot_ms', async () => {
    const levels = await loadBuildingLevels(client, row.id);
    const techs = await loadTechLevels(client, accountId);
    const territory = await loadTerritory(client, row.id);
    const foodSnap = await loadArmyFoodSnapshot(client, row.id, techs, { hasTerritory: territory.length > 0 });
    return { levels, techs, territory, foodSnap };
  });
  const effectName = effectiveFamousEffectName(row.famous_name, row.fixed_id);
  marchStage('production');
  const settled = await phase('production_ms', () => settleCityProduction(
    client, row, levels, row.db_now, territory, foodSnap.foodUsePerHour, { techs },
  ));
  return {
    cityId: row.id,
    x: row.x,
    y: row.y,
    famousName: row.famous_name,
    effectName,
    levels,
    techs,
    resources: settled.resources,
    army: foodSnap.cityArmy,
    deployCount: foodSnap.deployMarches + territory.length + foodSnap.deployAssists + foodSnap.deployRallies,
    dbNow: row.db_now,
    moveLock: moveAttackLockAt(row.move_lock_until, row.db_now),
  };
}
