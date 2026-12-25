// GET_STATE 仅单城模式（v150，AISLG-329）：
// - 纯参数解析（可不依赖数据库）；
// - 真实 PostgreSQL（设 TEST_DATABASE_URL，用一次性临时库，别指向开发库）：默认完整响应兼容、
//   cityOnly 只返回 city 且与完整模式的 city 一致、cityId 语义与权限校验、SQL 次数与响应字节降幅。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { FIXED_CITIES } from '../common/src/fixed-cities';
import { setTimeScaleCache } from '../common/src/time-scale';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { parseGetStateMode } from '../api/src/get-state-request';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { rememberAgentSlot } from '../api/src/agent-quota';
import { setMaintenanceCacheForTest } from '../api/src/maintenance-gate';
import { createTempDatabase, type TempDatabase } from './season-test-db';

test('parseGetStateMode：缺省 / false = 完整模式，只有 true 进入单城模式，非布尔值拒绝', () => {
  assert.deepEqual(parseGetStateMode(undefined), { ok: true, cityOnly: false });
  assert.deepEqual(parseGetStateMode({}), { ok: true, cityOnly: false });
  assert.deepEqual(parseGetStateMode({ cityOnly: false }), { ok: true, cityOnly: false });
  assert.deepEqual(parseGetStateMode({ cityOnly: true }), { ok: true, cityOnly: true });
  for (const bad of ['true', 1, 0, null, {}, []]) {
    assert.deepEqual(parseGetStateMode({ cityOnly: bad }), { ok: false }, `应拒绝 ${JSON.stringify(bad)}`);
  }
});

const dbUrl = process.env.TEST_DATABASE_URL;

interface Frame {
  ok?: boolean;
  data?: Record<string, unknown>;
  error?: { code: string };
}

function instrumentPool(base: pg.Pool): { pool: pg.Pool; queries: string[]; reset: () => void } {
  const queries: string[] = [];
  const record = (args: unknown[]): string => {
    const sql = typeof args[0] === 'string' ? args[0] : String((args[0] as { text?: string } | undefined)?.text ?? '');
    queries.push(sql);
    return sql;
  };
  const wrapClient = (client: pg.PoolClient): pg.PoolClient =>
    new Proxy(client, {
      get(target, prop) {
        if (prop === 'query') {
          return (...args: unknown[]) => {
            record(args);
            return (target.query as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  const pool = new Proxy(base, {
    get(target, prop) {
      if (prop === 'query') {
        return (...args: unknown[]) => {
          record(args);
          return (target.query as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      if (prop === 'connect') {
        return async () => wrapClient(await target.connect());
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { pool, queries, reset: () => { queries.length = 0; } };
}

describe('GET_STATE cityOnly（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let tmp: TempDatabase;
  let pool: pg.Pool;
  let accountId: string;
  let otherAccountId: string;
  let mainCityId: string;
  let branchCityId: string;
  let otherCityId: string;

  before(async () => {
    setTimeScaleCache(1);
    tmp = await createTempDatabase(dbUrl as string, 'state_city_only');
    pool = new pg.Pool({ connectionString: tmp.url, max: 6 });
    await ensureSchema(pool);
    for (const def of FIXED_CITIES) {
      await pool.query(`INSERT INTO fixed_cities (id, name, tier, x, y) VALUES ($1, $2, $3, $4, $5)`, [
        def.id, def.name, def.tier, def.x, def.y,
      ]);
    }
    const newAccount = async (name: string): Promise<string> =>
      (await pool.query(
        `INSERT INTO accounts (username, password_hash, gift, ingot, agent_slot_count, agent_slot_until)
         VALUES ($1, 'x', 500, 200, 1, now() + interval '7 days') RETURNING id`,
        [name],
      )).rows[0].id as string;
    accountId = await newAccount(`state-only-a-${Date.now()}`);
    otherAccountId = await newAccount(`state-only-b-${Date.now()}`);
    const newCity = async (owner: string, name: string, createdAt: string): Promise<string> =>
      (await pool.query(
        `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron, population, created_at)
         VALUES ($1, $2, 2000000, 2000000, 2000000, 2000000, 2000000, 50, $3) RETURNING id`,
        [owner, name, createdAt],
      )).rows[0].id as string;
    mainCityId = await newCity(accountId, '主城', '2026-01-01T00:00:00Z');
    branchCityId = await newCity(accountId, '分城', '2026-01-02T00:00:00Z');
    otherCityId = await newCity(otherAccountId, '他城', '2026-01-01T00:00:00Z');
    for (const cityId of [mainCityId, branchCityId, otherCityId]) {
      await pool.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', $2)`, [cityId, 1]);
    }
    await pool.query(
      `INSERT INTO user_items (account_id, item_id, count, paid_count)
       VALUES ($1, 'city_order', 2, 1), ($1, 'city_order_adv', 1, 0)`,
      [accountId],
    );
    setMaintenanceCacheForTest(false);
    rememberAgentSlot(accountId, 1, new Date(Date.now() + 7 * 86_400_000));
    rememberAgentSlot(otherAccountId, 1, new Date(Date.now() + 7 * 86_400_000));
  });

  after(async () => {
    setTimeScaleCache(1);
    await pool?.end();
    await tmp?.drop();
  });

  function makeConn(id: string | null, role: 'player' | 'agent' | null): ConnInfo {
    return {
      socket: { readyState: 1, OPEN: 1, send: () => undefined, close: () => undefined },
      ip: null,
      host: null,
      accountId: id,
      username: null,
      role,
      sessionId: null,
      connectedAt: new Date(),
    } as unknown as ConnInfo;
  }

  async function call(
    id: string | null,
    data: Record<string, unknown> | undefined,
    options: { role?: 'player' | 'agent'; ctxPool?: pg.Pool } = {},
  ): Promise<Frame> {
    const frames: Frame[] = [];
    const registry = new ConnectionRegistry();
    const conn = makeConn(id, options.role ?? 'player');
    if (id) {
      registry.add(conn);
    }
    const ctx = {
      pool: options.ctxPool ?? pool,
      registry: {
        send: (_conn: ConnInfo, frame: Frame) => frames.push(frame),
        broadcast: () => 0,
      },
      passwordDisabledHosts: new Set<string>(),
    } as unknown as HandlerContext;
    await handleMessage(ctx, conn, JSON.stringify({ op: Op.GET_STATE, seq: 1, data }));
    assert.ok(frames[0], 'GET_STATE 应有响应');
    return frames[0];
  }

  test('默认完整响应不变；cityId 默认查分城也保留全部账号级字段；cityOnly:false 等价于缺省', async () => {
    const full = await call(accountId, undefined);
    assert.equal(full.ok, true, JSON.stringify(full));
    const data = full.data as Record<string, unknown>;
    for (const key of [
      'city', 'cities', 'branch', 'fixedCities', 'capitalSwap', 'plunderDaily', 'gift', 'giftSeasonGrant',
      'items', 'paidCounts', 'ingot', 'agentSlotUntil', 'agentSlotCount', 'agentConnLimit', 'tradePermitUntil', 'moveCity',
    ]) {
      assert.ok(key in data, `完整响应应含 ${key}`);
    }
    assert.equal((data.city as { id: string }).id, mainCityId);
    assert.equal((data.fixedCities as unknown[]).length, 50);
    assert.equal((data.plunderDaily as { count: number }).count, 0);

    const branchFull = await call(accountId, { cityId: branchCityId });
    assert.equal(branchFull.ok, true, JSON.stringify(branchFull));
    const branchData = branchFull.data as Record<string, unknown>;
    assert.equal((branchData.city as { id: string }).id, branchCityId);
    assert.ok('fixedCities' in branchData && 'items' in branchData && 'moveCity' in branchData, '默认分城查询仍是完整响应');

    const explicitFalse = await call(accountId, { cityId: branchCityId, cityOnly: false });
    assert.equal(explicitFalse.ok, true);
    assert.deepEqual(explicitFalse.data, branchFull.data, 'cityOnly:false 与缺省完整响应一致');
  });

  test('cityOnly:true 只返回 city，单城主城 / 分城与完整模式完全一致', async () => {
    const fullMain = await call(accountId, undefined);
    const onlyMain = await call(accountId, { cityOnly: true });
    assert.equal(onlyMain.ok, true, JSON.stringify(onlyMain));
    assert.deepEqual(Object.keys(onlyMain.data ?? {}), ['city'], '单城模式只含 city');
    assert.deepEqual(onlyMain.data?.city, fullMain.data?.city, '主城 city 与完整模式一致');

    const fullBranch = await call(accountId, { cityId: branchCityId });
    const onlyBranch = await call(accountId, { cityId: branchCityId, cityOnly: true });
    assert.equal(onlyBranch.ok, true, JSON.stringify(onlyBranch));
    assert.deepEqual(Object.keys(onlyBranch.data ?? {}), ['city']);
    assert.equal((onlyBranch.data?.city as { id: string }).id, branchCityId, 'cityId 仍定位到分城');
    assert.deepEqual(onlyBranch.data?.city, fullBranch.data?.city, '分城 city 与完整模式一致');

    const explicitMain = await call(accountId, { cityId: mainCityId, cityOnly: true });
    assert.deepEqual(explicitMain.data?.city, fullMain.data?.city, '显式 cityId=主城等同缺省');
  });

  test('权限与参数校验：非本账号 / 非法 cityId、非布尔 cityOnly 均拒绝；玩家与 Agent 同口径', async () => {
    for (const bad of ['true', 1, null, {}]) {
      const frame = await call(accountId, { cityOnly: bad });
      assert.equal(frame.error?.code, 'INVALID_PARAMS', `cityOnly=${JSON.stringify(bad)} 应拒绝`);
      assert.equal(frame.data, undefined, '参数错误不返回城池数据');
    }
    for (const cityId of [otherCityId, 'not-a-uuid', '00000000-0000-0000-0000-000000000000']) {
      const frame = await call(accountId, { cityId, cityOnly: true });
      assert.equal(frame.error?.code, 'INVALID_PARAMS', `cityId=${cityId} 应拒绝`);
      assert.equal(frame.data, undefined, '越权 / 非法城池不泄露数据');
    }
    const anonymous = await call(null, { cityOnly: true });
    assert.equal(anonymous.error?.code, 'NOT_LOGGED_IN');

    const asPlayer = await call(accountId, { cityId: branchCityId, cityOnly: true });
    const asAgent = await call(accountId, { cityId: branchCityId, cityOnly: true }, { role: 'agent' });
    assert.equal(asAgent.ok, true, JSON.stringify(asAgent));
    assert.deepEqual(asAgent.data, asPlayer.data, '玩家与 Agent 的 cityOnly 响应一致');
  });

  test('跳过账号级公共查询：SQL 次数显著下降，且不查固定城 / 背包 / 迁城 / 礼金元宝 / 幕僚令', async () => {
    const inst = instrumentPool(pool);
    const measure = async (data: Record<string, unknown>) => {
      setMaintenanceCacheForTest(false);
      inst.reset();
      const frame = await call(accountId, data, { ctxPool: inst.pool });
      return {
        frame,
        queries: [...inst.queries],
        bytes: Buffer.byteLength(JSON.stringify(frame), 'utf8'),
      };
    };
    const full = await measure({ cityId: branchCityId });
    const only = await measure({ cityId: branchCityId, cityOnly: true });
    assert.equal(full.frame.ok, true);
    assert.equal(only.frame.ok, true);
    assert.ok(
      only.queries.length < full.queries.length,
      `cityOnly SQL 次数应更少：full=${full.queries.length}, cityOnly=${only.queries.length}`,
    );
    // AISLG-326 合入后完整模式的迁城视图已从逐城查询降为 1 次查询，固定次数差会随之缩小；
    // 改为断言相对降幅，保留下面「不查公共数据」的精确断言。
    assert.ok(
      only.queries.length <= full.queries.length * 0.8,
      `cityOnly SQL 次数应至少下降 20%：full=${full.queries.length}, cityOnly=${only.queries.length}`,
    );
    const fullSql = full.queries.join('\n');
    const onlySql = only.queries.join('\n');
    for (const marker of ['FROM fixed_cities', 'FROM user_items', 'FROM capital_swaps', 'SELECT gift FROM accounts', 'SELECT ingot FROM accounts', 'plunder_day']) {
      assert.ok(fullSql.includes(marker), `完整模式应包含公共查询 ${marker}`);
      assert.ok(!onlySql.includes(marker), `单城模式不应查询 ${marker}`);
    }
    const reduction = 1 - only.bytes / full.bytes;
    assert.ok(
      reduction >= 0.4,
      `响应字节应明显下降：full=${full.bytes}, cityOnly=${only.bytes}, reduction=${(reduction * 100).toFixed(1)}%`,
    );
    console.log(
      `[GET_STATE cityOnly] SQL full=${full.queries.length} cityOnly=${only.queries.length}; bytes full=${full.bytes} cityOnly=${only.bytes} (-${(reduction * 100).toFixed(1)}%)`,
    );
  });
});
