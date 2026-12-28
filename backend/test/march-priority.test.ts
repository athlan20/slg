// AISLG-368：行军优先 / 有界连续结算候选与模拟调度模块测试。
// 单元部分不依赖数据库；集成部分需要 TEST_DATABASE_URL（临时集群），在其中新建独立库。
import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { MARCH_BATCH_LIMIT } from '../worker/src/march-schedule';
import { setSeasonResetting } from '../worker/src/season-busy';
import { runBoundedBatches, runCandidateMarchBatches } from '../worker/src/march-priority-candidate';
import {
  BASELINE_POLICY,
  BOUNDED_CONTINUOUS_POLICY,
  PRIORITY_CONTINUOUS_POLICY,
  PRIORITY_POLICY,
  simulateTick,
  type SimulatedTickInput,
} from '../worker/src/march-priority-sim';
import { createTempDatabase } from './season-test-db';

test('AISLG-368 有界连续结算：短批停止、满批上限、时间预算、换季停止、异常不追加', async () => {
  const short = await runBoundedBatches({
    maxBatchesPerTick: 4,
    timeBudgetMs: 500,
    runBatch: async () => 3,
  });
  assert.deepEqual(short, { batches: 1, settled: 3, stopReason: 'short-batch' });

  let fullCalls = 0;
  const full = await runBoundedBatches({
    maxBatchesPerTick: 3,
    timeBudgetMs: 60_000,
    runBatch: async () => {
      fullCalls += 1;
      return MARCH_BATCH_LIMIT;
    },
  });
  assert.deepEqual(full, { batches: 3, settled: 150, stopReason: 'max-batches' });
  assert.equal(fullCalls, 3);

  let clock = 0;
  const budgeted = await runBoundedBatches({
    maxBatchesPerTick: 5,
    timeBudgetMs: 100,
    now: () => clock,
    runBatch: async () => {
      clock += 60;
      return MARCH_BATCH_LIMIT;
    },
  });
  assert.deepEqual(budgeted, { batches: 2, settled: 100, stopReason: 'time-budget' });

  let stopCalls = 0;
  const season = await runBoundedBatches({
    maxBatchesPerTick: 4,
    timeBudgetMs: 500,
    shouldStop: () => true,
    runBatch: async () => {
      stopCalls += 1;
      return MARCH_BATCH_LIMIT;
    },
  });
  assert.deepEqual(season, { batches: 0, settled: 0, stopReason: 'season-reset' });
  assert.equal(stopCalls, 0);

  let errorCalls = 0;
  await assert.rejects(
    runBoundedBatches({
      maxBatchesPerTick: 4,
      timeBudgetMs: 500,
      runBatch: async () => {
        errorCalls += 1;
        if (errorCalls === 2) throw new Error('boom');
        return MARCH_BATCH_LIMIT;
      },
    }),
    /boom/,
  );
  assert.equal(errorCalls, 2, '第二批失败后不得再调用第三批');

  await assert.rejects(runBoundedBatches({ maxBatchesPerTick: 0, timeBudgetMs: 0, runBatch: async () => 0 }), RangeError);
  await assert.rejects(runBoundedBatches({ maxBatchesPerTick: 1, timeBudgetMs: -1, runBatch: async () => 0 }), RangeError);
});

test('AISLG-368 候选入口默认叠加换季屏障，换季中不启动任何批次', async () => {
  setSeasonResetting(true);
  try {
    const result = await runCandidateMarchBatches({} as pg.Pool, { maxBatchesPerTick: 4, timeBudgetMs: 500 });
    assert.deepEqual(result, { batches: 0, settled: 0, stopReason: 'season-reset' });
  } finally {
    setSeasonResetting(false);
  }
});

test('AISLG-368 模拟调度：先后顺序、延迟、时间预算、换季屏障与异常继续其他任务', async () => {
  const runWithClock = async (
    policy = PRIORITY_CONTINUOUS_POLICY,
    overrides: Partial<SimulatedTickInput> = {},
  ) => {
    let clock = 0;
    const order: string[] = [];
    const result = await simulateTick({
      policy,
      tickIndex: 0,
      tickStartMs: 10_000,
      marchDue: true,
      seasonBarrier: async () => {
        order.push('season');
        return 'idle';
      },
      otherTasks: [{
        name: 'builds',
        run: async () => {
          order.push('other');
          clock += 5;
        },
      }],
      runMarchBatch: async () => {
        order.push('march');
        clock += 30;
        return MARCH_BATCH_LIMIT;
      },
      realNow: () => clock,
      ...overrides,
    });
    return { result, order, clock };
  };

  const baseline = await runWithClock(BASELINE_POLICY);
  assert.deepEqual(baseline.order, ['season', 'other', 'march']);
  assert.deepEqual(baseline.result.batchEvents.map((e) => e.settled), [MARCH_BATCH_LIMIT]);
  assert.equal(baseline.result.otherTaskEvents[0].startOffsetMs, 0);
  assert.equal(baseline.result.tickDurationMs, 35);

  const priority = await runWithClock(PRIORITY_POLICY);
  assert.deepEqual(priority.order, ['season', 'march', 'other']);
  assert.equal(priority.result.batches, 1);
  assert.equal(priority.result.stopReason, 'max-batches');
  assert.equal(priority.result.otherTaskEvents[0].startOffsetMs, 30, '其他任务延迟一批行军耗时');

  let priorityCalls = 0;
  const priorityAgain = await runWithClock(PRIORITY_POLICY, {
    runMarchBatch: async () => {
      priorityCalls += 1;
      return MARCH_BATCH_LIMIT;
    },
  });
  assert.equal(priorityCalls, 1);
  assert.equal(priorityAgain.result.batches, 1);

  let budgetClock = 0;
  const budgetOrder: string[] = [];
  const budgeted = await simulateTick({
    policy: { ...PRIORITY_CONTINUOUS_POLICY, timeBudgetMs: 50 },
    tickIndex: 0,
    tickStartMs: 10_000,
    marchDue: true,
    seasonBarrier: async () => 'idle',
    otherTasks: [{
      name: 'builds',
      run: async () => {
        budgetOrder.push('other');
        budgetClock += 5;
      },
    }],
    runMarchBatch: async () => {
      budgetOrder.push('march');
      budgetClock += 30;
      return MARCH_BATCH_LIMIT;
    },
    realNow: () => budgetClock,
  });
  assert.deepEqual(budgetOrder, ['march', 'march', 'other']);
  assert.equal(budgeted.batches, 2, '30+30 到 60ms，超 50ms 预算后停止追加');
  assert.equal(budgeted.settled, 100);
  assert.equal(budgeted.stopReason, 'time-budget');
  assert.equal(budgeted.otherTaskEvents[0].startOffsetMs, 60);

  let resetCalls = 0;
  const resetClock = 0;
  const reset = await simulateTick({
    policy: PRIORITY_CONTINUOUS_POLICY,
    tickIndex: 0,
    tickStartMs: 10_000,
    marchDue: true,
    seasonBarrier: async () => 'reset',
    otherTasks: [{ name: 'builds', run: async () => { resetCalls += 1; } }],
    runMarchBatch: async () => { resetCalls += 1; return 1; },
    realNow: () => resetClock,
  });
  assert.equal(reset.seasonReset, true);
  assert.equal(resetCalls, 0, '换季屏障命中后本 tick 不再执行任何任务或行军');

  let errorClock = 0;
  let errorCalls = 0;
  let otherRanAfterError = false;
  const failed = await simulateTick({
    policy: PRIORITY_CONTINUOUS_POLICY,
    tickIndex: 0,
    tickStartMs: 10_000,
    marchDue: true,
    seasonBarrier: async () => 'idle',
    otherTasks: [{
      name: 'builds',
      run: async () => {
        otherRanAfterError = true;
        errorClock += 5;
      },
    }],
    runMarchBatch: async () => {
      errorCalls += 1;
      errorClock += 10;
      if (errorCalls === 2) throw new Error('settlement failed');
      return MARCH_BATCH_LIMIT;
    },
    realNow: () => errorClock,
  });
  assert.equal(errorCalls, 2, '异常后不再追加第三批');
  assert.match(String(failed.marchError), /settlement failed/);
  assert.equal(failed.attemptedBatches, 2);
  assert.equal(failed.batches, 1);
  assert.equal(failed.settled, MARCH_BATCH_LIMIT);
  assert.equal(failed.stopReason, 'error');
  assert.equal(otherRanAfterError, true, '行军失败不阻断本 tick 后续其他任务');
  assert.equal(BOUNDED_CONTINUOUS_POLICY.placement, 'after-others');
});

const url = process.env.TEST_DATABASE_URL;

test('AISLG-368 候选方案真实库：单批 <=50、不重复不漏、异常停止追加批、换季不越界', { skip: !url }, async () => {
  const db = await createTempDatabase(url!, 'march_priority');
  const pool = new pg.Pool({ connectionString: db.url });
  try {
    await ensureSchema(pool);
    const city = (await pool.query(
      `WITH a AS (INSERT INTO accounts(username,password_hash) VALUES ('mp','x') RETURNING id)
       INSERT INTO cities(account_id,name,x,y,gold,wood,food)
       SELECT id,'city',100,100,0,0,0 FROM a RETURNING id, account_id`,
    )).rows[0] as { id: string; account_id: string };
    const addCaravans = async (count: number, arriveOffsetSeconds: number, fail = false) => {
      await pool.query(
        `INSERT INTO marches(account_id,from_city_id,x,y,troops,purpose,status,initiator,started_at,arrive_at,to_city_id,cargo)
         SELECT $1,$2,100,100,'{}'::jsonb,'caravan','marching','player',
           now()-interval '10 seconds',now()-($3::text || ' seconds')::interval,$2,
           $4::jsonb
         FROM generate_series(1,$5::int)`,
        [city.account_id, city.id, arriveOffsetSeconds, fail ? '{"wood":1,"eval_fail":true}' : '{"wood":1}', count],
      );
    };
    const wood = async (): Promise<number> => Number((await pool.query(`SELECT wood FROM cities WHERE id=$1`, [city.id])).rows[0].wood);
    const counts = async () => (await pool.query(
      `SELECT count(*) FILTER (WHERE status='completed')::int AS completed,
              count(*) FILTER (WHERE status='marching')::int AS marching FROM marches`,
    )).rows[0] as { completed: number; marching: number };

    // 120 队：先限 2 批 = 100 队，余 20 队下一轮补完；每批都走真实 processDueMarches。
    await addCaravans(120, 1);
    const first = await runCandidateMarchBatches(pool, { maxBatchesPerTick: 2, timeBudgetMs: 60_000 });
    assert.deepEqual(first, { batches: 2, settled: 100, stopReason: 'max-batches' });
    assert.deepEqual(await counts(), { completed: 100, marching: 20 });
    assert.equal(await wood(), 100);
    const second = await runCandidateMarchBatches(pool, { maxBatchesPerTick: 4, timeBudgetMs: 60_000 });
    assert.deepEqual(second, { batches: 1, settled: 20, stopReason: 'short-batch' });
    assert.deepEqual(await counts(), { completed: 120, marching: 0 });
    assert.equal(await wood(), 120);
    const idle = await runCandidateMarchBatches(pool, { maxBatchesPerTick: 4, timeBudgetMs: 60_000 });
    assert.deepEqual(idle, { batches: 1, settled: 0, stopReason: 'short-batch' });
    assert.equal(await wood(), 120, '重复调用不重复入账');

    // 返程路径同样只结算一次：5 队返程带 1 木 + 1 民夫。
    await pool.query(
      `INSERT INTO marches(account_id,from_city_id,x,y,troops,purpose,status,initiator,started_at,arrive_at,cargo)
       SELECT $1,$2,100,100,'{"militia":1}'::jsonb,'return','marching','player',now()-interval '2 seconds',now()-interval '1 second','{"wood":1}'::jsonb
       FROM generate_series(1,5)`,
      [city.account_id, city.id],
    );
    const returns = await runCandidateMarchBatches(pool, { maxBatchesPerTick: 4, timeBudgetMs: 60_000 });
    assert.deepEqual(returns, { batches: 1, settled: 5, stopReason: 'short-batch' });
    const afterReturn = (await pool.query(
      `SELECT c.wood, a.count AS troops,
         (SELECT count(*)::int FROM events WHERE type='march_completed') AS events
       FROM cities c JOIN city_army a ON a.city_id=c.id
       WHERE c.id=$1 AND a.troop='militia'`,
      [city.id],
    )).rows[0] as { wood: number; troops: number; events: number };
    assert.deepEqual(afterReturn, { wood: 125, troops: 5, events: 5 });
    assert.equal((await runCandidateMarchBatches(pool, { maxBatchesPerTick: 4, timeBudgetMs: 60_000 })).settled, 0);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM events WHERE type='march_completed'`)).rows[0].n, 5);

    // 异常：第 51 队触发约束失败，第一批已提交、第二批整批回滚且不追加第三批；修复后补完且不重复入账。
    await pool.query('DELETE FROM marches');
    await pool.query(`ALTER TABLE marches ADD CONSTRAINT eval_fail CHECK (NOT (status='completed' AND cargo->>'eval_fail'='true'))`);
    await addCaravans(50, 3);
    await addCaravans(1, 2, true);
    await addCaravans(9, 1);
    const woodBefore = await wood();
    await assert.rejects(
      runCandidateMarchBatches(pool, { maxBatchesPerTick: 4, timeBudgetMs: 60_000 }),
      (err: { code?: string }) => err.code === '23514',
    );
    assert.deepEqual(await counts(), { completed: 50, marching: 10 });
    assert.equal(await wood(), woodBefore + 50);
    await pool.query('ALTER TABLE marches DROP CONSTRAINT eval_fail');
    const recovered = await runCandidateMarchBatches(pool, { maxBatchesPerTick: 4, timeBudgetMs: 60_000 });
    assert.deepEqual(recovered, { batches: 1, settled: 10, stopReason: 'short-batch' });
    assert.deepEqual(await counts(), { completed: 60, marching: 0 });
    assert.equal(await wood(), woodBefore + 60, '失败批次无部分入账，重试后恰好 60');
  } finally {
    await pool.end();
    await db.drop();
  }
});
