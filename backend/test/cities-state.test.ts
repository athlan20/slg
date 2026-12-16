// GET_CITIES_STATE（op 161，v149，AISLG-328）：
// - 纯逻辑：cityIds 校验 / 去重 / 上限、与 GET_STATE 共用限流额度；
// - 数据库（需 TEST_DATABASE_URL，一次性临时库）：单城、35 / 43 / 100 城、指定城顺序、
//   跨账号整批拒绝、非法参数、与 GET_STATE 字段口径一致、单批 1 份额度。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { MAX_CITIES_STATE_IDS, parseCitiesStateSelection } from '../common/src/batch-cities';
import { RATE_LIMIT_QUOTAS } from '../common/src/rate-limit-config';
import { RateLimiter } from '../api/src/rate-limit';
import { setTimeScaleCache } from '../common/src/time-scale';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import type { ConnectionRegistry, ConnInfo } from '../api/src/connections';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const UUID = 'c8a1f1de-3b2a-4c5d-8e9f-0a1b2c3d4e5f';
const OTHER_UUID = 'f1b0c0de-0000-4000-8000-000000000002';

test('cityIds 解析：省略 / null = 全部；1..100 个 UUID 去重保序；非法整批拒绝', () => {
  assert.deepEqual(parseCitiesStateSelection(undefined), { kind: 'all' });
  assert.deepEqual(parseCitiesStateSelection({}), { kind: 'all' });
  assert.deepEqual(parseCitiesStateSelection({ cityIds: null }), { kind: 'all' });
  assert.deepEqual(parseCitiesStateSelection({ cityIds: [UUID, UUID.toUpperCase(), OTHER_UUID] }), {
    kind: 'ids',
    ids: [UUID, OTHER_UUID],
  });
  for (const bad of [
    { cityIds: [] },
    { cityIds: 'x' },
    { cityIds: {} },
    { cityIds: [123] },
    { cityIds: ['not-a-uuid'] },
    { cityIds: Array.from({ length: MAX_CITIES_STATE_IDS + 1 }, () => UUID) },
  ]) {
    assert.equal(parseCitiesStateSelection(bad as Record<string, unknown>), null, JSON.stringify(bad));
  }
  assert.equal(parseCitiesStateSelection({ cityIds: Array(MAX_CITIES_STATE_IDS).fill(UUID) })?.kind, 'ids');
});

test('限流：GET_CITIES_STATE 与 GET_STATE 共用 1 份 op 10 额度与 1 次总量', () => {
  const limiter = new RateLimiter();
  const quota = RATE_LIMIT_QUOTAS.agent;
  const first = limiter.check('acc', 'agent', Op.GET_CITIES_STATE, 100);
  assert.equal(first.allowed, true);
  assert.equal(first.rateLimit.op?.limit, quota.perOp[10]);
  assert.equal(first.rateLimit.op?.remaining, quota.perOp[10] - 1);
  assert.equal(first.rateLimit.total.remaining, quota.total - 1);
  const second = limiter.check('acc', 'agent', Op.GET_STATE);
  assert.equal(second.rateLimit.op?.remaining, quota.perOp[10] - 2);
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('GET_CITIES_STATE 批量查询（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let tmp: TempDatabase;
  let pool: pg.Pool;
  let accountA: string;
  let accountB: string;
  let accountC: string;
  let accountD: string;
  let citiesA: string[];
  let cityB: string;
  let cityC: string;
  let cityD: string;
  let branchA: string;

  function makeSink() {
    const frames: ResponseFrame[] = [];
    const registry = {
      send: (_conn: ConnInfo, frame: ResponseFrame) => frames.push(frame),
      broadcast: () => 0,
    } as unknown as ConnectionRegistry;
    const ctx = { pool, registry, passwordDisabledHosts: new Set<string>() } as unknown as HandlerContext;
    return { ctx, frames };
  }

  async function makeAccount(username: string, count: number): Promise<{ accountId: string; cityIds: string[] }> {
    const accountId = ((await pool.query(
      `INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`,
      [username],
    )).rows[0] as { id: string }).id;
    const cityIds: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const id = ((await pool.query(
        `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron, x, y, created_at)
         VALUES ($1, $2, 1000, 2000, 3000, 4000, 5000, $3, $4, now() + ($5::int * interval '1 millisecond'))
         RETURNING id`,
        [accountId, count === 1 ? '主城' : `城${i + 1}`, 100 + i, 200 + i, i],
      )).rows[0] as { id: string }).id;
      cityIds.push(id);
    }
    return { accountId, cityIds };
  }

  async function call(accountId: string, data: Record<string, unknown> | undefined, op: number = Op.GET_CITIES_STATE) {
    const sink = makeSink();
    const conn = { accountId, role: 'agent' as const } as unknown as ConnInfo;
    await handleMessage(sink.ctx, conn, JSON.stringify({ op, seq: 1, ...(data === undefined ? {} : { data }) }));
    return sink.frames[sink.frames.length - 1] as ResponseFrame;
  }

  before(async () => {
    setTimeScaleCache(1);
    tmp = await createTempDatabase(dbUrl as string, 'cities');
    pool = new pg.Pool({ connectionString: tmp.url, max: 4 });
    await ensureSchema(pool);
    ({ accountId: accountA, cityIds: citiesA } = await makeAccount('cities-A', 100));
    ({ accountId: accountB, cityIds: [cityB] } = await makeAccount('cities-B', 1));
    ({ accountId: accountC, cityIds: [cityC] } = await makeAccount('cities-C', 35));
    ({ accountId: accountD, cityIds: [cityD] } = await makeAccount('cities-D', 43));
    branchA = citiesA[1];

    // 给 A 主城补建筑 / 驻军 / 队列 / 行军 / 野地 / 断粮数据，用于核对与 GET_STATE 的口径一致
    const mainA = citiesA[0];
    await pool.query(
      `INSERT INTO city_buildings (city_id, kind, level) VALUES
         ($1, 'government', 5), ($1, 'farm', 3), ($1, 'house', 2), ($1, 'barracks', 2),
         ($1, 'parade_ground', 2), ($2, 'government', 1)`,
      [mainA, branchA],
    );
    await pool.query(
      `UPDATE cities SET gold = 123456, wood = 23456, food = 34567, stone = 45678, iron = 56789,
              population = 120, population_rem = 0, mutiny_next_at = now() + interval '1 hour'
       WHERE id = $1`,
      [mainA],
    );
    await pool.query(`UPDATE cities SET food = 0, settled_at = now() - interval '1 hour' WHERE id = $1`, [cityC]);
    await pool.query(`INSERT INTO city_army (city_id, troop, count) VALUES ($1, 'militia', 1000)`, [cityC]);
    await pool.query(`INSERT INTO city_army (city_id, troop, count) VALUES ($1, 'militia', 40), ($1, 'pikeman', 10)`, [mainA]);
    await pool.query(
      `INSERT INTO builds (account_id, city_id, kind, status, level, initiator, started_at, due_at)
       VALUES ($1, $2, 'lumber_mill', 'building', 1, 'agent', now(), now() + interval '1 hour'),
              ($1, $2, 'quarry', 'queued', 1, 'player', now() + interval '1 second', NULL)`,
      [accountA, mainA],
    );
    await pool.query(
      `INSERT INTO recruits (account_id, city_id, troop, count, status, initiator, started_at, due_at)
       VALUES ($1, $2, 'archer', 12, 'recruiting', 'agent', now(), now() + interval '1 hour')`,
      [accountA, mainA],
    );
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES
         (10, 10, 'plain', 'city', 0, $1),
         (10, 11, 'grass', 'wilderness', 2, $1),
         (30, 30, 'plain', 'city', 0, $2)`,
      [mainA, cityB],
    );
    await pool.query(
      `INSERT INTO tile_army (x, y, troop, count) VALUES (10, 11, 'militia', 5)`,
    );
    await pool.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at)
       VALUES ($1, $2, 20, 20, '{"pikeman":4}', 'plunder', 'marching', 'agent', now() + interval '1 hour'),
              ($3, $4, 10, 10, '{"militia":6}', 'plunder', 'marching', 'player', now() + interval '1 hour')`,
      [accountA, mainA, accountB, cityB],
    );
  });

  after(async () => {
    await pool?.end();
    await tmp?.drop();
  });

  test('全城：100 城全部返回，主城在前，账号公共信息只出现一次，单批占 1 份状态额度', async () => {
    const frame = await call(accountA, {});
    assert.equal(frame.ok, true, JSON.stringify(frame.error));
    const data = frame.data as {
      account: Record<string, unknown>;
      cities: Array<Record<string, unknown>>;
    };
    assert.equal(data.cities.length, 100);
    assert.equal(data.cities[0]?.id, citiesA[0]);
    assert.equal(data.cities[0]?.isMain, true);
    assert.equal(data.cities[1]?.isMain, false);
    assert.deepEqual(Object.keys(data.account).sort(), [
      'luoyangBonusPercent', 'newbieUntil', 'nobility', 'shieldNextAt', 'shieldUntil', 'techs', 'timeScale',
    ]);
    // 逐城不再重复账号字段
    assert.equal('techs' in (data.cities[0] ?? {}), false);
    assert.equal('nobility' in (data.cities[0] ?? {}), false);
    assert.equal('timeScale' in (data.cities[0] ?? {}), false);
    assert.equal(frame.rateLimit?.op?.limit, RATE_LIMIT_QUOTAS.agent.perOp[10]);
    const size = Buffer.byteLength(JSON.stringify(frame));
    assert.ok(size < 400_000, `100 城响应过大：${size} 字节`);
  });

  test('单城及 35 / 43 城：指定城按请求顺序、去重，字段齐全', async () => {
    for (const n of [1, 35, 43]) {
      const frame = await call(accountA, { cityIds: citiesA.slice(0, n) });
      assert.equal(frame.ok, true, JSON.stringify(frame.error));
      const cities = (frame.data as { cities: unknown[] }).cities;
      assert.equal(cities.length, n);
    }
    const single = await call(accountA, { cityIds: [branchA, citiesA[0], branchA] });
    assert.equal(single.ok, true, JSON.stringify(single.error));
    const cities = (single.data as { cities: Array<Record<string, unknown>> }).cities;
    assert.deepEqual(cities.map((city) => city.id), [branchA, citiesA[0]]);
    assert.equal(cities[0]?.isMain, false);
    assert.equal(cities[1]?.isMain, true);
    assert.deepEqual((single.data as { cities: unknown[] }).cities.length, 2);

    const all35 = await call(accountC, undefined);
    assert.equal(all35.ok, true);
    assert.equal((all35.data as { cities: unknown[] }).cities.length, 35);
    const all43 = await call(accountD, undefined);
    assert.equal(all43.ok, true);
    assert.equal((all43.data as { cities: unknown[] }).cities.length, 43);
  });

  test('字段与 GET_STATE 同口径：建筑 / 资源 / 人口 / 队列 / 驻军 / 行军队列 / 断粮预警', async () => {
    const batch = await call(accountA, { cityIds: [citiesA[0]] });
    assert.equal(batch.ok, true, JSON.stringify(batch.error));
    const city = (batch.data as { cities: Array<Record<string, any>> }).cities[0] as Record<string, any>;
    const single = await call(accountA, {}, Op.GET_STATE);
    assert.equal(single.ok, true);
    const stateCity = (single.data as { city: Record<string, any> }).city;
    for (const key of [
      'id', 'name', 'level', 'title', 'resources', 'buildings', 'levels', 'production', 'population',
      'storage', 'army', 'armyFoodUsePerHour', 'inBattle', 'deploy', 'mutinyNextAt',
      'queue', 'building', 'recruitQueue', 'marches', 'guard', 'durability', 'famousName',
    ]) {
      assert.deepEqual(city[key], stateCity[key], `字段 ${key} 应与 GET_STATE 一致`);
    }
    assert.equal(city.queue.length, 2);
    assert.equal(city.building?.status, 'building');
    assert.equal(city.recruitQueue.length, 1);
    assert.equal(city.marches.length, 1);
    assert.equal(city.army.militia, 40);
    assert.equal(city.inBattle, true);
    assert.equal(city.deploy.count, 2);

    const starved = await call(accountC, { cityIds: [cityC] });
    assert.equal(starved.ok, true);
    const starvedCity = (starved.data as { cities: Array<Record<string, any>> }).cities[0];
    assert.ok(typeof starvedCity.starveAt === 'string', '缺粮城应给出 starveAt');
    assert.equal(starvedCity.mutinyNextAt, null);
  });

  test('非法参数：整批 INVALID_PARAMS，不返回城池数据，仍占 1 份状态额度', async () => {
    const before = await call(accountA, { cityIds: [citiesA[0]] });
    const beforeRemaining = before.rateLimit?.op?.remaining as number;
    const cases: Array<Record<string, unknown> | undefined> = [
      { cityIds: [] },
      { cityIds: 'all' },
      { cityIds: [123] },
      { cityIds: ['bad-uuid'] },
      { cityIds: Array.from({ length: MAX_CITIES_STATE_IDS + 1 }, () => UUID) },
    ];
    let remaining = beforeRemaining;
    for (const data of cases) {
      const frame = await call(accountA, data);
      assert.equal(frame.ok, false);
      assert.equal(frame.error?.code, 'INVALID_PARAMS');
      assert.equal(frame.data, undefined);
      remaining -= 1;
      assert.equal(frame.rateLimit?.op?.remaining, remaining, '非法参数也应占 1 份状态额度');
    }
  });

  test('跨账号：混入他人城池整批拒绝，不泄露他人数据', async () => {
    const own = await call(accountA, { cityIds: [citiesA[0]] });
    const remaining = own.rateLimit?.op?.remaining as number;
    const mixed = await call(accountA, { cityIds: [citiesA[0], cityB] });
    assert.equal(mixed.ok, false);
    assert.equal(mixed.error?.code, 'INVALID_PARAMS');
    assert.equal(mixed.data, undefined);
    assert.equal(mixed.rateLimit?.op?.remaining, remaining - 1);
    const foreign = await call(accountA, { cityIds: [cityB] });
    assert.equal(foreign.ok, false);
    assert.equal(foreign.error?.code, 'INVALID_PARAMS');
    assert.equal(foreign.data, undefined);
  });

  test('与 GET_STATE 共用状态额度：批量成功后单查 GET_STATE 余额继续减一', async () => {
    const batch = await call(accountA, { cityIds: [citiesA[0]] });
    assert.equal(batch.rateLimit?.op?.limit, RATE_LIMIT_QUOTAS.agent.perOp[10]);
    const afterBatch = batch.rateLimit?.op?.remaining as number;
    const single = await call(accountA, {}, Op.GET_STATE);
    assert.equal(single.rateLimit?.op?.remaining, afterBatch - 1);
    assert.equal(single.rateLimit?.total.remaining, (batch.rateLimit?.total.remaining as number) - 1);
  });
});
