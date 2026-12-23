// 出征 / 侦察专用轻量锁城快照（AISLG-319）：
// 与 lockCitySnapshot 保持相同锁序（cities FOR UPDATE）与资源懒结算口径，
// 仅加载出征 / 侦察校验必需的字段（建筑等级、科技、领地、驻军、在外部队数），
// 跳过 builds / recruits / defense / troopPools / inBattle / assistsIn / stratagems / guardHero 等无关查询。

import pg from 'pg';
import type { Resources, TroopKind } from '../../common/src/protocol';
import {
  loadArmyFoodUsePerHour,
  loadBuildingLevels,
  settleCityProduction,
  type BuildingLevels,
  type CityProductionRow,
} from '../../common/src/production';
import { loadTechLevels } from '../../common/src/tech-db';
import type { TechLevels } from '../../common/src/tech';
import { loadTerritory } from '../../common/src/world-db';
import { effectiveFamousEffectName } from '../../common/src/fixed-cities';
import { loadFixedCityByCityId } from '../../common/src/fixed-city-db';
import { currentCityId } from './city-scope';
import { loadCityArmy } from './views';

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
}

export async function lockCityForMarch(
  client: pg.PoolClient,
  accountId: string,
  cityId: string | undefined = currentCityId(),
): Promise<MarchCitySnapshot | null> {
  const sel = await client.query(
    `SELECT id, x, y, gold, wood, food, stone, iron,
            settled_at, gold_rem, food_rem, wood_rem, stone_rem, iron_rem,
            population, population_rem, famous_name, now() AS db_now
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
  };
  const levels = await loadBuildingLevels(client, row.id);
  const fixedCity = await loadFixedCityByCityId(client, row.id);
  const effectName = effectiveFamousEffectName(row.famous_name, fixedCity ? fixedCity.id : null);
  const techs = await loadTechLevels(client, accountId);
  const territory = await loadTerritory(client, row.id);
  const armyFoodUsePerHour = await loadArmyFoodUsePerHour(client, row.id);
  const settled = await settleCityProduction(client, row, levels, row.db_now, territory, armyFoodUsePerHour);
  const army = await loadCityArmy(client, row.id);
  const deployRes = await client.query(
    `SELECT
       (SELECT count(*)::int FROM marches WHERE from_city_id = $1 AND status = 'marching' AND purpose <> 'caravan') AS marches,
       (SELECT count(*)::int FROM city_assist WHERE from_city_id = $1) AS assists,
       (SELECT count(*)::int FROM alliance_rally_members m JOIN alliance_rallies r ON r.id = m.rally_id WHERE m.from_city_id = $1 AND r.status IN ('gathering', 'marching')) AS rallies`,
    [row.id],
  );
  const counts = deployRes.rows[0] as { marches: number; assists: number; rallies: number };
  return {
    cityId: row.id,
    x: row.x,
    y: row.y,
    famousName: row.famous_name,
    effectName,
    levels,
    techs,
    resources: settled.resources,
    army,
    deployCount: counts.marches + territory.length + counts.assists + counts.rallies,
    dbNow: row.db_now,
  };
}
