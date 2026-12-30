// AISLG-378：城池状态只读无锁去写、写后回读走 readPool、账号查询合并与口径一致性验证。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { setTimeScaleCache } from '../common/src/time-scale';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { loadCityState, lockCitySnapshot, toCityView } from '../api/src/views';
import { loadCitiesState } from '../api/src/cities-state-load';
import { processDueReserves } from '../worker/src/reserve-tick';
import type { ConnectionRegistry, ConnInfo } from '../api/src/connections';
import { reserveCapOf } from '../common/src/wilderness-reserve';
import { createTempDatabase, type TempDatabase } from './season-test-db';

interface PoolSpy {
  pool: pg.Pool;
  queries: string[];
  checkouts: number;
  reset: () => void;
}

function spyPool(pool: pg.Pool): PoolSpy {
  const queries: string[] = [];
  let checkouts = 0;
  const proxy = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return (...args: unknown[]) => {
          const text = typeof args[0] === 'string' ? args[0] : String((args[0] as { text?: string })?.text ?? '');
          queries.push(text.replace(/\s+/g, ' ').trim());
          return (target.query as (...a: unknown[]) => unknown)(...args);
        };
      }
      if (prop === 'connect') {
        return async () => {
          checkouts += 1;
          const client = await target.connect();
          const origQuery = client.query.bind(client);
          client.query = ((...args: unknown[]) => {
            const text = typeof args[0] === 'string' ? args[0] : String((args[0] as { text?: string })?.text ?? '');
            queries.push(text.replace(/\s+/g, ' ').trim());
            return (origQuery as (...a: unknown[]) => unknown)(...args);
          }) as typeof client.query;
          return client;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    pool: proxy,
    queries,
    get checkouts() { return checkouts; },
    reset() {
      queries.length = 0;
      checkouts = 0;
    },
  };
}

function assertReadOnlySql(queries: string[], label: string): void {
  for (const sql of queries) {
    assert.doesNotMatch(sql, /\b(BEGIN|COMMIT|ROLLBACK|FOR UPDATE|UPDATE|INSERT|DELETE)\b/i, `${label} 不应出现写/锁/事务 SQL: ${sql}`);
  }
}

const dbUrl = process.env.TEST_DATABASE_URL;

describe('AISLG-378 城池状态无锁只读与口径一致', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let tmp: TempDatabase;
  let writeRaw: pg.Pool;
  let readRaw: pg.Pool;
  let writeSpy: PoolSpy;
  let readSpy: PoolSpy;

  before(async () => {
    setTimeScaleCache(1);
    tmp = await createTempDatabase(dbUrl as string, 'ro378');
    writeRaw = new pg.Pool({ connectionString: tmp.url, max: 8 });
    readRaw = new pg.Pool({ connectionString: tmp.url, max: 16 });
    writeSpy = spyPool(writeRaw);
    readSpy = spyPool(readRaw);
    await ensureSchema(writeRaw);
  });

  after(async () => {
    await Promise.all([writeRaw?.end(), readRaw?.end()]);
    await tmp?.drop();
  });

  async function callOp(
    accountId: string,
    op: number,
    data?: Record<string, unknown>,
  ): Promise<ResponseFrame> {
    const frames: ResponseFrame[] = [];
    const registry = {
      send: (_conn: ConnInfo, frame: ResponseFrame) => frames.push(frame),
      broadcast: () => 0,
    } as unknown as ConnectionRegistry;
    const ctx = {
      pool: writeSpy.pool,
      readPool: readSpy.pool,
      registry,
      passwordDisabledHosts: new Set<string>(),
    } as unknown as HandlerContext;
    const conn = { accountId, role: 'agent' as const } as unknown as ConnInfo;
    await handleMessage(ctx, conn, JSON.stringify({ op, seq: 1, ...(data ? { data } : {}) }));
    return frames[frames.length - 1] as ResponseFrame;
  }

  async function createRichAccount(tag: string) {
    const accountId = ((await writeRaw.query(
      `INSERT INTO accounts (username, password_hash, gift, ingot, nobility, plunder_day, plunder_day_count,
         agent_slot_count, agent_slot_until, trade_permit_until)
       VALUES ($1, 'x', 777, 888, 3, 0, 0, 2, now() + interval '1 day', now() + interval '1 day')
       RETURNING id`,
      [`ro_${tag}`],
    )).rows[0] as { id: string }).id;
    const allianceId = ((await writeRaw.query(
      `INSERT INTO alliances (name, leader_id, luoyang_holder) VALUES ($1, $2, true) RETURNING id`,
      [`盟_${tag}`, accountId],
    )).rows[0] as { id: string }).id;
    await writeRaw.query(`INSERT INTO alliance_members (alliance_id, account_id, role) VALUES ($1, $2, 'leader')`, [allianceId, accountId]);
    await writeRaw.query(
      `INSERT INTO account_techs (account_id, tech, level) VALUES ($1, 'farming', 3), ($1, 'storage', 2), ($1, 'supply', 2)`,
      [accountId],
    );
    await writeRaw.query(
      `INSERT INTO user_items (account_id, item_id, count, paid_count) VALUES ($1, 'city_order', 4, 1), ($1, 'city_order_adv', 2, 2)`,
      [accountId],
    );
    // 主城 + 1 座名城 + 4 座固定分城（触发 W > 3 扩张折扣）
    const baseOffset = { readonly: 0, parity: 100, writeback: 200, cluster500: 300 }[tag] ?? 400;
    const mainX = 10 + baseOffset;
    const mainId = ((await writeRaw.query(
      `INSERT INTO cities (account_id, name, x, y, gold, wood, food, stone, iron, population, settled_at, created_at)
       VALUES ($1, '主城', $2, 10, 5000, 6000, 7000, 4000, 3000, 100, now() - interval '2 hours', now() - interval '10 days')
       RETURNING id`,
      [accountId, mainX],
    )).rows[0] as { id: string }).id;
    await writeRaw.query(
      `INSERT INTO city_buildings (city_id, kind, level) VALUES
       ($1, 'government', 6), ($1, 'farm', 5), ($1, 'lumber_mill', 4), ($1, 'quarry', 3), ($1, 'iron_mine', 3), ($1, 'house', 5), ($1, 'barracks', 3), ($1, 'parade_ground', 4)`,
      [mainId],
    );
    const guardId = ((await writeRaw.query(
      `INSERT INTO account_heroes (account_id, name, famous, lead, force, wit, level)
       VALUES ($1, '城守甲', false, 60, 50, 80, 5) RETURNING id`,
      [accountId],
    )).rows[0] as { id: string }).id;
    await writeRaw.query(`UPDATE cities SET guard_hero_id = $2 WHERE id = $1`, [mainId, guardId]);
    await writeRaw.query(
      `INSERT INTO city_army (city_id, troop, count) VALUES ($1, 'militia', 120), ($1, 'archer', 30)`,
      [mainId],
    );
    // 名城分城 + 丰收令
    const famousId = ((await writeRaw.query(
      `INSERT INTO cities (account_id, name, x, y, gold, wood, food, stone, iron, population, settled_at, famous_name, famous_expires_at, created_at)
       VALUES ($1, '名城', 20, 20, 2000, 2000, 2000, 2000, 2000, 80, now() - interval '2 hours', '成都', now() + interval '3 days', now() - interval '9 days')
       RETURNING id`,
      [accountId],
    )).rows[0] as { id: string }).id;
    await writeRaw.query(
      `INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', 4), ($1, 'farm', 4), ($1, 'lumber_mill', 4), ($1, 'house', 4)`,
      [famousId],
    );
    // 固定分城 4 座 SSS（W = 4 > 3，折扣系数 = 1 / 1.1）
    const fixedIds: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const fx = 50 + i;
      const fy = 50;
      await writeRaw.query(
        `INSERT INTO fixed_cities (id, name, tier, x, y) VALUES ($1, $2, 'SSS', $3, $4)
         ON CONFLICT (id) DO NOTHING`,
        [100 + i, `固城${i}`, fx, fy],
      );
      const cid = ((await writeRaw.query(
        `INSERT INTO cities (account_id, name, x, y, gold, wood, food, stone, iron, population, settled_at, created_at)
         VALUES ($1, $2, $3, $4, 1000, 1000, 1000, 1000, 1000, 50, now() - interval '2 hours', now() - interval '8 days' + ($5::int * interval '1 hour'))
         RETURNING id`,
        [accountId, `固城${i}`, fx, fy, i],
      )).rows[0] as { id: string }).id;
      await writeRaw.query(
        `INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', 5), ($1, 'farm', 5), ($1, 'lumber_mill', 5), ($1, 'house', 5)`,
        [cid],
      );
      fixedIds.push(cid);
    }
    // 给主城 2 块相邻野地（含驻军采集）+ 丰收令（覆盖前半段与当前生效）
    const w1x = mainX + 1;
    const w2x = mainX + 2;
    const cap1 = reserveCapOf(w1x, 10, 'forest', 3);
    const cap2 = reserveCapOf(w2x, 10, 'grass', 3);
    await writeRaw.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, reserve, reserve_at) VALUES
       ($2, 10, 'plain', 'city', 0, $1, NULL, NULL),
       ($3, 10, 'forest', 'wilderness', 3, $1, $5, now() - interval '2 hours'),
       ($4, 10, 'grass', 'wilderness', 3, $1, $6, now() - interval '2 hours')`,
      [mainId, mainX, w1x, w2x, cap1, cap2],
    );
    await writeRaw.query(`INSERT INTO tile_army (x, y, troop, count) VALUES ($1, 10, 'militia', 50), ($2, 10, 'militia', 30)`, [w1x, w2x]);
    await writeRaw.query(
      `INSERT INTO harvest_orders (account_id, target_type, city_id, starts_at, ends_at)
       VALUES ($1, 'city', $2, now() - interval '90 minutes', now() + interval '10 hours')`,
      [accountId, mainId],
    );
    await writeRaw.query(
      `INSERT INTO harvest_orders (account_id, target_type, city_id, x, y, starts_at, ends_at)
       VALUES ($1, 'tile', $2, $3, 10, now() - interval '60 minutes', now() + interval '10 hours')`,
      [accountId, mainId, w1x],
    );
    // 给主城伤兵池 1 行
    await writeRaw.query(
      `INSERT INTO city_troop_pools (city_id, pool, troops, expires_at) VALUES ($1, 'wounded', '{"militia":15}', now() + interval '1 day')`,
      [mainId],
    );
    return { accountId, mainId, famousId, fixedIds, w1x };
  }

  test('GET_STATE（全量与 cityOnly）与 GET_CITIES_STATE 零写池借用、零行锁、零写 SQL', async () => {
    const { accountId, mainId, famousId } = await createRichAccount('readonly');
    const beforeRows = await writeRaw.query(
      `SELECT id, gold, wood, food, stone, iron, population, settled_at FROM cities WHERE account_id = $1 ORDER BY id`,
      [accountId],
    );
    const beforeTiles = await writeRaw.query(
      `SELECT x, y, reserve, reserve_at FROM world_tiles WHERE owner_city_id = $1 ORDER BY x, y`,
      [mainId],
    );

    // 1. GET_STATE cityOnly
    writeSpy.reset();
    readSpy.reset();
    const cityOnly = await callOp(accountId, Op.GET_STATE, { cityOnly: true });
    assert.equal(cityOnly.ok, true, JSON.stringify(cityOnly.error));
    assert.equal(writeSpy.checkouts, 0, 'GET_STATE cityOnly 不应借用写池');
    assert.equal(writeSpy.queries.length, 0, 'GET_STATE cityOnly 不应向写池发 SQL');
    assertReadOnlySql(readSpy.queries, 'GET_STATE cityOnly');

    // 2. GET_STATE 全量
    writeSpy.reset();
    readSpy.reset();
    const full = await callOp(accountId, Op.GET_STATE);
    assert.equal(full.ok, true, JSON.stringify(full.error));
    assert.equal(writeSpy.checkouts, 0, 'GET_STATE 全量不应借用写池');
    assert.equal(writeSpy.queries.length, 0, 'GET_STATE 全量不应向写池发 SQL');
    assertReadOnlySql(readSpy.queries, 'GET_STATE full');
    const fullData = full.data as Record<string, any>;
    assert.equal(fullData.gift, 777);
    assert.equal(fullData.ingot, 888);
    assert.equal(fullData.agentSlotCount, 2);
    assert.ok(typeof fullData.agentSlotUntil === 'string');
    assert.ok(typeof fullData.tradePermitUntil === 'string');
    assert.equal(fullData.items.city_order, 4);
    assert.equal(fullData.paidCounts.city_order, 1);
    assert.equal(fullData.moveCity.items.random.count, 4);
    assert.equal(fullData.moveCity.items.pointing.count, 2);
    assert.equal(fullData.branch.wildernessCount, 2);
    assert.equal(fullData.cities.length, 6);
    assert.ok(fullData.harvestOrder.active.length === 2);

    // 3. GET_CITIES_STATE 全城
    writeSpy.reset();
    readSpy.reset();
    const batch = await callOp(accountId, Op.GET_CITIES_STATE, {});
    assert.equal(batch.ok, true, JSON.stringify(batch.error));
    assert.equal(writeSpy.checkouts, 0, 'GET_CITIES_STATE 不应借用写池');
    assert.equal(writeSpy.queries.length, 0, 'GET_CITIES_STATE 不应向写池发 SQL');
    assertReadOnlySql(readSpy.queries, 'GET_CITIES_STATE');
    assert.equal((batch.data as { cities: unknown[] }).cities.length, 6);

    // 确认数据库完全未被读路径改写
    const afterRows = await writeRaw.query(
      `SELECT id, gold, wood, food, stone, iron, population, settled_at FROM cities WHERE account_id = $1 ORDER BY id`,
      [accountId],
    );
    const afterTiles = await writeRaw.query(
      `SELECT x, y, reserve, reserve_at FROM world_tiles WHERE owner_city_id = $1 ORDER BY x, y`,
      [mainId],
    );
    assert.deepEqual(afterRows.rows, beforeRows.rows, '只读查询不得修改 cities 行或 settled_at');
    assert.deepEqual(afterTiles.rows, beforeTiles.rows, '只读查询不得修改 world_tiles 储量');
    assert.ok(famousId);
  });

  test('口径一致性：只读推演与写路径 lockCitySnapshot 结算一致（含丰收令、固定城折扣、名城/洛阳/城守）', async () => {
    const { accountId, mainId, famousId, fixedIds } = await createRichAccount('parity');
    for (const cityId of [mainId, famousId, fixedIds[0]]) {
      const roCity = await loadCityState(readRaw, accountId, cityId);
      const batch = await loadCitiesState(readRaw, accountId, { kind: 'ids', ids: [cityId] });
      assert.ok(roCity);
      assert.equal(batch.kind, 'ok');
      const batchCity = batch.data.cities[0];

      const client = await writeRaw.connect();
      try {
        await client.query('BEGIN');
        const snap = await lockCitySnapshot(client, accountId, cityId);
        await client.query('COMMIT');
        assert.ok(snap);
        const wrCity = toCityView(snap, snap.dbNow);
        for (const key of ['gold', 'wood', 'food', 'stone', 'iron'] as const) {
          assert.ok(Math.abs(roCity.resources[key] - wrCity.resources[key]) <= 5, `city=${cityId} ${key}: ro=${roCity.resources[key]} wr=${wrCity.resources[key]}`);
          assert.ok(Math.abs(batchCity.resources[key] - wrCity.resources[key]) <= 5, `batch city=${cityId} ${key}: b=${batchCity.resources[key]} wr=${wrCity.resources[key]}`);
        }
        assert.ok(Math.abs(roCity.population.current - wrCity.population.current) <= 2);
        assert.equal(roCity.production.food, wrCity.production.food);
        assert.equal(roCity.production.wood, wrCity.production.wood);
        assert.equal(roCity.production.gold, wrCity.production.gold);
        assert.equal(roCity.armyFoodUsePerHour, wrCity.armyFoodUsePerHour);
        assert.equal(roCity.luoyangBonusPercent, wrCity.luoyangBonusPercent);
        assert.equal(roCity.productionBonusPercent, wrCity.productionBonusPercent);
        assert.equal(roCity.guard?.bonusPercent ?? null, wrCity.guard?.bonusPercent ?? null);
        assert.equal(roCity.starveAt === null, wrCity.starveAt === null);
      } finally {
        client.release();
      }
    }
  });

  test('写操作提交后回读走 readPool 且读到最新提交；Worker reserve-tick 仍正常触发采空', async () => {
    const { accountId, mainId, w1x } = await createRichAccount('writeback');
    writeSpy.reset();
    readSpy.reset();
    const res = await callOp(accountId, Op.EXCHANGE, { resource: 'food', amount: 400 });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    const returnedCity = (res.data as { city: { resources: { gold: number; food: number } } }).city;
    // 回读一定走 readPool（读查询出现在 readSpy 中）
    assert.ok(readSpy.queries.length > 0, 'EXCHANGE 提交后回读应走 readPool');
    const dbRow = (await writeRaw.query(`SELECT gold, food FROM cities WHERE id = $1`, [mainId])).rows[0] as { gold: number; food: number };
    assert.equal(returnedCity.resources.gold, dbRow.gold);
    assert.equal(returnedCity.resources.food, dbRow.food);

    // 模拟写路径落库的 reserve_empty_at 到点，并确保驻军采集速率大于恢复速率以触发采空事件
    await writeRaw.query(`UPDATE cities SET settled_at = now() - interval '1 hour' WHERE id = $1`, [mainId]);
    await writeRaw.query(`UPDATE tile_army SET count = 5000 WHERE x = $1 AND y = 10`, [w1x]);
    await writeRaw.query(
      `UPDATE world_tiles SET reserve = 1, reserve_at = now() - interval '1 hour', reserve_empty_at = now() - interval '1 minute'
       WHERE x = $1 AND y = 10`,
      [w1x],
    );
    const settled = await processDueReserves(writeRaw);
    assert.ok(settled >= 1);
    const depleted = await writeRaw.query(
      `SELECT count(*)::int AS n FROM events WHERE account_id = $1 AND type = 'wilderness_depleted'`,
      [accountId],
    );
    assert.ok(Number(depleted.rows[0].n) >= 1, 'reserve-tick 应发出 wilderness_depleted 事件');
  });

  test('toCityView 在 500 块野地下只计算一次连通块（非 O(N^2) 退化）', async () => {
    const { accountId, mainId } = await createRichAccount('cluster500');
    const client = await writeRaw.connect();
    let snap;
    try {
      await client.query('BEGIN');
      snap = await lockCitySnapshot(client, accountId, mainId);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    assert.ok(snap);
    snap.territory = Array.from({ length: 500 }, (_, i) => ({
      x: 200 + (i % 25),
      y: 200 + Math.floor(i / 25),
      terrain: 'forest' as const,
      level: 1,
      garrison: 0,
      reserve: 5000,
      reserve_at: snap.dbNow ?? new Date(),
      famous_name: null,
    }));
    const t0 = performance.now();
    const view = toCityView(snap, snap.dbNow);
    const elapsedMs = performance.now() - t0;
    assert.equal(view.territory.length, 500);
    assert.equal(view.territory[0].clusterSize, 500);
    assert.ok(elapsedMs < 100, `toCityView 500 野地耗时过长: ${elapsedMs.toFixed(1)}ms`);
  });
});
