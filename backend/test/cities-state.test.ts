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
import { RATE_LIMIT_QUOTAS, RATE_LIMIT_WINDOW_MS } from '../common/src/rate-limit-config';
import { RateLimiter, rateLimiter } from '../api/src/rate-limit';
import { clearAgentQuotaCache, rememberAgentSlot } from '../api/src/agent-quota';
import { clearCityCountCache, getAccountCityCount, getAccountOwnedCityIds } from '../api/src/city-count-cache';
import { setMaintenanceCacheForTest } from '../api/src/maintenance-gate';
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

test('限流：GET_CITIES_STATE 与 GET_STATE 严格 1:1 扣减 op 10 与 total，不足零扣费', () => {
  for (const role of ['agent', 'player'] as const) {
    let now = 0;
    const limiter = new RateLimiter(() => now);
    const quota = RATE_LIMIT_QUOTAS[role];
    const first = limiter.check('acc', role, Op.GET_CITIES_STATE, 35);
    assert.equal(first.allowed, true);
    assert.equal(first.opUnits, 35);
    assert.equal(first.totalUnits, 35);
    assert.equal(first.rateLimit.op?.limit, quota.perOp[10]);
    assert.equal(first.rateLimit.op?.remaining, quota.perOp[10] - 35);
    assert.equal(first.rateLimit.total.remaining, quota.total - 35);
    const second = limiter.check('acc', role, Op.GET_STATE);
    assert.equal(second.rateLimit.op?.remaining, quota.perOp[10] - 36);
    assert.equal(second.rateLimit.total.remaining, quota.total - 36);

    // 占到只剩 10 份，再查 20 城 → RATE_LIMITED 零扣费并精确计算 retryAfterMs
    const toConsume = quota.perOp[10] - 36 - 10;
    for (let i = 0; i < toConsume; i += 1) {
      now += 100;
      limiter.check('acc', role, Op.GET_STATE);
    }
    const denied = limiter.check('acc', role, Op.GET_CITIES_STATE, 20);
    assert.equal(denied.allowed, false);
    assert.equal(denied.opUnits, 0);
    assert.equal(denied.totalUnits, 0);
    assert.equal(denied.rateLimit.limitedBy, 'op');
    assert.equal(denied.rateLimit.op?.remaining, 10);
    assert.equal(denied.rateLimit.total.remaining, quota.total - (quota.perOp[10] - 10));
    // 缺 10 份，前 10 笔都在 t=0，等 60000 - now
    assert.equal(denied.retryAfterMs, Math.ceil((RATE_LIMIT_WINDOW_MS - now) / 100) * 100);
  }
});

function fakeCityIds(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}0000-0000-4000-8000-${String(i).padStart(12, '0')}`);
}

test('cityCountCache：2s 短 TTL + singleflight + forceRefresh 与大小写归一化', async () => {
  clearCityCountCache();
  let calls = 0;
  let release!: (val: { rows: Array<{ id: string }> }) => void;
  const pending = new Promise<{ rows: Array<{ id: string }> }>((res) => { release = res; });
  const ids = [UUID.toUpperCase(), OTHER_UUID];
  const newCity = 'aaaaaaaa-0000-4000-8000-000000000099';
  const fakePool = {
    query: () => {
      calls += 1;
      return calls === 1 ? pending : Promise.resolve({ rows: [...ids, newCity].map((id) => ({ id })) });
    },
  } as unknown as pg.Pool;

  const p1 = getAccountOwnedCityIds(fakePool, 'cache-acc', { now: 1_000 });
  const p2 = getAccountCityCount(fakePool, 'cache-acc', 1_000);
  assert.equal(calls, 1, '同账号并发查城池集合应合并为 1 次 SQL');
  release({ rows: ids.map((id) => ({ id })) });
  const [set1, count1] = await Promise.all([p1, p2]);
  assert.equal(set1.has(UUID), true, '入 Set 应统一转小写');
  assert.equal(set1.has(OTHER_UUID), true);
  assert.equal(count1, 2);

  // 2s 内命中缓存不重复查库
  assert.equal(await getAccountCityCount(fakePool, 'cache-acc', Date.now()), 2);
  assert.equal(calls, 1);

  // forceRefresh 绕过缓存取到新增城池
  const refreshed = await getAccountOwnedCityIds(fakePool, 'cache-acc', { forceRefresh: true });
  assert.equal(calls, 2);
  assert.equal(refreshed.has(newCity), true);
  assert.equal(refreshed.size, 3);
  clearCityCountCache();
});

test('cityCountCache：旧在途查询不会覆盖后发起的 forceRefresh 缓存', async () => {
  clearCityCountCache();
  const newCity = 'bbbbbbbb-0000-4000-8000-000000000001';
  let releaseOld!: (val: { rows: Array<{ id: string }> }) => void;
  const oldPending = new Promise<{ rows: Array<{ id: string }> }>((res) => { releaseOld = res; });
  let calls = 0;
  const fakePool = {
    query: () => {
      calls += 1;
      return calls === 1 ? oldPending : Promise.resolve({ rows: [{ id: UUID }, { id: newCity }] });
    },
  } as unknown as pg.Pool;

  const oldP = getAccountOwnedCityIds(fakePool, 'race-acc');
  const freshP = getAccountOwnedCityIds(fakePool, 'race-acc', { forceRefresh: true });
  const fresh = await freshP;
  assert.equal(fresh.size, 2);
  releaseOld({ rows: [{ id: UUID }] });
  await oldP;
  const cached = await getAccountOwnedCityIds(fakePool, 'race-acc');
  assert.equal(cached.size, 2, '旧查询晚返回不应覆盖新刷新结果');
  assert.equal(cached.has(newCity), true);
  clearCityCountCache();
});

test('handleMessage 集成：GET_CITIES_STATE 显式 cityIds 去重 1:1、全城查缓存 / 0 城兜底 / 超上限防死锁', async () => {
  clearCityCountCache();
  clearAgentQuotaCache();
  setMaintenanceCacheForTest(true);
  const frames: ResponseFrame[] = [];
  const cityLists = new Map<string, string[]>([
    ['cs-explicit', [UUID, OTHER_UUID]],
    ['cs-normal', fakeCityIds('1111', 12)],
    ['cs-zero', []],
    ['cs-over', fakeCityIds('2222', 201)],
    ['cs-bonus', fakeCityIds('3333', 201)],
    ['cs-player-over', fakeCityIds('4444', 121)],
  ]);
  let queries = 0;
  const readPool = {
    async query(_sql: string, params?: unknown[]) {
      queries += 1;
      const accountId = String(params?.[0] ?? '');
      return { rows: (cityLists.get(accountId) ?? []).map((id) => ({ id })) };
    },
  } as unknown as pg.Pool;
  const ctx = {
    pool: {},
    readPool,
    registry: { send(_: ConnInfo, frame: ResponseFrame) { frames.push(frame); } },
  } as unknown as HandlerContext;
  const send = async (accountId: string, role: 'agent' | 'player', data?: Record<string, unknown>) => {
    rememberAgentSlot(accountId, accountId === 'cs-bonus' ? 1 : 0, accountId === 'cs-bonus' ? new Date(Date.now() + 60_000) : null);
    await handleMessage(ctx, { accountId, role } as ConnInfo, JSON.stringify({ op: Op.GET_CITIES_STATE, seq: 1, data }));
    return frames.at(-1)!;
  };

  try {
    // 1. 显式 cityIds（含重复，均属于本账号）→ 首次查库加载集合并缓存，去重后扣 2 份；再查命中缓存不打库
    const explicit = await send('cs-explicit', 'agent', { cityIds: [UUID, OTHER_UUID, UUID.toUpperCase()] });
    assert.equal(explicit.error?.code, 'MAINTENANCE');
    assert.equal(explicit.rateLimit?.op?.remaining, RATE_LIMIT_QUOTAS.agent.perOp[10] - 2);
    assert.equal(explicit.rateLimit?.total.remaining, RATE_LIMIT_QUOTAS.agent.total - 2);
    assert.equal(queries, 1);
    const explicitCached = await send('cs-explicit', 'agent', { cityIds: [UUID, OTHER_UUID] });
    assert.equal(explicitCached.rateLimit?.op?.remaining, RATE_LIMIT_QUOTAS.agent.perOp[10] - 4);
    assert.equal(explicitCached.rateLimit?.total.remaining, RATE_LIMIT_QUOTAS.agent.total - 4);
    assert.equal(queries, 1, '命中自有城池集合缓存，零额外查库');

    // 2. 非法参数 → op 与 total 各扣 1 份，返回 INVALID_PARAMS
    setMaintenanceCacheForTest(false);
    const bad = await send('cs-explicit', 'agent', { cityIds: [] });
    assert.equal(bad.error?.code, 'INVALID_PARAMS');
    assert.equal(bad.rateLimit?.op?.remaining, RATE_LIMIT_QUOTAS.agent.perOp[10] - 5);
    assert.equal(bad.rateLimit?.total.remaining, RATE_LIMIT_QUOTAS.agent.total - 5);

    // 3. 查全城（12 城）→ 按 12 城扣减，且短缓存命中不重复查库
    setMaintenanceCacheForTest(true);
    const all12First = await send('cs-normal', 'agent', {});
    assert.equal(all12First.rateLimit?.op?.remaining, RATE_LIMIT_QUOTAS.agent.perOp[10] - 12);
    assert.equal(all12First.rateLimit?.total.remaining, RATE_LIMIT_QUOTAS.agent.total - 12);
    assert.equal(queries, 2);
    const all12Second = await send('cs-normal', 'agent', { cityIds: null });
    assert.equal(all12Second.rateLimit?.op?.remaining, RATE_LIMIT_QUOTAS.agent.perOp[10] - 24);
    assert.equal(all12Second.rateLimit?.total.remaining, RATE_LIMIT_QUOTAS.agent.total - 24);
    assert.equal(queries, 2, '2s 内复用缓存，不重复查库');

    // 4. 0 城兜底为 1
    const zero = await send('cs-zero', 'agent', {});
    assert.equal(zero.rateLimit?.op?.remaining, RATE_LIMIT_QUOTAS.agent.perOp[10] - 1);
    assert.equal(zero.rateLimit?.total.remaining, RATE_LIMIT_QUOTAS.agent.total - 1);

    // 5. 防死锁：Agent 无幕僚令（GET_STATE 上限 200）且 201 城 → 扣 1 份返回 INVALID_PARAMS（不返回 RATE_LIMITED）
    setMaintenanceCacheForTest(false);
    const over = await send('cs-over', 'agent', {});
    assert.equal(over.ok, false);
    assert.equal(over.error?.code, 'INVALID_PARAMS');
    assert.match(over.error?.message ?? '', /201/);
    assert.match(over.error?.message ?? '', /cityIds/);
    assert.deepEqual(over.data, { cityCount: 201, limit: 200 });
    assert.equal(over.rateLimit?.op?.remaining, RATE_LIMIT_QUOTAS.agent.perOp[10] - 1);
    assert.equal(over.rateLimit?.total.remaining, RATE_LIMIT_QUOTAS.agent.total - 1);

    // 6. 防死锁同样适用于 player（GET_STATE 上限 120）且 121 城
    const playerOver = await send('cs-player-over', 'player', {});
    assert.equal(playerOver.error?.code, 'INVALID_PARAMS');
    assert.deepEqual(playerOver.data, { cityCount: 121, limit: 120 });
    assert.equal(playerOver.rateLimit?.op?.remaining, RATE_LIMIT_QUOTAS.player.perOp[10] - 1);
    assert.equal(playerOver.rateLimit?.total.remaining, RATE_LIMIT_QUOTAS.player.total - 1);

    // 7. 有 1 张幕僚令（GET_STATE 上限 400）且 201 城 → 正常按 201 扣费
    setMaintenanceCacheForTest(true);
    const bonus = await send('cs-bonus', 'agent', {});
    assert.equal(bonus.error?.code, 'MAINTENANCE');
    assert.equal(bonus.rateLimit?.op?.limit, 400);
    assert.equal(bonus.rateLimit?.op?.remaining, 400 - 201);
    assert.equal(bonus.rateLimit?.total.remaining, 3000 - 201);

    // 8. 余额不足触发 RATE_LIMITED 零扣费（cs-bonus 只剩 199，再查 201 被拒）
    const denied = await send('cs-bonus', 'agent', {});
    assert.equal(denied.error?.code, 'RATE_LIMITED');
    assert.equal(denied.rateLimit?.limitedBy, 'op');
    assert.equal(denied.rateLimit?.op?.remaining, 199);
    assert.equal(denied.rateLimit?.total.remaining, 3000 - 201);
    assert.ok(Number(denied.data?.retryAfterMs) > 0);
  } finally {
    clearCityCountCache();
    clearAgentQuotaCache();
    setMaintenanceCacheForTest(false);
  }
});

test('回归：GET_CITIES_STATE 混入非法归属仅扣 1 份，新增城池强制刷新不误判，零余额不打库（agent & player）', async () => {
  const foreignUuid = '99999999-0000-4000-8000-000000000001';
  const missingUuid = '99999999-0000-4000-8000-000000000002';
  const newlyAddedUuid = '99999999-0000-4000-8000-000000000003';

  for (const role of ['agent', 'player'] as const) {
    clearCityCountCache();
    clearAgentQuotaCache();
    const accountId = `cs-owner-reg-${role}`;
    const quota = RATE_LIMIT_QUOTAS[role];
    const frames: ResponseFrame[] = [];
    const owned = [UUID];
    let queries = 0;
    const readPool = {
      async query() {
        queries += 1;
        return { rows: owned.map((id) => ({ id })) };
      },
    } as unknown as pg.Pool;
    const ctx = {
      pool: {},
      readPool,
      registry: { send(_: ConnInfo, frame: ResponseFrame) { frames.push(frame); } },
    } as unknown as HandlerContext;
    rememberAgentSlot(accountId, 0, null);
    const send = async (data: Record<string, unknown>) => {
      await handleMessage(ctx, { accountId, role } as ConnInfo, JSON.stringify({ op: Op.GET_CITIES_STATE, seq: 1, data }));
      return frames.at(-1)!;
    };

    try {
      // 1. 混入他人城池 UUID：INVALID_PARAMS，op 与 total 各精确只扣 1 份
      setMaintenanceCacheForTest(false);
      const mixedForeign = await send({ cityIds: [UUID, foreignUuid] });
      assert.equal(mixedForeign.ok, false);
      assert.equal(mixedForeign.error?.code, 'INVALID_PARAMS');
      assert.equal(mixedForeign.rateLimit?.op?.remaining, quota.perOp[10] - 1, `${role} 混入他人城池 op 只扣 1 份`);
      assert.equal(mixedForeign.rateLimit?.total.remaining, quota.total - 1, `${role} 混入他人城池 total 只扣 1 份`);
      assert.equal(queries, 2, '首次加载未命中 + 强制刷新一次');

      // 2. 混入不存在 UUID（此时缓存已有 [UUID]）：再次强刷确认非法，仍只扣 1 份
      const mixedMissing = await send({ cityIds: [UUID, missingUuid] });
      assert.equal(mixedMissing.error?.code, 'INVALID_PARAMS');
      assert.equal(mixedMissing.rateLimit?.op?.remaining, quota.perOp[10] - 2);
      assert.equal(mixedMissing.rateLimit?.total.remaining, quota.total - 2);
      assert.equal(queries, 3, '缓存命中但缺 ID，强制刷新 1 次');

      // 3. 刚新增城池（尚未进入旧缓存）：强制刷新后识别为本账号城池，按 2 份 1:1 扣费
      owned.push(newlyAddedUuid);
      setMaintenanceCacheForTest(true);
      const withNew = await send({ cityIds: [UUID, newlyAddedUuid] });
      assert.equal(withNew.error?.code, 'MAINTENANCE', '强制刷新应识别刚新增城池，不误判 INVALID_PARAMS');
      assert.equal(withNew.rateLimit?.op?.remaining, quota.perOp[10] - 4);
      assert.equal(withNew.rateLimit?.total.remaining, quota.total - 4);
      assert.equal(queries, 4);

      // 4. 余额耗尽至 0：再传混入非法城池 ID → RATE_LIMITED 零扣费且不打库
      const left = withNew.rateLimit?.op?.remaining ?? 0;
      for (let i = 0; i < left; i += 1) {
        rateLimiter.check(accountId, role, Op.GET_STATE);
      }
      const queriesBeforeDenied = queries;
      const denied = await send({ cityIds: [UUID, foreignUuid] });
      assert.equal(denied.error?.code, 'RATE_LIMITED');
      assert.equal(denied.rateLimit?.limitedBy, 'op');
      assert.equal(denied.rateLimit?.op?.remaining, 0);
      assert.equal(denied.rateLimit?.total.remaining, quota.total - quota.perOp[10]);
      assert.equal(queries, queriesBeforeDenied, `${role} 零余额时不应打库`);
    } finally {
      clearCityCountCache();
      clearAgentQuotaCache();
      setMaintenanceCacheForTest(false);
    }
  }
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

  test('全城：100 城全部返回，主城在前，账号公共信息只出现一次，按 100 城 1:1 扣减状态与总量额度', async () => {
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
    assert.equal(frame.rateLimit?.op?.remaining, RATE_LIMIT_QUOTAS.agent.perOp[10] - 100);
    assert.equal(frame.rateLimit?.total.remaining, RATE_LIMIT_QUOTAS.agent.total - 100);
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
