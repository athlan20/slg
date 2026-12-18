// 固定城分城扩张经济（AISLG-317）的数据库侧用例：读取折扣基数、离线结算口径、分段结算。
// 需要真实 PostgreSQL：设置 TEST_DATABASE_URL（在其所指服务器上另建一次性数据库，别指向开发库），
// 否则跳过。fixed_cities 由 AISLG-316 建表；本用例按同一 DDL 自建，验证「316 未合入时降级」。

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import {
  expansionDecayMultiplier,
  loadPlunderExpansionPercent,
  loadAccountFixedCities,
  loadCityExpansion,
  resetFixedCitiesAvailability,
} from '../common/src/city-economy';
import { settleExpansionBeforeOwnershipChange } from '../common/src/city-economy-settle';
import {
  emptyBuildingLevels,
  loadArmyFoodUsePerHour,
  loadBuildingLevels,
  productionPerHour,
  settleCityProduction,
  type BuildingLevels,
  type CityProductionRow,
} from '../common/src/production';
import { loadTerritory } from '../common/src/world-db';
import { projectStarvation } from '../common/src/starvation';
import { setTimeScaleCache } from '../common/src/time-scale';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;
const FIXED_CITIES_DDL = `
CREATE TABLE IF NOT EXISTS fixed_cities (
  id integer PRIMARY KEY,
  name text NOT NULL,
  tier text NOT NULL,
  x integer NOT NULL,
  y integer NOT NULL,
  UNIQUE (x, y)
)`;

const HOUR_MS = 3_600_000;
const T0 = new Date('2024-01-01T00:00:00Z');

/** 逐城建筑等级（目标城用）：四种资源建筑 + 官府 + 民房 */
const TARGET_BUILDINGS: Partial<BuildingLevels> = {
  farm: 3, lumber_mill: 3, quarry: 3, iron_mine: 3, government: 3, house: 3,
};

describe('固定城扩张经济（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let tmp: TempDatabase;
  let pool: pg.Pool;
  let seq = 0;
  let fixedSeq = 0;
  let cursor = 100;

  function nextPos(): { x: number; y: number } {
    cursor += 3;
    return { x: cursor, y: 4000 + (cursor % 100) };
  }

  async function newAccount(label: string): Promise<string> {
    seq += 1;
    const res = await pool.query(
      `INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`,
      [`city-econ-${label}-${seq}-${Date.now()}`],
    );
    return res.rows[0].id as string;
  }

  /** 建城：main 用更早的 created_at，保证「主城 = 最早创建的城」口径确定 */
  async function addCity(accountId: string, name: string, pos: { x: number; y: number }, main = false): Promise<string> {
    const res = await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron, x, y, created_at)
       VALUES ($1, $2, 0, 0, 0, 0, 0, $3, $4, ${main ? `now() - interval '1 hour'` : 'now()'}) RETURNING id`,
      [accountId, name, pos.x, pos.y],
    );
    return res.rows[0].id as string;
  }

  async function addFixed(tier: string, pos: { x: number; y: number }): Promise<void> {
    fixedSeq += 1;
    await pool.query(
      `INSERT INTO fixed_cities (id, name, tier, x, y) VALUES ($1, $2, $3, $4, $5)`,
      [fixedSeq, `固${fixedSeq}`, tier, pos.x, pos.y],
    );
  }

  async function setBuildings(cityId: string, levels: Partial<BuildingLevels>): Promise<void> {
    for (const [kind, level] of Object.entries(levels)) {
      await pool.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, $2, $3)`, [cityId, kind, level]);
    }
  }

  async function levelsOf(cityId: string): Promise<BuildingLevels> {
    return loadBuildingLevels(pool, cityId);
  }

  /** 单城的毛产量 / 耗粮 / 净粮（与 CityView、结算同口径） */
  async function productionSummary(cityId: string): Promise<{
    multiplier: number; food: number; wood: number; armyUse: number; net: number; growth: number;
  }> {
    const client = await pool.connect();
    try {
      const levels = await loadBuildingLevels(client, cityId);
      const expansion = await loadCityExpansion(client, cityId);
      const rates = productionPerHour(levels, undefined, 0, {}, 0, expansion.multiplier);
      const armyUse = await loadArmyFoodUsePerHour(client, cityId, {});
      return {
        multiplier: expansion.multiplier,
        food: rates.food,
        wood: rates.wood,
        armyUse,
        net: rates.food - armyUse,
        growth: 10 * levels.house * (levels.house + 1) * expansion.multiplier,
      };
    } finally {
      client.release();
    }
  }

  /** 建一座「count 座同档固定城」的账号：返回最后一座（目标城）与账号 */
  async function fixedScenario(tier: string, count: number): Promise<{ accountId: string; targetId: string }> {
    const accountId = await newAccount(`scenario-${tier}-${count}`);
    await addCity(accountId, '主城', nextPos(), true);
    let targetId = '';
    for (let index = 0; index < count; index += 1) {
      const pos = nextPos();
      const cityId = await addCity(accountId, `固定城${index}`, pos);
      await addFixed(tier, pos);
      targetId = cityId;
    }
    await setBuildings(targetId, TARGET_BUILDINGS);
    await pool.query(`INSERT INTO city_army (city_id, troop, count) VALUES ($1, 'militia', 100)`, [targetId]);
    return { accountId, targetId };
  }

  before(async () => {
    setTimeScaleCache(1);
    resetFixedCitiesAvailability();
    tmp = await createTempDatabase(dbUrl as string, 'cityecon');
    pool = new pg.Pool({ connectionString: tmp.url, max: 4 });
    await ensureSchema(pool);
    await pool.query(FIXED_CITIES_DDL);
  });

  after(async () => {
    await pool?.end();
    await tmp?.drop();
  });

  test('执政令错时使用和过期，离线五小时按 0/1/2/1/0 张分段，粮食无损', async () => {
    const { accountId, targetId } = await fixedScenario('SSS', 13);
    const at = (h: number) => new Date(T0.getTime() + h * HOUR_MS);
    await pool.query('UPDATE cities SET settled_at=$2, population=0 WHERE id=$1', [targetId, T0]);
    await pool.query(`INSERT INTO governance_orders(account_id,starts_at,expires_at)
      VALUES ($1,$2,$4),($1,$3,$5)`, [accountId, at(1), at(2), at(3), at(4)]);
    const levels = await levelsOf(targetId);
    const rates = [0.5, 0.6, 0.7, 0.6, 0.5].map(m => productionPerHour(levels, undefined, 0, {}, 0, m));
    const client = await pool.connect();
    try {
      const row = (await client.query('SELECT * FROM cities WHERE id=$1', [targetId])).rows[0];
      const done = await settleCityProduction(client, row, levels, at(5));
      assert.equal(done.resources.wood, rates.reduce((sum,r) => sum+r.wood, 0));
      assert.equal(done.resources.food, 5 * rates[0].food);
      assert.equal(done.population, 348);
      for (const [h, expected] of [85,88,91,88,85].entries()) {
        assert.equal(await loadPlunderExpansionPercent(client, accountId, at(h)), expected);
      }
      await client.query('INSERT INTO governance_orders(account_id,starts_at,expires_at) VALUES ($1,$2,$3)', [accountId, at(2), at(3)]);
      assert.equal(await loadPlunderExpansionPercent(client, accountId, at(2)), 94);
    } finally {
      client.release();
    }
  });

  test('折扣基数只算固定分城：主城与存量普通分城不打折，固定分城按等效城数打折', async () => {
    const accountId = await newAccount('weights');
    const mainId = await addCity(accountId, '主城', nextPos(), true);
    const legacy = await addCity(accountId, '存量普通分城', nextPos());
    const fixedPos = nextPos();
    const fixedId = await addCity(accountId, '固定分城', fixedPos);
    await addFixed('S', fixedPos);

    let main = await loadCityExpansion(pool, mainId);
    assert.equal(main.isFixedBranch, false);
    assert.equal(main.multiplier, 1);
    assert.equal(main.totalWeight, 0.6, '主城口径的等效城数照实反映账号固定分城');
    assert.equal((await loadCityExpansion(pool, legacy)).multiplier, 1, '存量普通分城保持原产能');
    let fixed = await loadCityExpansion(pool, fixedId);
    assert.equal(fixed.isFixedBranch, true);
    assert.equal(fixed.totalWeight, 0.6, '前 3 等效城内不衰减');
    assert.equal(fixed.multiplier, 0.6);

    // 再补 5 座 S 档固定分城：等效城数 6 × 0.6 = 3.6
    for (let index = 0; index < 5; index += 1) {
      const pos = nextPos();
      await addCity(accountId, `固定城${index}`, pos);
      await addFixed('S', pos);
    }
    fixed = await loadCityExpansion(pool, fixedId);
    assert.equal(fixed.totalWeight, 3.6);
    assert.equal(fixed.multiplier, 0.6 * expansionDecayMultiplier(3.6));
    assert.equal((await loadCityExpansion(pool, mainId)).multiplier, 1, '主城不参与分城递减');
    assert.equal((await loadCityExpansion(pool, legacy)).multiplier, 1, '存量普通分城不参与递减');
    assert.equal((await loadAccountFixedCities(pool, accountId)).length, 6);
  });

  test('验收点 3→4 / 10→11 / 11→10 / 49→50：粮毛产量、耗粮与净产量都不随持城数变化', async () => {
    const pairs: Array<[number, number]> = [[3, 4], [10, 11], [11, 10], [49, 50]];
    for (const [before, after] of pairs) {
      const scenarioBefore = await fixedScenario('SSS', before);
      const scenarioAfter = await fixedScenario('SSS', after);
      const a = await productionSummary(scenarioBefore.targetId);
      const b = await productionSummary(scenarioAfter.targetId);

      assert.equal(a.multiplier, expansionDecayMultiplier(before), `持城 ${before} 的乘数`);
      assert.equal(b.multiplier, expansionDecayMultiplier(after), `持城 ${after} 的乘数`);
      assert.equal(a.food, b.food, `${before} → ${after}：粮毛产量不变`);
      assert.equal(a.armyUse, b.armyUse, `${before} → ${after}：耗粮不变`);
      assert.equal(a.net, b.net, `${before} → ${after}：净产粮不变`);
      assert.equal(
        projectStarvation(0, a.net, T0.getTime()).starveAtMs === null,
        projectStarvation(0, b.net, T0.getTime()).starveAtMs === null,
        `${before} → ${after}：原先收支平衡的城不会因持城数变化触发断粮`,
      );
      if (after > before && b.multiplier < 1) {
        assert.ok(b.wood < a.wood, `${before} → ${after}：非粮产出按折扣下降`);
        assert.ok(b.growth < a.growth, `${before} → ${after}：人口增长按折扣下降`);
      }
      if (after < before) {
        assert.ok(b.wood > a.wood, `${before} → ${after}：失城后非粮产出回升`);
        assert.ok(b.growth > a.growth);
      }
    }
  });

  test('验收点：仅改变城池档位（A/S/SS/SSS）不影响粮食，非粮随档位变化', async () => {
    const scenario = await fixedScenario('SSS', 11);
    const asSss = await productionSummary(scenario.targetId);
    const tiers: Array<[string, number]> = [['A', 10 * 1 + 0.4], ['S', 10 * 1 + 0.6], ['SS', 10 * 1 + 0.8]];
    const foods = [asSss.food];
    const woods = [asSss.wood];
    for (const [tier, weight] of tiers) {
      await pool.query(`UPDATE fixed_cities SET tier = $2 WHERE x = (SELECT x FROM cities WHERE id = $1)`, [scenario.targetId, tier]);
      const summary = await productionSummary(scenario.targetId);
      assert.equal(summary.multiplier, ({A:0.4,S:0.6,SS:0.8}[tier] ?? 1) * expansionDecayMultiplier(weight), `${tier} 档的乘数按等效城数走`);
      foods.push(summary.food);
      woods.push(summary.wood);
    }
    assert.equal(new Set(foods).size, 1, '四种档位下粮食产量完全一致');
    assert.ok(new Set(woods).size > 1, '档位影响非粮产出');
  });

  test('离线结算 + 野地采集：同一座城加固定城身份后，粮（含驻军采粮）与耗粮不变，非粮与人口增长下降', async () => {
    const accountId = await newAccount('settle');
    await addCity(accountId, '主城', nextPos(), true);
    let targetId = '';
    for (let index = 0; index < 11; index += 1) {
      const pos = nextPos();
      const cityId = await addCity(accountId, `固定城${index}`, pos);
      await addFixed('SSS', pos);
      targetId = cityId;
    }
    await setBuildings(targetId, TARGET_BUILDINGS);
    await pool.query(`INSERT INTO city_army (city_id, troop, count) VALUES ($1, 'militia', 120)`, [targetId]);
    // 名下野地：平原 Lv5 + 驻军（采粮）
    const wildPos = nextPos();
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, reserve_at) VALUES ($1, $2, 'plain', 'wilderness', 5, $3, $4)`,
      [wildPos.x, wildPos.y, targetId, T0],
    );
    await pool.query(`INSERT INTO tile_army (x, y, troop, count) VALUES ($1, $2, 'militia', 30)`, [wildPos.x, wildPos.y]);
    await pool.query(
      `UPDATE cities SET settled_at = $2, population = 0, population_rem = 0 WHERE id = $1`,
      [targetId, T0],
    );

    const client = await pool.connect();
    const settle = async (): Promise<{ resources: Record<string, number>; population: number }> => {
      const row = (await client.query(`SELECT * FROM cities WHERE id = $1 FOR UPDATE`, [targetId])).rows[0] as CityProductionRow;
      const levels = await loadBuildingLevels(client, targetId);
      const territory = await loadTerritory(client, targetId);
      const armyUse = await loadArmyFoodUsePerHour(client, targetId, {});
      const settled = await settleCityProduction(client, row, levels, new Date(T0.getTime() + HOUR_MS), territory, armyUse);
      return { resources: settled.resources as unknown as Record<string, number>, population: settled.population };
    };
    const restore = async (): Promise<void> => {
      await client.query(
        `UPDATE cities SET gold = 0, wood = 0, food = 0, stone = 0, iron = 0,
                gold_rem = 0, wood_rem = 0, food_rem = 0, stone_rem = 0, iron_rem = 0,
                population = 0, population_rem = 0, settled_at = $2 WHERE id = $1`,
        [targetId, T0],
      );
      await client.query(
        `UPDATE world_tiles SET reserve = NULL, reserve_at = $3, reserve_empty_at = NULL WHERE x = $1 AND y = $2`,
        [wildPos.x, wildPos.y, T0],
      );
    };

    await client.query('BEGIN');
    const decayed = await settle();
    await client.query('COMMIT');

    // 抹掉固定城身份（等效城数归 0 = 不折扣），同条件重放一小时
    await pool.query(
      `DELETE FROM fixed_cities WHERE (x, y) IN (SELECT x, y FROM cities WHERE account_id = $1)`,
      [accountId],
    );
    await client.query('BEGIN');
    await restore();
    const full = await settle();
    await client.query('COMMIT');
    client.release();

    assert.equal(decayed.resources.food, full.resources.food, '粮（含驻军采粮）完全不受折扣影响');
    for (const key of ['wood', 'stone', 'iron', 'gold']) {
      assert.ok(decayed.resources[key] < full.resources[key], `${key} 受扩张折扣影响`);
    }
    assert.ok(decayed.population < full.population, '人口增长同幅下降');
    assert.ok(decayed.population > 0, '折扣不等于停涨');
  });

  test('分段结算（占城）：新增固定城前先结算旧区间，旧一小时按旧折扣、之后按新折扣，不追溯扣减', async () => {
    const accountId = await newAccount('ripple-gain');
    await addCity(accountId, '主城', nextPos(), true);
    const levels: Partial<BuildingLevels> = { farm: 3, lumber_mill: 3, government: 1, house: 3 };
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const pos = nextPos();
      const cityId = await addCity(accountId, `固定城${index}`, pos);
      await addFixed('S', pos);
      await setBuildings(cityId, levels);
      ids.push(cityId);
    }
    await pool.query(
      `UPDATE cities SET settled_at = $2, gold = 0, wood = 0, food = 0, stone = 0, iron = 0,
              gold_rem = 0, wood_rem = 0, food_rem = 0, stone_rem = 0, iron_rem = 0
       WHERE id = ANY($1::uuid[])`,
      [ids, T0],
    );
    const watched = ids[0];
    const before = await loadCityExpansion(pool, watched);
    assert.equal(before.totalWeight, 3, '5 座 S 档正好 3 等效城（不衰减）');
    assert.equal(before.multiplier, 0.6);

    const client = await pool.connect();
    try {
      const t1 = new Date(T0.getTime() + HOUR_MS);
      const settled = await settleExpansionBeforeOwnershipChange(client, [accountId], t1);
      assert.deepEqual(settled.sort(), [...ids].sort(), '变更前把该账号全部固定分城结算到变更时刻');
      const hour1 = (await pool.query(`SELECT wood, food FROM cities WHERE id = $1`, [watched])).rows[0] as { wood: number; food: number };
      const fullRates = productionPerHour(await levelsOf(watched), undefined, 0, {}, 0, 0.6);
      assert.equal(hour1.wood, fullRates.wood, '旧一小时按旧折扣（全额）入账，没有追溯扣减');
      assert.equal(hour1.food, fullRates.food);

      // 占下第 6 座 S 档固定城（AISLG-316 的占领入口在这之前调用上面的分段结算）
      const sixthPos = nextPos();
      const sixth = await addCity(accountId, '新占固定城', sixthPos);
      await addFixed('S', sixthPos);
      await setBuildings(sixth, levels);
      await pool.query(`UPDATE cities SET settled_at = $2 WHERE id = $1`, [sixth, t1]);
      const after = await loadCityExpansion(pool, watched);
      assert.equal(after.totalWeight, 3.6);
      assert.equal(after.multiplier, 0.6 * expansionDecayMultiplier(3.6));

      const t2 = new Date(t1.getTime() + HOUR_MS);
      await settleExpansionBeforeOwnershipChange(client, [accountId], t2);
      const hour2 = (await pool.query(`SELECT wood FROM cities WHERE id = $1`, [watched])).rows[0] as { wood: number };
      const decayedRates = productionPerHour(await levelsOf(watched), undefined, 0, {}, 0, after.multiplier);
      assert.equal(hour2.wood - hour1.wood, decayedRates.wood, '新一小时按新折扣入账');
      assert.ok(hour2.wood < 2 * fullRates.wood, '两小时合计小于「全额」，但大于「整段按新折扣」');
      assert.ok(hour2.wood > 2 * decayedRates.wood);
    } finally {
      client.release();
    }
  });

  test('分段结算（失城）：放弃 / 易主前按旧折扣结算，之后的折扣回落不追溯增产', async () => {
    const accountId = await newAccount('ripple-loss');
    await addCity(accountId, '主城', nextPos(), true);
    const levels: Partial<BuildingLevels> = { farm: 3, lumber_mill: 3, government: 1, house: 3 };
    const ids: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const pos = nextPos();
      const cityId = await addCity(accountId, `固定城${index}`, pos);
      await addFixed('S', pos);
      await setBuildings(cityId, levels);
      ids.push(cityId);
    }
    await pool.query(
      `UPDATE cities SET settled_at = $2, gold = 0, wood = 0, food = 0, stone = 0, iron = 0,
              gold_rem = 0, wood_rem = 0, food_rem = 0, stone_rem = 0, iron_rem = 0
       WHERE id = ANY($1::uuid[])`,
      [ids, T0],
    );
    const watched = ids[0];
    const client = await pool.connect();
    try {
      const t1 = new Date(T0.getTime() + HOUR_MS);
      const before = await loadCityExpansion(client, watched);
      assert.equal(before.totalWeight, 3.6);
      await settleExpansionBeforeOwnershipChange(client, [accountId], t1);
      const hour1 = (await client.query(`SELECT wood FROM cities WHERE id = $1`, [watched])).rows[0] as { wood: number };
      const decayed = productionPerHour(await levelsOf(watched), undefined, 0, {}, 0, before.multiplier);
      assert.equal(hour1.wood, decayed.wood, '旧一小时按旧折扣入账');

      // 失去一座（AISLG-316 的放弃 / 换主入口在这之前调用上面的分段结算）
      await client.query(`DELETE FROM cities WHERE id = $1`, [ids[5]]);
      const after = await loadCityExpansion(client, watched);
      assert.equal(after.totalWeight, 3);
      assert.equal(after.multiplier, 0.6, '失城后回到前 3 等效城，折扣解除');
      const t2 = new Date(t1.getTime() + HOUR_MS);
      await settleExpansionBeforeOwnershipChange(client, [accountId], t2);
      const hour2 = (await client.query(`SELECT wood FROM cities WHERE id = $1`, [watched])).rows[0] as { wood: number };
      const full = productionPerHour(await levelsOf(watched), undefined, 0, {}, 0, 0.6);
      assert.equal(hour2.wood - hour1.wood, full.wood, '新一小时按新折扣（全额）入账');
      assert.ok(hour2.wood < 2 * full.wood, '旧折扣没有被追溯撤销（不追溯增产）');
    } finally {
      client.release();
    }
  });
});

describe('fixed_cities 未建表时的降级（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let tmp: TempDatabase;
  let pool: pg.Pool;

  before(async () => {
    resetFixedCitiesAvailability();
    tmp = await createTempDatabase(dbUrl as string, 'cityecon-nofixed');
    pool = new pg.Pool({ connectionString: tmp.url, max: 2 });
    await ensureSchema(pool);
  });

  after(async () => {
    await pool?.end();
    await tmp?.drop();
  });

  test('AISLG-316 未合入（无 fixed_cities）时按「本季没有固定城」处理：不打折，也不报错', async () => {
    const account = (await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`,
      [`city-econ-degrade-${Date.now()}`])).rows[0].id as string;
    await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, x, y, created_at) VALUES ($1, '主城', 0, 0, 0, 10, 10, now() - interval '1 hour')`,
      [account],
    );
    const branch = (await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, x, y) VALUES ($1, '分城', 0, 0, 0, 20, 20) RETURNING id`,
      [account],
    )).rows[0].id as string;
    const expansion = await loadCityExpansion(pool, branch);
    assert.equal(expansion.isFixedBranch, false);
    assert.equal(expansion.totalWeight, 0);
    assert.equal(expansion.multiplier, 1, '没有固定城表时不折扣');
    assert.deepEqual(await loadAccountFixedCities(pool, account), []);
  });
});