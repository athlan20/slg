import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buffer, tracePerf, addMetric, sqlMetric } from '../common/src/perf';
import { PERF_SCHEMA, startPerfReporter } from '../common/src/perf-db';
import { createTempDatabase } from './season-test-db';
import { ensureSchema } from '../common/src/db';
import { attachPoolDiagnostics } from '../common/src/db-diag';
import { instrumentPool } from '../api/src/request-timing';
import { setFogEnabledCache } from '../common/src/fog-config';
import { Op } from '../common/src/protocol';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import type { ConnInfo } from '../api/src/connections';
import { processDueMarches } from '../worker/src/world-tick';

test('并发上下文隔离，死锁回滚被记录，慢样本有上限', async () => {
  await Promise.all(Array.from({ length: 12 }, (_, i) => tracePerf('march', 'agent', async () => {
    await Promise.resolve();
    addMetric('queue_ms', i);
    sqlMetric('UPDATE city_army SET count = 1', 2, { code: '40P01' });
    sqlMetric('ROLLBACK', 1);
  })));
  const rows = buffer.drain();
  assert.equal(rows.reduce((s, r) => s + r.metrics.deadlocks.sum, 0), 12);
  assert.equal(rows.reduce((s, r) => s + r.metrics.queue_ms.sum, 0), 66);
  for (const r of rows) {
    assert.equal(r.metrics.rollbacks.avg, 1);
    assert.equal(r.slow.length, Math.min(r.n, 5));
  }
  await assert.rejects(tracePerf('march_batch', 'worker', async () => { throw Error('test'); }));
  assert.equal(buffer.drain()[0].outcome, 'error');
});

test('诊断关闭时不采集，存储故障不抛到业务', async () => {
  const prior = process.env.DIAG_LOG;
  try {
    process.env.DIAG_LOG = '0';
    await tracePerf('scout', 'agent', async () => addMetric('hero_ms', 10));
    assert.deepEqual(buffer.drain(), []);
    process.env.DIAG_LOG = '1';
    await startPerfReporter({ query: async () => { throw Error('offline'); } } as unknown as pg.Pool)();
  } finally {
    if (prior === undefined) delete process.env.DIAG_LOG;
    else process.env.DIAG_LOG = prior;
  }
});

test('临时库真实出征、侦察、地图、结算、统计与过期清理', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  const tmp = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'stats');
  const pool = new pg.Pool({ connectionString: tmp.url });
  attachPoolDiagnostics(pool, 'test', {startTimer: false});
  instrumentPool(pool);
  const readPool = instrumentPool(new pg.Pool({ connectionString: tmp.url }));
  try {
    await ensureSchema(pool);
    await pool.query(PERF_SCHEMA);
    await pool.query(`INSERT INTO api_performance_stats VALUES(now()-interval '8 days','expired','player','ok',1,'{}','[]')`);
    const accountId = (await pool.query("INSERT INTO accounts(username,password_hash) VALUES ('tester','x') RETURNING id")).rows[0].id;
    const city = (await pool.query(`INSERT INTO cities(account_id,name,gold,wood,food,x,y)
      VALUES($1,'A',1000,1000,1000,300,300) RETURNING id`, [accountId])).rows[0].id;
    await pool.query("INSERT INTO city_army VALUES ($1,'militia',20,now()),($1,'scout',10,now())", [city]);
    await pool.query("INSERT INTO city_buildings(city_id,kind,level) VALUES ($1,'government',5),($1,'parade_ground',5)", [city]);
    await pool.query(`INSERT INTO world_tiles(x,y,terrain,kind,level,owner_city_id)
      VALUES(300,300,'plain','city',3,$1),(301,300,'plain','wilderness',1,NULL)`, [city]);
    setFogEnabledCache(true);
    const frames: {ok:boolean}[] = [];
    const ctx = {pool, readPool, registry: {send: (_: unknown, f: {ok:boolean}) => frames.push(f), broadcast: () => 0}} as unknown as HandlerContext;
    // 维护态缓存未命中时还会借用写池，用 pg 的实际借用事件核对整条请求。
    let reads = 0;
    let writes = 0;
    readPool.on('acquire', () => { reads++; });
    pool.on('acquire', () => { writes++; });
    const observed = new Map<string, [number, number]>();
    const send = async (op: number, data: object, ok = true) => {
      reads = writes = 0;
      await handleMessage(ctx, {accountId, role:'player'} as ConnInfo, JSON.stringify({op, seq:1, data}));
      assert.equal(frames.at(-1)?.ok, ok, JSON.stringify(frames.at(-1)));
      const name = op === Op.MARCH ? 'march' : op === Op.SCOUT ? 'scout'
        : 'detail' in data ? 'tiles_detail' : 'tiles_summary';
      observed.set(name + (ok ? 'ok' : 'error'), [reads, writes]);
    };
    await send(Op.GET_TILES, {positions:[{x:300,y:300}],detail:true});
    await send(Op.GET_TILES, {positions:[{x:300,y:300}]});
    await send(Op.MARCH, {cityId:city,x:301,y:300,troops:{militia:1}});
    await send(Op.SCOUT, {cityId:city,x:301,y:300,count:1});
    await send(Op.SCOUT, {cityId:city,x:301,y:300,count:100}, false);
    await pool.query("UPDATE marches SET started_at=now()-interval '2 seconds',arrive_at=now()-interval '1 second'");
    assert.equal(await processDueMarches(pool),2);
    await startPerfReporter(pool)();
    const result = await pool.query('SELECT * FROM api_performance_stats');
    const byOp = Object.fromEntries(result.rows.map(r => [r.op + r.outcome, r.metrics]));
    assert.ok(!byOp.expiredok);
    for (const op of ['marchok', 'scoutok', 'scouterror', 'tiles_detailok', 'tiles_summaryok']) {
      const m = byOp[op];
      assert.ok(m.read_checkouts.sum > 0, op);
      assert.deepEqual([m.read_checkouts.sum, m.write_checkouts.sum], observed.get(op), op);
      assert.equal(m.read_checkouts.sum + m.write_checkouts.sum, m.checkouts.sum, op);
      assert.equal(m.read_checkout_failures.sum + m.write_checkout_failures.sum, 0, op);
    }
    for (const k of ['queue_ms','pool_ms','city_lock_ms','production_ms','tile_lock_ms','target_ms','army_ms','event_ms','commit_ms']) {
      assert.ok(byOp.marchok[k], k);
    }
    assert.equal(byOp.march_batchok.marches.sum,2);
    assert.equal(byOp.march_batchok.cities.max,1);
    assert.ok(byOp.march_batchok.overdue_ms.max >= 900);
    assert.ok(byOp.tiles_detailok.seen_inserted.sum >= 1);
    assert.equal(byOp.tiles_summaryok.seen_updated.sum,0);
    assert.ok(byOp.scoutok.total_ms);
    assert.equal(byOp.scouterror.rollbacks.sum,1);
    assert.ok(!JSON.stringify(result.rows).includes(accountId));
    if ((await pool.query("SELECT FROM pg_roles WHERE rolname='slgreader'")).rowCount) {
      assert.ok((await pool.query("SELECT has_table_privilege('slgreader','api_performance_stats','SELECT') ok")).rows[0].ok);
    }
  } finally {
    setFogEnabledCache(null);
    await readPool.end();
    await pool.end();
    await tmp.drop();
  }
});

test('两个真实事务互锁，死锁只计在被终止的事务上', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const tmp = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'perf_lock');
  const pool = new pg.Pool({connectionString: tmp.url});
  attachPoolDiagnostics(pool, 'test', {startTimer: false});
  try {
    await pool.query('CREATE TABLE perf_test(id int PRIMARY KEY)');
    await pool.query('INSERT INTO perf_test VALUES(1),(2)');
    let count = 0;
    let release!: () => void;
    const locked = new Promise<void>(resolve => { release = resolve; });
    const lock = (id: number) => tracePerf('march', 'player', async () => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query("SET LOCAL lock_timeout = '5s'");
        await c.query('SELECT * FROM perf_test WHERE id=$1 FOR UPDATE', [id]);
        if (++count === 2) release();
        await locked;
        await c.query('SELECT * FROM perf_test WHERE id=$1 FOR UPDATE', [3-id]);
        await c.query('COMMIT');
      } catch (err) {
        release();
        await c.query('ROLLBACK');
        throw err;
      } finally { c.release(); }
    });
    const results = await Promise.allSettled([lock(1), lock(2)]);
    assert.equal(results.filter(r => r.status === 'rejected').length, 1);
    const rows = buffer.drain();
    const victim = rows.find(r => r.outcome === 'error')!;
    assert.equal(victim.metrics.deadlocks.sum, 1);
    assert.equal(victim.metrics.rollbacks.sum, 1);
    assert.equal(victim.slow.length, 1);
    assert.equal(rows.find(r => r.outcome === 'ok')!.metrics.deadlocks, undefined);
  } finally {
    await pool.end();
    await tmp.drop();
  }
});
