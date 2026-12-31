// AISLG-402 隔离复现，使用真实协议处理、事务及池。仅在专用临时 PostgreSQL 实例运行。
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { instrumentPool, activeTimingPids, applyLockWaitSample } from '../api/src/request-timing';
import { startLockWaitSampler } from '../common/src/lock-wait-sampler';
import { attachPoolDiagnostics } from '../common/src/db-diag';
import { Op } from '../common/src/protocol';
import { startBatchSampling } from '../worker/src/batch-locks';
import { processDueMarches } from '../worker/src/world-tick';
import { createBatchMarchHarness, seedAccountCity, seedWildernessRange } from './batch-march-harness';

const baseUrl = process.env.TEST_DATABASE_URL;
const CITY_COUNT = 40;
const RETURNS_PER_CITY = 4;
const TICK_MS = 1000;
const CONTENTION_MS = 1000;
const REQUESTS_PER_OP = 20;
const ARRIVAL_COUNT = CITY_COUNT * RETURNS_PER_CITY;

function distribution(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { n: sorted.length, p95_ms: Math.round(sorted[Math.ceil(sorted.length * .95) - 1]),
    max_ms: Math.round(sorted[sorted.length - 1]) };
}

test('AISLG-402 多城积压、并发单队/批量出征及查图', { skip: !baseUrl, timeout: 35_000 }, async () => {
  assert.ok(['127.0.0.1', '[::1]'].includes(new URL(baseUrl!).hostname), '本复现仅使用本机专用临时实例');
  const h = await createBatchMarchHarness('march_contention');
  const dbUrl = new URL(baseUrl!);
  const database = (await h.setupPool.query('SELECT current_database() AS name')).rows[0].name;
  dbUrl.pathname = `/${database}`;
  const lock = await h.setupPool.connect();
  const readHolds = await Promise.all(Array.from({ length: h.readPool.options.max }, () => h.readPool.connect()));
  let workerSampler: ReturnType<typeof startBatchSampling> | undefined;
  let apiSampler: ReturnType<typeof startLockWaitSampler> | undefined;
  try {
    instrumentPool(h.writePool);
    instrumentPool(h.readPool);
    attachPoolDiagnostics(h.setupPool, 'slg-worker');
    attachPoolDiagnostics(h.writePool, 'slg-api');
    attachPoolDiagnostics(h.readPool, 'slg-api-read');
    workerSampler = startBatchSampling({ connectionString: dbUrl.toString() });
    apiSampler = startLockWaitSampler({
      name: 'slg-api', connectionString: dbUrl.toString(), activePids: activeTimingPids, onSample: applyLockWaitSample,
    });
    const cities = await Promise.all(Array.from({ length: CITY_COUNT }, (_, index) =>
      seedAccountCity(h.setupPool, `load_${index}`, 10 + index * 20, 100, { parade: 10, militia: 100 })));
    const targets = cities.map((_, index) => [7, 8, 9].map(dx => ({ x: 10 + index * 20 + dx, y: 100 })));
    await seedWildernessRange(h.setupPool, targets.flat());
    await h.writePool.query('SELECT 1');
    // 固定数目的到达时间相隔 1ms。对同城货物用固定单位，检验顺序、入账与幂等。
    const dueAt = new Date(Date.now() - ARRIVAL_COUNT);
    await h.setupPool.query(`
      INSERT INTO marches (account_id, from_city_id, x, y, troops, cargo, purpose, status, initiator, started_at, arrive_at)
      SELECT account_id, id, x, y, '{"militia":1}', '{"wood":2}', 'return', 'marching', 'player',
             $2::timestamptz - interval '1 second',
             $2::timestamptz + ((ord - 1) * $3::int + item) * interval '1 millisecond'
      FROM unnest($1::uuid[]) WITH ORDINALITY AS input(city_id, ord)
      JOIN cities ON id = city_id
      CROSS JOIN generate_series(0, $3::int - 1) AS item`, [cities.map(c => c.cityId), dueAt, RETURNS_PER_CITY]);

    await lock.query("SET application_name = 'slg-api'");
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM cities WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [[cities[0].cityId, cities[REQUESTS_PER_OP].cityId]]);
    const started = performance.now();
    const worker = (async () => {
      let processed = 0;
      for (let tick = 0; processed < ARRIVAL_COUNT && tick < 10; tick++) {
        if (tick > 0) await delay(Math.max(0, started + tick * TICK_MS - performance.now()));
        processed += await processDueMarches(h.setupPool);
      }
      assert.equal(processed, ARRIVAL_COUNT);
      return performance.now() - started;
    })();
    // 明确注入一段读池占用，同时保留真实行锁冲突。只验证受控压力下观测覆盖。
    const releasePressure = delay(CONTENTION_MS).then(async () => {
      for (const client of readHolds.splice(0)) client.release();
      await lock.query('ROLLBACK');
    });
    const run = async (index: number, op: Op, data: Record<string, unknown>) => {
      const begin = performance.now();
      const { frame } = await h.send(cities[index].accountId, op, data);
      assert.equal(frame.ok, true, JSON.stringify(frame.error));
      if (op === Op.BATCH_MARCH) {
        assert.equal((frame.data as { results: { ok: boolean }[] }).results.filter(result => result.ok).length, 2);
      }
      return performance.now() - begin;
    };
    const singles = Promise.all(targets.slice(0, REQUESTS_PER_OP).map(([point], index) => run(index, Op.MARCH,
      { ...point, troops: { militia: 1 }, task: 'plunder' })));
    const batches = Promise.all(targets.slice(REQUESTS_PER_OP).map(([, ...points], index) => run(index + REQUESTS_PER_OP, Op.BATCH_MARCH,
      { marches: points.map(point => ({ ...point, troops: { militia: 1 }, task: 'plunder' })) })));
    const maps = Promise.all(targets.slice(0, REQUESTS_PER_OP).map((positions, index) => run(index, Op.GET_TILES,
      { positions, detail: true })));
    const results = await Promise.allSettled([worker, singles, batches, maps, releasePressure] as const);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    const [recoveryMs, singleMs, batchMs, mapMs] = results.map(result => (result as PromiseFulfilledResult<unknown>).value);
    assert.equal(await processDueMarches(h.setupPool), 0, '重复轮询不能二次入账');

    const settled = await h.setupPool.query(`
      SELECT m.status, extract(epoch from (m.resolved_at - m.arrive_at)) * 1000 AS overdue_ms,
             coalesce(m.resolved_at < lag(m.resolved_at) OVER (ORDER BY m.arrive_at), false) AS out_of_order,
             (SELECT count(*)::int FROM events e WHERE e.type='march_completed' AND e.build_id=m.id) AS events
      FROM marches m WHERE m.purpose='return'`);
    assert.equal(settled.rowCount, ARRIVAL_COUNT);
    assert.ok(settled.rows.every(row => row.status === 'returned' && row.events === 1 && !row.out_of_order));
    const credited = await h.setupPool.query(`
      SELECT c.wood, a.count AS army
      FROM unnest($1::uuid[]) WITH ORDINALITY AS input(city_id, ord)
      JOIN cities c ON c.id=city_id JOIN city_army a ON a.city_id=c.id AND a.troop='militia' ORDER BY ord`, [cities.map(c => c.cityId)]);
    assert.equal(credited.rowCount, CITY_COUNT);
    for (const [index, row] of credited.rows.entries()) {
      assert.equal(Number(row.wood), 100_000 + RETURNS_PER_CITY * 2);
      assert.equal(Number(row.army), 100 + RETURNS_PER_CITY - (index < REQUESTS_PER_OP ? 1 : 2));
    }
    console.log('AISLG-402', JSON.stringify({
      cities: CITY_COUNT, recovery_ms: Math.round(recoveryMs as number), overdue: distribution(settled.rows.map(r => Number(r.overdue_ms))),
      march: distribution(singleMs as number[]), batch_march: distribution(batchMs as number[]), tiles_detail: distribution(mapMs as number[]),
      deadlocks: 0, lost_settlements: 0, duplicate_credits: 0, sequence_errors: 0,
    }));
  } finally {
    workerSampler?.stop();
    apiSampler?.stop();
    for (const client of readHolds.splice(0)) client.release();
    await lock.query('ROLLBACK').catch(() => undefined);
    lock.release();
    await h.close();
  }
});
