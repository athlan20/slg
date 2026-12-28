import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { buffer, tracePerf, addMetric } from '../common/src/perf';
import { startPerfReporter } from '../common/src/perf-db';
import { probeDueWork } from '../worker/src/due-probe';
import { MarchSchedule } from '../worker/src/march-schedule';
import { processDueMarches } from '../worker/src/world-tick';
import { withEnv } from './diag-capture';
import { createTempDatabase } from './season-test-db';

test('AISLG-362 回调迟到、忙时跳过、空闲轮次与行军前后的其他任务分别计时', async () => {
  await withEnv({ DIAG_LOG: '1', SLOW_REQ_MS: '0' }, async () => {
    let at = 0;
    const schedule = new MarchSchedule(1000, () => at);
    const batch = () => tracePerf('march_batch', 'worker', async () => {
      schedule.beginBatch();
      addMetric('marches', 1);
    });
    schedule.beginTick();
    schedule.recordProbe(1);
    at = 50;
    await batch();
    assert.equal(buffer.drain()[0].metrics.batch_gap_ms, undefined);
    at = 1100;
    schedule.onTimer(true);
    at = 1300;
    schedule.endBatch();
    at = 1500;
    schedule.endTick();
    at = 2100;
    schedule.onTimer(false);
    schedule.beginTick();
    schedule.recordProbe(0);
    at = 2130;
    schedule.endTick();
    assert.deepEqual(buffer.drain(), []);
    at = 3150;
    schedule.onTimer(false);
    schedule.beginTick();
    at = 3220;
    await batch(); // 模拟探针失败后走 ALL_DUE，不能读到上一轮的 0
    const [row] = buffer.drain();
    const m = row.metrics;
    assert.equal(m.batch_gap_ms.sum, 3170);
    assert.equal(m.batch_gap_samples.sum, 1);
    assert.equal(m.timer_lag_ms.max, 100);
    assert.equal(m.ticks_without_batch.sum, 1);
    assert.equal(m.skipped_ticks.sum, 1);
    assert.equal(m.before_batch_ms.max, 70);
    assert.equal(m.other_work_ms.max, 200 + 30 + 70);
    assert.equal(m.probe_fallback.sum, 1);
    assert.equal(m.due_at_probe, undefined);
    assert.equal(row.slow[0].timer_lag_ms, 100);
  });
});

const url = process.env.TEST_DATABASE_URL;
test('AISLG-362 单条探针、积压截断、满批、失败重试和分钟落库', { skip: !url }, async () => {
  const db = await createTempDatabase(url!, 'march_schedule');
  const pool = new pg.Pool({ connectionString: db.url });
  const schedule = new MarchSchedule(1000);
  try {
    await ensureSchema(pool);
    await withEnv({ DIAG_LOG: '1' }, async () => {
      let checkouts = 0;
      pool.on('acquire', () => checkouts++);
      schedule.beginTick();
      assert.equal((await probeDueWork(pool, schedule)).marches, false);
      assert.equal(checkouts, 1);
      schedule.endTick();
      assert.deepEqual(buffer.drain(), []);
      await pool.query(`INSERT INTO accounts(username,password_hash) VALUES ('test','x');
        INSERT INTO cities(account_id,name,x,y,gold,wood,food) SELECT id,'city',100,100,1,1,1 FROM accounts;
        INSERT INTO marches(account_id,from_city_id,x,y,troops,purpose,status,initiator,started_at,arrive_at,to_city_id)
          SELECT account_id,id,100,100,'{}','caravan','marching','player',now()-interval '3s',now()-interval '2s',id
          FROM cities CROSS JOIN generate_series(1,52)`);
      const tick = async () => {
        schedule.beginTick();
        try {
          if ((await probeDueWork(pool, schedule)).marches) return await processDueMarches(pool, schedule);
          return 0;
        } finally {
          schedule.endTick();
        }
      };
      await pool.query("ALTER TABLE marches ADD CONSTRAINT test_fail CHECK(status <> 'completed')");
      await assert.rejects(tick(), { code: '23514' });
      const [err] = buffer.drain();
      assert.equal(err.outcome, 'error');
      assert.equal(err.metrics.transaction_errors.sum, 1);
      assert.equal(err.metrics.due_at_probe.max, 51);
      assert.equal(err.metrics.over_batch_limit.sum, 1);
      assert.equal(err.metrics.full_batch.sum, 1);
      assert.ok(err.metrics.start_overdue_ms.max >= 1900);
      await pool.query('ALTER TABLE marches DROP CONSTRAINT test_fail');
      assert.equal(await tick(), 50);
      assert.equal(await tick(), 2);
      assert.equal(await tick(), 0);
      const stop = startPerfReporter(pool);
      await stop();
      const result = await pool.query(`SELECT sum(n)::int AS batches,
        sum((metrics#>>'{marches,sum}')::int)::int AS marches,
        sum((metrics#>>'{full_batch,sum}')::int)::int AS full,
        sum((metrics#>>'{over_batch_limit,sum}')::int)::int AS overflow
        FROM api_performance_stats WHERE op='march_batch' AND outcome='ok'`);
      assert.deepEqual(result.rows[0], { batches: 2, marches: 52, full: 1, overflow: 1 });
    });
    await withEnv({ DIAG_LOG: '0' }, async () => {
      await pool.query("UPDATE marches SET status='marching' WHERE id=(SELECT id FROM marches LIMIT 1)");
      assert.equal((await probeDueWork(pool)).marches, true);
      assert.equal(await processDueMarches(pool), 1);
      assert.deepEqual(buffer.drain(), []);
    });
  } finally {
    await pool.end();
    await db.drop();
  }
});
