import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { buffer, tracePerf } from '../common/src/perf';
import { PERF_SCHEMA, startPerfReporter } from '../common/src/perf-db';
import { ensureSchema } from '../common/src/db';
import { attachPoolDiagnostics } from '../common/src/db-diag';
import { setFogEnabledCache } from '../common/src/fog-config';
import { Op } from '../common/src/protocol';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { instrumentPool } from '../api/src/request-timing';
import type { ConnInfo } from '../api/src/connections';
import { MARCH_DISJOINT_PHASES, marchPhase, type MarchPhaseKey } from '../api/src/march-phase-timing';
import { createTempDatabase } from './season-test-db';

const ALLOWED_PHASE_KEYS = new Set([
  'city_ms', 'snapshot_ms', 'check_ms', 'cargo_ms', 'insert_ms', 'decree_ms', 'response_ms',
]);

test('AISLG-377: marchPhase 只对 op=march 与固定白名单键计时', async () => {
  buffer.drain();
  await tracePerf('scout', 'agent', async () => {
    await marchPhase('city_ms', async () => 'ok');
    await marchPhase('snapshot_ms', async () => 'ok');
  });
  await tracePerf('march', 'agent', async () => {
    await marchPhase('dynamic_bad_key' as MarchPhaseKey, async () => 'ok');
    await marchPhase('check_ms', async () => 'ok');
  });
  const rows = buffer.drain();
  const scout = rows.find((r) => r.op === 'scout')!;
  const march = rows.find((r) => r.op === 'march')!;
  assert.equal(scout.metrics.city_ms, undefined);
  assert.equal(scout.metrics.snapshot_ms, undefined);
  assert.equal(march.metrics.dynamic_bad_key, undefined);
  assert.ok(march.metrics.check_ms, 'march 的合法阶段键应被记录');
  assert.equal(MARCH_DISJOINT_PHASES.includes('city_ms'), true);
  for (const child of ['city_lock_ms', 'snapshot_ms', 'production_ms']) {
    assert.equal(MARCH_DISJOINT_PHASES.includes(child), false, `子阶段 ${child} 不应出现在不重叠列表中`);
  }
});

test('AISLG-377: scripts/march-phase-slowdown.sql 与 MARCH_DISJOINT_PHASES 口径一致', () => {
  const sql = readFileSync(path.resolve(__dirname, '../../scripts/march-phase-slowdown.sql'), 'utf8');
  for (const key of MARCH_DISJOINT_PHASES) {
    const col = key.replace(/_ms$/, '_sum');
    assert.match(sql, new RegExp(`\\b${col}\\b`), `SQL 应汇总不重叠阶段 ${key}`);
  }
  assert.doesNotMatch(sql, /\b(SELECT|INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\s+INTO\b/i);
  assert.match(sql, /GREATEST\(0,\s*total_ms\s*-\s*covered_ms\)/);
  assert.equal(ALLOWED_PHASE_KEYS.has('snapshot_ms'), true);
});

test('AISLG-377: 临时库覆盖成功、冷却拒绝、异常回滚与只读聚合 SQL 样例', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  buffer.drain();
  const tmp = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'march_timing');
  const pool = new pg.Pool({ connectionString: tmp.url });
  attachPoolDiagnostics(pool, 'test', { startTimer: false });
  instrumentPool(pool);
  const readPool = instrumentPool(new pg.Pool({ connectionString: tmp.url }));
  try {
    await ensureSchema(pool);
    await pool.query(PERF_SCHEMA);
    const accountId = (await pool.query(
      "INSERT INTO accounts(username,password_hash) VALUES ('march_tester','secret_hash') RETURNING id",
    )).rows[0].id as string;
    const city = (await pool.query(
      `INSERT INTO cities(account_id,name,gold,wood,food,stone,iron,x,y)
       VALUES($1,'A',2000,2000,2000,2000,2000,300,300) RETURNING id`,
      [accountId],
    )).rows[0].id as string;
    await pool.query("INSERT INTO city_army VALUES ($1,'militia',50,now()),($1,'scout',10,now())", [city]);
    await pool.query("INSERT INTO city_buildings(city_id,kind,level) VALUES ($1,'government',5),($1,'parade_ground',5)", [city]);
    await pool.query(
      `INSERT INTO world_tiles(x,y,terrain,kind,level,owner_city_id,plundered_at)
       VALUES
         (300,300,'plain','city',3,$1,NULL),
         (301,300,'plain','wilderness',1,NULL,NULL),
         (302,300,'plain','wilderness',1,NULL,now())`,
      [city],
    );
    setFogEnabledCache(false);
    const frames: Array<{ ok: boolean; error?: { code?: string } }> = [];
    const ctx = {
      pool,
      readPool,
      registry: { send: (_: unknown, f: { ok: boolean; error?: { code?: string } }) => frames.push(f), broadcast: () => 0 },
    } as unknown as HandlerContext;
    const conn = { accountId, role: 'agent' } as ConnInfo;

    // 1. 成功路径（ok）
    await handleMessage(ctx, conn, JSON.stringify({
      op: Op.MARCH, seq: 1, data: { cityId: city, x: 301, y: 300, troops: { militia: 1 } },
    }));
    assert.equal(frames.at(-1)?.ok, true, JSON.stringify(frames.at(-1)));

    // 2. 冷却拒绝路径（PLUNDER_COOLDOWN）
    await handleMessage(ctx, conn, JSON.stringify({
      op: Op.MARCH, seq: 2, data: { cityId: city, x: 302, y: 300, troops: { militia: 1 } },
    }));
    assert.equal(frames.at(-1)?.ok, false);
    assert.equal(frames.at(-1)?.error?.code, 'PLUNDER_COOLDOWN');

    // 3. 异常回滚路径（模拟 INSERT marches 报错触发 ROLLBACK）
    const origConnect = pool.connect.bind(pool);
    let injected = false;
    (pool as unknown as { connect: typeof pool.connect }).connect = ((...args: unknown[]) => {
      if (typeof args[0] === 'function') {
        return (origConnect as (...a: unknown[]) => unknown)(...args);
      }
      return (origConnect as () => Promise<pg.PoolClient>)().then((client) => {
        const origQuery = client.query.bind(client);
        const restoreQuery = () => {
          (client as unknown as { query: typeof client.query }).query = origQuery;
        };
        (client as unknown as { query: typeof client.query }).query = ((...qargs: unknown[]) => {
          const sql = qargs[0];
          if (!injected && typeof sql === 'string' && sql.includes('INSERT INTO marches')) {
            injected = true;
            restoreQuery();
            return Promise.reject(new pg.DatabaseError('simulated march insert failure', 0, 'error'));
          }
          return (origQuery as (...a: unknown[]) => unknown)(...qargs);
        }) as typeof client.query;
        return client;
      });
    }) as typeof pool.connect;
    try {
      await handleMessage(ctx, conn, JSON.stringify({
        op: Op.MARCH, seq: 3, data: { cityId: city, x: 301, y: 300, troops: { militia: 1 } },
      }));
    } finally {
      (pool as unknown as { connect: typeof pool.connect }).connect = origConnect;
    }
    assert.equal(injected, true);
    assert.equal(frames.at(-1)?.ok, false);
    assert.equal(frames.at(-1)?.error?.code, 'INTERNAL');

    // 落库并核对 api_performance_stats
    await startPerfReporter(pool)();
    const stats = await pool.query(
      "SELECT outcome, n, metrics FROM api_performance_stats WHERE op = 'march' AND role = 'agent' ORDER BY outcome",
    );
    assert.equal(stats.rowCount, 2, 'ok 与 error 两类聚合行');
    const okRow = stats.rows.find((r) => r.outcome === 'ok')!;
    const errRow = stats.rows.find((r) => r.outcome === 'error')!;
    assert.equal(okRow.n, 1);
    assert.equal(errRow.n, 2);

    // 核对成功路径所有新增与复用阶段
    for (const key of [
      'queue_ms', 'pool_ms', 'city_ms', 'city_lock_ms', 'snapshot_ms', 'production_ms',
      'check_ms', 'tile_lock_ms', 'target_ms', 'army_ms', 'decree_ms',
      'insert_ms', 'event_ms', 'commit_ms', 'response_ms', 'total_ms',
    ]) {
      assert.ok(okRow.metrics[key], `成功路径缺少阶段 ${key}`);
    }
    const cityChildren =
      okRow.metrics.city_lock_ms.avg + okRow.metrics.snapshot_ms.avg + okRow.metrics.production_ms.avg;
    assert.ok(
      okRow.metrics.city_ms.avg + 0.5 >= cityChildren,
      `父阶段 city_ms=${okRow.metrics.city_ms.avg} 应覆盖子阶段之和 ${cityChildren.toFixed(2)}`,
    );

    // 核对拒绝与内部失败分类口径
    assert.equal(errRow.metrics.classified_errors.sum, 2);
    assert.equal(errRow.metrics.error_plunder_cooldown.sum, 1);
    assert.equal(errRow.metrics.error_internal.sum, 1);
    assert.equal(errRow.metrics.internal_reason_database.sum, 1);
    assert.equal(errRow.metrics.internal_stage_insert.sum, 1);
    assert.equal(errRow.metrics.rollbacks.sum, 2);

    // 确认无敏感数据泄露
    const dump = JSON.stringify(stats.rows);
    assert.ok(!dump.includes(accountId));
    assert.ok(!dump.includes('secret_hash'));
    assert.ok(!dump.includes('simulated march insert failure'));

    // 执行只读聚合 SQL 验证语法与样例输出
    const sql = readFileSync(path.resolve(__dirname, '../../scripts/march-phase-slowdown.sql'), 'utf8');
    const agg = await pool.query(sql);
    assert.equal(agg.rowCount, 2);
    const aggOk = agg.rows.find((r) => r.outcome === 'ok')!;
    const aggErr = agg.rows.find((r) => r.outcome === 'error')!;
    assert.equal(Number(aggOk.n), 1);
    assert.equal(Number(aggErr.n), 2);
    assert.equal(Number(aggErr.business_reject_n), 1);
    assert.equal(Number(aggErr.internal_err_n), 1);
    assert.ok(Number(aggOk.uncovered_ms) >= 0);
    assert.ok(Number(aggOk.city_other_ms) >= 0);
  } finally {
    setFogEnabledCache(null);
    await readPool.end();
    await pool.end();
    await tmp.drop();
  }
});
