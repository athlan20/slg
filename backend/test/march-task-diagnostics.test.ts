import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { addMetric, buffer, tracePerf } from '../common/src/perf';
import { startPerfReporter } from '../common/src/perf-db';
import { probeDueWork, type DueProbe } from '../worker/src/due-probe';
import {
  MarchSchedule, runWorkerTask, WORKER_TASK_LABELS,
} from '../worker/src/march-schedule';
import { processDueMarches } from '../worker/src/world-tick';
import { withEnv } from './diag-capture';
import { createTempDatabase } from './season-test-db';

test('AISLG-366 分任务耗时、次数与异常，跨批累计、空闲轮和调度跳过', async () => {
  await withEnv({ DIAG_LOG: '1', SLOW_REQ_MS: '0' }, async () => {
    let at = 0;
    const schedule = new MarchSchedule(1000, () => at);
    const runBatch = () => tracePerf('march_batch', 'worker', async () => {
      schedule.beginBatch();
      addMetric('marches', 1);
      schedule.endBatch();
    });

    schedule.beginTick();
    schedule.recordProbe(1);
    await runWorkerTask(schedule, 'season', async () => { at = 10; });
    await runWorkerTask(schedule, 'due_probe', async () => { at = 30; });
    await runWorkerTask(schedule, 'builds', async () => { at += 50; });
    await runWorkerTask(schedule, 'builds', async () => { at += 15; });
    const failure = new Error('hero salary failed');
    await assert.rejects(
      runWorkerTask(schedule, 'hero_salaries', async () => { at += 5; throw failure; }),
      (err) => err === failure,
    );
    await runBatch();
    schedule.endTick();

    const [first] = buffer.drain();
    assert.equal(first.outcome, 'ok');
    assert.equal(first.n, 1);
    assert.equal(first.metrics.task_season_ms.sum, 10);
    assert.equal(first.metrics.task_season_max_ms.max, 10);
    assert.equal(first.metrics.task_season_count.sum, 1);
    assert.equal(first.metrics.task_season_errors.sum, 0);
    assert.equal(first.metrics.task_due_probe_ms.sum, 20);
    assert.equal(first.metrics.task_due_probe_count.sum, 1);
    assert.equal(first.metrics.task_builds_ms.sum, 65);
    assert.equal(first.metrics.task_builds_max_ms.max, 50);
    assert.equal(first.metrics.task_builds_count.sum, 2);
    assert.equal(first.metrics.task_builds_errors.sum, 0);
    assert.equal(first.metrics.task_hero_salaries_ms.sum, 5);
    assert.equal(first.metrics.task_hero_salaries_max_ms.max, 5);
    assert.equal(first.metrics.task_hero_salaries_count.sum, 1);
    assert.equal(first.metrics.task_hero_salaries_errors.sum, 1);
    assert.equal(first.metrics.before_batch_ms.max, 100);
    assert.equal(first.metrics.other_work_ms.max, 100);
    assert.equal(first.metrics.skipped_ticks.sum, 0);
    assert.equal(first.metrics.ticks_without_batch.sum, 0);
    const taskKeys = Object.keys(first.metrics).filter((k) => k.startsWith('task_'));
    assert.ok(taskKeys.length > 0);
    assert.ok(taskKeys.every((k) => WORKER_TASK_LABELS.some((label) => k.startsWith(`task_${label}_`))));
    assert.equal(first.slow.length, 1);
    assert.equal(first.slow[0].task_builds_max_ms, 50);

    // 第二批前经过一个没有行军的 tick、一次忙时跳过，并再次调用同一任务
    at = 1100;
    schedule.onTimer(false);
    schedule.beginTick();
    await runWorkerTask(schedule, 'starvation', async () => { at += 40; });
    at = 1150;
    schedule.endTick();
    at = 2150;
    schedule.onTimer(true);
    at = 3150;
    schedule.onTimer(false);
    schedule.beginTick();
    await runWorkerTask(schedule, 'starvation', async () => { at += 20; });
    await runWorkerTask(schedule, 'due_probe', async () => { at += 30; });
    await runBatch();

    const [second] = buffer.drain();
    assert.equal(second.metrics.task_starvation_ms.sum, 60);
    assert.equal(second.metrics.task_starvation_max_ms.max, 40);
    assert.equal(second.metrics.task_starvation_count.sum, 2);
    assert.equal(second.metrics.task_starvation_errors.sum, 0);
    assert.equal(second.metrics.task_due_probe_ms.sum, 30);
    assert.equal(second.metrics.task_due_probe_count.sum, 1);
    assert.equal(second.metrics.task_builds_ms, undefined);
    assert.equal(second.metrics.task_hero_salaries_ms, undefined);
    assert.equal(second.metrics.batch_gap_ms.sum, 3100);
    assert.equal(second.metrics.batch_gap_samples.sum, 1);
    assert.equal(second.metrics.skipped_ticks.sum, 1);
    assert.equal(second.metrics.timer_lag_ms.max, 100);
    assert.equal(second.metrics.ticks_without_batch.sum, 1);
    assert.equal(second.metrics.before_batch_ms.max, 50);
    assert.equal(second.metrics.other_work_ms.max, 100);

    // 空闲轮：没有调用任何任务，不写任务键，旧调度指标照常
    at = 4200;
    schedule.onTimer(false);
    schedule.beginTick();
    at = 4210;
    schedule.endTick();
    at = 5200;
    schedule.onTimer(false);
    schedule.beginTick();
    await runBatch();
    const [idle] = buffer.drain();
    assert.equal(idle.metrics.ticks_without_batch.sum, 1);
    assert.equal(idle.metrics.skipped_ticks.sum, 0);
    assert.ok(!Object.keys(idle.metrics).some((k) => k.startsWith('task_')));
  });
});

test('AISLG-366 批次异常保留任务归因，调度延迟批次进入有界慢样本', async () => {
  await withEnv({ DIAG_LOG: '1', SLOW_REQ_MS: '10000' }, async () => {
    let at = 0;
    const schedule = new MarchSchedule(1000, () => at);
    schedule.beginTick();
    await runWorkerTask(schedule, 'builds', async () => { at = 12000; });
    const boom = new Error('batch failed');
    await assert.rejects(tracePerf('march_batch', 'worker', async () => {
      schedule.beginBatch();
      addMetric('marches', 1);
      addMetric('start_overdue_ms', 15000);
      throw boom;
    }), (err) => err === boom);

    const [row] = buffer.drain();
    assert.equal(row.outcome, 'error');
    assert.equal(row.metrics.task_builds_max_ms.max, 12000);
    assert.equal(row.metrics.task_builds_count.sum, 1);
    assert.equal(row.slow.length, 1);
    assert.equal(row.slow[0].start_overdue_ms, 15000);
    assert.equal(row.slow[0].before_batch_ms, 12000);
    assert.equal(row.slow[0].task_builds_max_ms, 12000);
  });
});

test('AISLG-366 DIAG_LOG=0 不收集任务指标', async () => {
  await withEnv({ DIAG_LOG: '0' }, async () => {
    let called = false;
    const value = await runWorkerTask(undefined, 'builds', async () => {
      called = true;
      return 7;
    });
    assert.equal(value, 7);
    assert.equal(called, true);
    await tracePerf('march_batch', 'worker', async () => { addMetric('marches', 1); });
    assert.deepEqual(buffer.drain(), []);
  });
});

const url = process.env.TEST_DATABASE_URL;
test('AISLG-366 任务指标落库与只读定位 SQL', { skip: !url }, async () => {
  const db = await createTempDatabase(url!, 'worker_task_diag');
  const pool = new pg.Pool({ connectionString: db.url });
  const schedule = new MarchSchedule(1000);
  try {
    await ensureSchema(pool);
    await withEnv({ DIAG_LOG: '1', SLOW_REQ_MS: '20' }, async () => {
      await pool.query(`INSERT INTO accounts(username,password_hash) VALUES ('taskdiag','x');
        INSERT INTO cities(account_id,name,x,y,gold,wood,food) SELECT id,'city',100,100,1,1,1 FROM accounts;
        INSERT INTO marches(account_id,from_city_id,x,y,troops,purpose,status,initiator,started_at,arrive_at,to_city_id)
          SELECT account_id,id,100,100,'{}','caravan','marching','player',now()-interval '3s',now()-interval '2s',id
          FROM cities LIMIT 1`);
      const insertMarch = () => pool.query(`INSERT INTO marches(account_id,from_city_id,x,y,troops,purpose,status,initiator,started_at,arrive_at,to_city_id)
        SELECT account_id,id,100,100,'{}','caravan','marching','player',now()-interval '3s',now()-interval '2s',id
        FROM cities LIMIT 1`);
      const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const tick = async (tasks: () => Promise<void>, after?: () => Promise<void>) => {
        schedule.beginTick();
        try {
          await runWorkerTask(schedule, 'season', async () => { await delay(2); });
          let due: DueProbe | undefined;
          await runWorkerTask(schedule, 'due_probe', async () => {
            await delay(12);
            due = await probeDueWork(pool, schedule);
          });
          await tasks();
          if (due?.marches) await processDueMarches(pool, schedule);
          if (after) await after();
        } finally {
          schedule.endTick();
        }
      };

      await tick(async () => {
        await runWorkerTask(schedule, 'builds', async () => { await delay(30); });
        await assert.rejects(runWorkerTask(schedule, 'starvation', async () => {
          await delay(4);
          throw new Error('task failed');
        }));
      }, async () => {
        await runWorkerTask(schedule, 'fog_exploration', async () => { await delay(8); });
      });

      await insertMarch();
      schedule.onTimer(true);
      schedule.onTimer(false);
      await tick(async () => {
        await runWorkerTask(schedule, 'hero_salaries', async () => { await delay(15); });
      });

      const stop = startPerfReporter(pool);
      await stop();
      const agg = await pool.query(`SELECT
        sum((metrics #>> '{task_builds_count,sum}')::int)::int AS builds_runs,
        sum((metrics #>> '{task_builds_errors,sum}')::int)::int AS builds_errors,
        sum((metrics #>> '{task_starvation_count,sum}')::int)::int AS starvation_runs,
        sum((metrics #>> '{task_starvation_errors,sum}')::int)::int AS starvation_errors,
        sum((metrics #>> '{task_fog_exploration_count,sum}')::int)::int AS fog_runs,
        sum((metrics #>> '{task_hero_salaries_count,sum}')::int)::int AS hero_runs,
        sum((metrics #>> '{skipped_ticks,sum}')::int)::int AS skips
        FROM api_performance_stats WHERE op='march_batch' AND outcome='ok'`);
      assert.deepEqual(agg.rows[0], {
        builds_runs: 1, builds_errors: 0,
        starvation_runs: 1, starvation_errors: 1,
        fog_runs: 1, hero_runs: 1, skips: 1,
      });

      const tasks = await pool.query(`
        SELECT minute, outcome,
               regexp_replace(k, '^task_|_(max_ms|ms|count|errors)$', '', 'g') AS task,
               max((v->>'max')::numeric) FILTER (WHERE k ~ '_max_ms$') AS max_task_ms,
               sum((v->>'sum')::numeric) FILTER (WHERE k ~ '_ms$' AND k !~ '_max_ms$') AS total_task_ms,
               sum((v->>'sum')::bigint) FILTER (WHERE k ~ '_count$') AS runs,
               sum((v->>'sum')::bigint) FILTER (WHERE k ~ '_errors$') AS errors
        FROM api_performance_stats CROSS JOIN LATERAL jsonb_each(metrics) AS e(k, v)
        WHERE minute >= now() - interval '1 hour' AND op = 'march_batch'
          AND metrics ? 'before_batch_ms' AND k ~ '^task_'
        GROUP BY minute, outcome, task
        ORDER BY minute DESC, max_task_ms DESC NULLS LAST`);
      const byTask = Object.fromEntries(tasks.rows.map((row) => [row.task, row]));
      assert.equal(Number(byTask.builds.runs), 1);
      assert.ok(Number(byTask.builds.max_task_ms) >= 25);
      assert.equal(Number(byTask.starvation.errors), 1);
      assert.equal(Number(byTask.fog_exploration.runs), 1);
      assert.equal(Number(byTask.hero_salaries.runs), 1);

      const samples = await pool.query(`
        SELECT minute, outcome,
               (sample->>'start_overdue_ms')::numeric AS start_overdue_ms,
               (sample->>'before_batch_ms')::numeric AS before_batch_ms,
               (sample->>'other_work_ms')::numeric AS other_work_ms,
               (sample->>'timer_lag_ms')::numeric AS timer_lag_ms,
               (sample->>'skipped_ticks')::int AS skipped_ticks,
               t.k AS slow_task_metric,
               (t.v)::numeric AS slow_task_ms
        FROM api_performance_stats
        CROSS JOIN LATERAL jsonb_array_elements(slow) AS s(sample)
        CROSS JOIN LATERAL jsonb_each_text(sample) AS t(k, v)
        WHERE minute >= now() - interval '1 hour' AND op = 'march_batch'
          AND metrics ? 'before_batch_ms' AND sample ? 'start_overdue_ms'
          AND t.k ~ '^task_.*_max_ms$'
        ORDER BY minute DESC, start_overdue_ms DESC, (t.v)::numeric DESC
        LIMIT 50`);
      assert.ok(samples.rows.some((row) =>
        Number(row.start_overdue_ms) >= 1000 && row.slow_task_metric === 'task_builds_max_ms'));
    });
  } finally {
    await pool.end();
    await db.drop();
  }
});
