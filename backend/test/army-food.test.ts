// 全军耗粮倍率与口径一致性测试（v180，AISLG-412）：
// 城内驻军 0.5 倍 + 野外部队（行军/返程、野地驻军、协防、联盟集结待命与行军）1.0 倍（仍是城内的 2 倍）。
// 纯规则测试始终运行；涉及 loadArmyFoodSnapshot / settleCityProduction / GET_TROOP_POOLS 的 DB 测试需 TEST_DATABASE_URL。

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import {
  CITY_TROOP_FOOD_MULTIPLIER,
  FIELD_TROOP_FOOD_MULTIPLIER,
  computeArmyFoodUsePerHour,
  loadArmyFoodSnapshot,
  loadArmyFoodUsePerHour,
} from '../common/src/army-food';
import { ensureSchema } from '../common/src/db';
import {
  accrueProduction,
  emptyBuildingLevels,
  loadBuildingLevels,
  productionPerHour,
  settleCityProduction,
  storageCaps,
  type CityProductionRow,
} from '../common/src/production';
import { projectStarvation } from '../common/src/starvation';
import { loadTerritory } from '../common/src/world-db';
import { emptyTechLevels } from '../common/src/tech';
import { territoryDisplayRates } from '../common/src/wilderness-reserve';
import { setTimeScaleCache } from '../common/src/time-scale';
import { TROOP_INFO } from '../common/src/troops';
import { loadAccountTroopPoolsView } from '../api/src/views-troop-pools';
import { createTempDatabase, type TempDatabase } from './season-test-db';

describe('全军耗粮倍率与纯计算（无需数据库）', () => {
  test('常量：城内 0.5 倍、野外 1 倍（维持 1:2 比例）', () => {
    setTimeScaleCache(1);
    assert.equal(CITY_TROOP_FOOD_MULTIPLIER, 0.5);
    assert.equal(FIELD_TROOP_FOOD_MULTIPLIER, 1);
    assert.equal(FIELD_TROOP_FOOD_MULTIPLIER / CITY_TROOP_FOOD_MULTIPLIER, 2);
  });

  test('computeArmyFoodUsePerHour：城内 0.5x、野外 1.0x、混编、奇数精确计算', () => {
    setTimeScaleCache(1);
    assert.equal(computeArmyFoodUsePerHour({}, {}), 0);
    // 城内 100 长枪兵：100 × 5 × 0.5 = 250
    assert.equal(computeArmyFoodUsePerHour({ pikeman: 100 }, {}), 250);
    // 野外 100 长枪兵：100 × 5 × 1.0 = 500
    assert.equal(computeArmyFoodUsePerHour({}, { pikeman: 100 }), 500);
    // 奇数兵种：1 义兵（foodUse=3）城内 1.5、野外 3
    assert.equal(computeArmyFoodUsePerHour({ militia: 1 }, {}), 1.5);
    assert.equal(computeArmyFoodUsePerHour({}, { militia: 1 }), 3);
    // 混编：城内 20 骑兵（20×12×0.5=120）+ 野外 10 铁骑（10×30×1=300）= 420
    assert.equal(computeArmyFoodUsePerHour({ cavalry: 20 }, { iron_cavalry: 10 }), 420);
  });

  test('补给科技折扣与 time_scale 缩放同口径叠加', () => {
    try {
      setTimeScaleCache(1);
      // 100 长枪城内(250) + 100 长枪野外(500) = 750；补给 Lv10（-30%）→ 525
      assert.equal(computeArmyFoodUsePerHour({ pikeman: 100 }, { pikeman: 100 }, { supply: 10 }), 525);
      // 补给 Lv5（-15%）+ time_scale = 2 → 750 × 0.85 × 2 = 1275
      setTimeScaleCache(2);
      assert.equal(computeArmyFoodUsePerHour({ pikeman: 100 }, { pikeman: 100 }, { supply: 5 }), 1275);
      assert.equal(
        computeArmyFoodUsePerHour({ militia: 1 }, { porter: 1 }, { supply: 3 }),
        (TROOP_INFO.militia.foodUse * 0.5 + TROOP_INFO.porter.foodUse * 1) * 0.91 * 2,
      );
    } finally {
      setTimeScaleCache(1);
    }
  });

  test('断粮推算与减半后的耗粮净产量一致', () => {
    setTimeScaleCache(1);
    const grossFood = 100;
    // 城内 60 长枪兵：耗粮 60 × 5 × 0.5 = 150 → 净 -50/h；存粮 100 → 2 小时后断粮
    const use = computeArmyFoodUsePerHour({ pikeman: 60 }, {});
    assert.equal(use, 150);
    const p = projectStarvation(100, grossFood - use, 10_000);
    assert.equal(p.starving, false);
    assert.equal(p.starveAtMs, 10_000 + 2 * 3_600_000);
    // 城内 20 长枪兵：耗粮 50/h < 100/h → 不断粮
    assert.equal(projectStarvation(0, grossFood - computeArmyFoodUsePerHour({ pikeman: 20 }, {}), 10_000).starveAtMs, null);
  });
});

const DB_URL = process.env.TEST_DATABASE_URL;

describe('全军耗粮数据库口径一致性（需要 TEST_DATABASE_URL）', { skip: !DB_URL }, () => {
  let tmp: TempDatabase;
  let pool: pg.Pool;
  let accountId: string;
  let allyAccountId: string;
  let mainCityId: string;
  let allyCityId: string;
  let allianceId: string;
  const T0 = new Date('2027-01-01T00:00:00.000Z');

  before(async () => {
    setTimeScaleCache(1);
    tmp = await createTempDatabase(DB_URL!, 'army-food');
    pool = new pg.Pool({ connectionString: tmp.url });
    await ensureSchema(pool);

    accountId = (await pool.query(
      `INSERT INTO accounts (username, password_hash) VALUES ('food_u1', 'x') RETURNING id`,
    )).rows[0].id as string;
    allyAccountId = (await pool.query(
      `INSERT INTO accounts (username, password_hash) VALUES ('food_u2', 'x') RETURNING id`,
    )).rows[0].id as string;

    mainCityId = (await pool.query(
      `INSERT INTO cities (account_id, name, x, y, gold, wood, food, stone, iron, food_rem, settled_at, created_at)
       VALUES ($1, '主城', 100, 100, 0, 0, 10000, 0, 0, 0, $2, $2) RETURNING id`,
      [accountId, T0],
    )).rows[0].id as string;
    allyCityId = (await pool.query(
      `INSERT INTO cities (account_id, name, x, y, gold, wood, food, stone, iron, food_rem, settled_at, created_at)
       VALUES ($1, '盟友城', 105, 100, 0, 0, 10000, 0, 0, 0, $2, $2) RETURNING id`,
      [allyAccountId, T0],
    )).rows[0].id as string;

    allianceId = (await pool.query(
      `INSERT INTO alliances (name, leader_id) VALUES ('粮草测试盟', $1) RETURNING id`,
      [accountId],
    )).rows[0].id as string;
    await pool.query(
      `INSERT INTO alliance_members (alliance_id, account_id, role) VALUES ($1, $2, 'leader'), ($1, $3, 'member')`,
      [allianceId, accountId, allyAccountId],
    );

    // 城内驻军：20 长枪兵（20×5×0.5 = 50）
    await pool.query(
      `INSERT INTO city_army (city_id, troop, count) VALUES ($1, 'pikeman', 20)`,
      [mainCityId],
    );
    // 野地驻军：10 义兵（10×3×1 = 30）
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES (101, 100, 'forest', 'wilderness', 1, $1)`,
      [mainCityId],
    );
    await pool.query(
      `INSERT INTO tile_army (x, y, troop, count) VALUES (101, 100, 'militia', 10)`,
      [],
    );
    // 行军中：10 轻骑兵（10×12×1 = 120）
    await pool.query(
      `INSERT INTO marches (account_id, from_city_id, purpose, x, y, troops, status, initiator, started_at, arrive_at)
       VALUES ($1, $2, 'plunder', 102, 100, $3, 'marching', 'player', $4, $5)`,
      [accountId, mainCityId, JSON.stringify({ cavalry: 10 }), T0, new Date(T0.getTime() + 3_600_000)],
    );
    // 协防：10 刀盾兵（10×6×1 = 60）
    await pool.query(
      `INSERT INTO city_assist (city_id, account_id, from_city_id, troops, initiator)
       VALUES ($1, $2, $3, $4, 'player')`,
      [allyCityId, accountId, mainCityId, JSON.stringify({ swordsman: 10 })],
    );
    // 联盟集结待命：10 弓箭兵（10×6×1 = 60）+ 行军中：10 民夫（10×2×1 = 20）
    const rallyGather = (await pool.query(
      `INSERT INTO alliance_rallies (alliance_id, creator_id, x, y, target_kind, target_name, task, status, expires_at)
       VALUES ($1, $2, 110, 100, 'npc_city', '目标城A', 'plunder', 'gathering', $3) RETURNING id`,
      [allianceId, accountId, new Date(T0.getTime() + 3_600_000)],
    )).rows[0].id as string;
    await pool.query(
      `INSERT INTO alliance_rally_members (rally_id, account_id, from_city_id, from_x, from_y, troops)
       VALUES ($1, $2, $3, 100, 100, $4)`,
      [rallyGather, accountId, mainCityId, JSON.stringify({ archer: 10 })],
    );
    const rallyMarch = (await pool.query(
      `INSERT INTO alliance_rallies (alliance_id, creator_id, x, y, target_kind, target_name, task, status, expires_at)
       VALUES ($1, $2, 111, 100, 'npc_city', '目标城B', 'plunder', 'marching', $3) RETURNING id`,
      [allianceId, accountId, new Date(T0.getTime() + 3_600_000)],
    )).rows[0].id as string;
    await pool.query(
      `INSERT INTO alliance_rally_members (rally_id, account_id, from_city_id, from_x, from_y, troops)
       VALUES ($1, $2, $3, 100, 100, $4)`,
      [rallyMarch, accountId, mainCityId, JSON.stringify({ porter: 10 })],
    );
  });

  after(async () => {
    setTimeScaleCache(1);
    await pool?.end();
    await tmp?.drop();
  });

  test('loadArmyFoodSnapshot / settleCityProduction / loadAccountTroopPoolsView 口径完全一致', async () => {
    // 预期毛耗粮 = 城内 50 + 野地 30 + 行军 120 + 协防 60 + 集结待命 60 + 集结行军 20 = 340
    const expectedNoTech = 340;
    const client = await pool.connect();
    try {
      const snap = await loadArmyFoodSnapshot(client, mainCityId);
      assert.equal(snap.foodUsePerHour, expectedNoTech);
      assert.equal(snap.deployMarches, 1);
      assert.equal(snap.deployAssists, 1);
      assert.equal(snap.deployRallies, 2);

      // 加上补给科技 Lv10（-30%）→ 340 × (1 - 30 / 100)（JS 浮点约 238）
      await client.query(
        `INSERT INTO account_techs (account_id, tech, level) VALUES ($1, 'supply', 10)`,
        [accountId],
      );
      const expectedWithTech = 340 * (1 - 30 / 100);
      assert.ok(Math.abs((await loadArmyFoodUsePerHour(client, mainCityId)) - expectedWithTech) < 1e-9);
      assert.ok(Math.abs(expectedWithTech - 238) < 1e-9);

      // time_scale = 2 → 238 × 2 = 476
      setTimeScaleCache(2);
      assert.ok(Math.abs((await loadArmyFoodUsePerHour(client, mainCityId)) - expectedWithTech * 2) < 1e-9);
      setTimeScaleCache(1);

      // GET_TROOP_POOLS 视图断粮推算与上面完全一致（用当前时刻对齐，容 5 秒查询耗时误差）
      const views = await loadAccountTroopPoolsView(client, accountId);
      assert.equal(views.length, 1);
      const levels = await loadBuildingLevels(client, mainCityId);
      const territory = await loadTerritory(client, mainCityId);
      const techs = { ...emptyTechLevels(), supply: 10 };
      const rates = productionPerHour(levels, territoryDisplayRates(territory), 0, techs, 0);
      const nowMs = Date.now();
      const { gains } = accrueProduction(
        rates,
        { gold: 0, food: 0, wood: 0, stone: 0, iron: 0 },
        Math.max(0, nowMs - T0.getTime()),
        storageCaps(levels, techs),
        { gold: 0, food: 10000, wood: 0, stone: 0, iron: 0 },
        expectedWithTech,
      );
      const expectedStarve = projectStarvation(10000 + gains.food, rates.food - expectedWithTech, nowMs);
      assert.ok(views[0].starveAt !== null && expectedStarve.starveAtMs !== null);
      assert.ok(
        Math.abs(Date.parse(views[0].starveAt) - expectedStarve.starveAtMs) <= 5000,
        `GET_TROOP_POOLS starveAt 应与一致口径推算相差 ≤ 5s（${views[0].starveAt} vs ${new Date(expectedStarve.starveAtMs).toISOString()}）`,
      );

      // settleCityProduction 1 小时实际扣粮与 accrueProduction 一致
      const baseRates = productionPerHour(levels, {}, 0, techs, 0);
      await client.query('BEGIN');
      const row = (await client.query(`SELECT * FROM cities WHERE id = $1 FOR UPDATE`, [mainCityId])).rows[0] as CityProductionRow;
      const settled = await settleCityProduction(
        client,
        row,
        emptyBuildingLevels(),
        new Date(T0.getTime() + 3_600_000),
        [],
        expectedWithTech,
        { techs },
      );
      await client.query('COMMIT');
      const expectedOneHour = accrueProduction(
        baseRates,
        { gold: 0, food: 0, wood: 0, stone: 0, iron: 0 },
        3_600_000,
        storageCaps(levels, techs),
        { gold: 0, food: 10000, wood: 0, stone: 0, iron: 0 },
        expectedWithTech,
      );
      assert.equal(settled.resources.food, 10000 + expectedOneHour.gains.food);
      assert.ok(expectedOneHour.gains.food === -138 || expectedOneHour.gains.food === -137);
    } finally {
      client.release();
      setTimeScaleCache(1);
    }
  });
});
