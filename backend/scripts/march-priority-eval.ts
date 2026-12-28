// AISLG-368：在独立临时 PostgreSQL 上对照现行调度、优先行军、积压有界连续结算与组合方案。
// 真实调用 processDueMarches / processDueBuilds / probeDueWork；模拟调度模块只决定 tick 内顺序
// 与满批后追加批次的批数/时间预算，不修改线上 Worker 入口与默认路径。
// 运行（不要读 .env）：cd backend && TEST_DATABASE_URL=postgresql://slg@127.0.0.1:17368/slg \
//   npx tsx scripts/march-priority-eval.ts
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { processDueBuilds } from '../worker/src/queue-tick';
import { processDueMarches } from '../worker/src/world-tick';
import { probeDueWork } from '../worker/src/due-probe';
import {
  EVAL_POLICIES,
  simulateTick,
  type BatchCompletion,
  type MarchPriorityPolicy,
  type SimulatedTickResult,
} from '../worker/src/march-priority-sim';
import { createTempDatabase } from '../test/season-test-db';

interface Options {
  tickMs: number;
  maxBatches: number;
  budgetMs: number;
  otherBuilds: number;
}

interface Scenario {
  name: string;
  arrivalTicks: number;
  waveCount: (tick: number) => number;
  maxTicks: number;
}

interface City {
  id: string;
  account_id: string;
}

interface RunMetrics {
  scenario: string;
  policy: string;
  total: number;
  ticks: number;
  makespanMs: number;
  throughput: number;
  overdueP50: number;
  overdueP95: number;
  overdueMax: number;
  over5s: number;
  over10s: number;
  otherP95: number;
  otherMax: number;
  batches: number;
  maxBatchMs: number;
  verified: boolean;
}

const { values } = parseArgs({
  options: {
    'tick-ms': { type: 'string', default: '1000' },
    'max-batches': { type: 'string', default: '4' },
    'budget-ms': { type: 'string', default: '500' },
    'other-builds': { type: 'string', default: '10' },
  },
});
const options: Options = {
  tickMs: Number(values['tick-ms']),
  maxBatches: Number(values['max-batches']),
  budgetMs: Number(values['budget-ms']),
  otherBuilds: Number(values['other-builds']),
};
assert.ok(Number.isFinite(options.tickMs) && options.tickMs > 0, '--tick-ms 须为正数');
assert.ok(Number.isInteger(options.maxBatches) && options.maxBatches >= 1, '--max-batches 须为正整数');
assert.ok(Number.isFinite(options.budgetMs) && options.budgetMs >= 0, '--budget-ms 须为非负数');
assert.ok(Number.isInteger(options.otherBuilds) && options.otherBuilds >= 0, '--other-builds 须为非负整数');

const rawBaseUrl = process.env.MARCH_EVAL_DATABASE_URL ?? process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!rawBaseUrl) {
  throw new Error('需要 MARCH_EVAL_DATABASE_URL / TEST_DATABASE_URL / DATABASE_URL 指向本机临时 PostgreSQL');
}
const baseUrl: string = rawBaseUrl;
const parsedBase = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '::1'].includes(parsedBase.hostname)) {
  throw new Error(`仅接受本机临时 PostgreSQL（当前主机 ${parsedBase.hostname}），拒绝连接共享或远端库`);
}

const policies: MarchPriorityPolicy[] = EVAL_POLICIES.map((policy) => (
  policy.maxBatchesPerTick === 1
    ? policy
    : { ...policy, maxBatchesPerTick: options.maxBatches, timeBudgetMs: options.budgetMs }
));

const scenarios: Scenario[] = [
  {
    name: '常规',
    arrivalTicks: 3,
    waveCount: () => 30,
    maxTicks: 8,
  },
  {
    name: '突发积压',
    arrivalTicks: 1,
    waveCount: () => 400,
    maxTicks: 20,
  },
  {
    name: '持续到期',
    arrivalTicks: 6,
    waveCount: () => 70,
    maxTicks: 20,
  },
];

const round1 = (value: number): number => Math.round(value * 10) / 10;
const percentile = (values: number[], q: number): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
};

async function resetFixture(pool: pg.Pool, cityId: string): Promise<void> {
  await pool.query('DELETE FROM march_eval_meta');
  await pool.query('DELETE FROM events');
  await pool.query('DELETE FROM builds');
  await pool.query('DELETE FROM city_buildings');
  await pool.query('DELETE FROM city_army');
  await pool.query('DELETE FROM marches');
  await pool.query(
    'UPDATE cities SET gold=0, wood=0, food=0, stone=0, iron=0, settled_at=now() WHERE id=$1',
    [cityId],
  );
}

async function insertCaravans(
  pool: pg.Pool,
  city: City,
  count: number,
  virtualArriveMs: number,
  actualArrive?: Date,
  fail = false,
): Promise<void> {
  if (count <= 0) return;
  const actual = actualArrive ?? new Date(Date.now() - 1);
  const cargo = fail ? '{"wood":1,"eval_fail":true}' : '{"wood":1}';
  await pool.query(
    `WITH ins AS (
       INSERT INTO marches(account_id,from_city_id,x,y,troops,purpose,status,initiator,started_at,arrive_at,to_city_id,cargo)
       SELECT $1,$2,100,100,'{}'::jsonb,'caravan','marching','player',
         $3::timestamptz - interval '1 second',$3,$2,$5::jsonb
       FROM generate_series(1,$4::int)
       RETURNING id
     ), meta AS (
       INSERT INTO march_eval_meta(march_id, virtual_arrive_at)
       SELECT id, to_timestamp($6::double precision / 1000) FROM ins
     )
     SELECT count(*)::int AS n FROM ins`,
    [city.account_id, city.id, actual, count, cargo, virtualArriveMs],
  );
}

async function insertDueBuilds(pool: pg.Pool, city: City, count: number): Promise<void> {
  if (count <= 0) return;
  await pool.query(
    `INSERT INTO builds(account_id,city_id,kind,status,level,initiator,due_at)
     SELECT $1,$2,'farm','building',1,'player',now()-interval '1 second'
     FROM generate_series(1,$3::int)`,
    [city.account_id, city.id, count],
  );
}

async function runScenario(
  pool: pg.Pool,
  city: City,
  scenario: Scenario,
  policy: MarchPriorityPolicy,
): Promise<RunMetrics> {
  await resetFixture(pool, city.id);
  const scenarioStart = Date.now();
  const settledIds = new Set<string>();
  const settledAtMs = new Map<string, number>();
  const batchEvents: BatchCompletion[] = [];
  const otherLatencies: number[] = [];
  let inserted = 0;
  let ticksRun = 0;
  let pending = 0;

  for (let tick = 0; tick < scenario.maxTicks; tick += 1) {
    const tickStartMs = scenarioStart + tick * options.tickMs;
    if (tick < scenario.arrivalTicks) {
      const wave = scenario.waveCount(tick);
      await insertCaravans(pool, city, wave, tickStartMs);
      inserted += wave;
    }
    await insertDueBuilds(pool, city, options.otherBuilds);
    const due = await probeDueWork(pool);
    const result = await simulateTick({
      policy,
      tickIndex: tick,
      tickStartMs,
      marchDue: due.marches,
      seasonBarrier: async () => 'idle',
      otherTasks: [{
        name: 'builds',
        run: async () => {
          await processDueBuilds(pool);
        },
      }],
      runMarchBatch: () => processDueMarches(pool),
      onBatchComplete: async (event) => {
        const rows = await pool.query(`SELECT id FROM marches WHERE status <> 'marching'`);
        for (const row of rows.rows as Array<{ id: string }>) {
          if (!settledIds.has(row.id)) {
            settledIds.add(row.id);
            settledAtMs.set(row.id, event.virtualCompletedMs);
          }
        }
      },
    });
    assert.equal(result.marchError, undefined, `${scenario.name}/${policy.name} tick ${tick} 出现行军异常`);
    batchEvents.push(...result.batchEvents);
    for (const item of result.otherTaskEvents) otherLatencies.push(item.startOffsetMs);
    ticksRun = tick + 1;
    pending = Number((await pool.query(`SELECT count(*)::int AS n FROM marches WHERE status='marching'`)).rows[0].n);
    if (ticksRun >= scenario.arrivalTicks && pending === 0) break;
  }

  const rows = (await pool.query(
    `SELECT m.id, m.status, m.resolved_at, meta.virtual_arrive_at
     FROM marches m JOIN march_eval_meta meta ON meta.march_id = m.id`,
  )).rows as Array<{ id: string; status: string; resolved_at: Date | null; virtual_arrive_at: Date }>;
  const completed = rows.filter((row) => row.status === 'completed' && row.resolved_at !== null).length;
  const wood = Number((await pool.query('SELECT wood FROM cities WHERE id=$1', [city.id])).rows[0].wood);
  const overdue: number[] = [];
  for (const row of rows) {
    const settledAt = settledAtMs.get(row.id);
    if (settledAt === undefined) continue;
    overdue.push(Math.max(0, settledAt - row.virtual_arrive_at.getTime()));
  }
  const verified = rows.length === inserted && completed === inserted && pending === 0
    && settledIds.size === inserted && wood === inserted && overdue.length === inserted;
  assert.ok(verified, `${scenario.name}/${policy.name} 校验失败: rows=${rows.length} completed=${completed} pending=${pending} wood=${wood} inserted=${inserted}`);
  const makespanMs = overdue.length > 0
    ? Math.max(...[...settledAtMs.values()]) - scenarioStart
    : 0;
  return {
    scenario: scenario.name,
    policy: policy.name,
    total: inserted,
    ticks: ticksRun,
    makespanMs,
    throughput: makespanMs > 0 ? inserted / (makespanMs / 1000) : 0,
    overdueP50: percentile(overdue, 0.5),
    overdueP95: percentile(overdue, 0.95),
    overdueMax: overdue.length ? Math.max(...overdue) : 0,
    over5s: overdue.filter((value) => value > 5000).length,
    over10s: overdue.filter((value) => value > 10_000).length,
    otherP95: percentile(otherLatencies, 0.95),
    otherMax: otherLatencies.length ? Math.max(...otherLatencies) : 0,
    batches: batchEvents.length,
    maxBatchMs: batchEvents.length ? Math.max(...batchEvents.map((event) => event.durationMs)) : 0,
    verified,
  };
}

interface AnomalyResult {
  attemptedBeforeError: number;
  batchesBeforeError: number;
  settledBeforeError: number;
  pendingAfterError: number;
  woodAfterError: number;
  otherTaskRanAfterError: boolean;
  recoveryBatches: number;
  recoveredTotal: number;
  woodTotal: number;
}

async function runAnomaly(pool: pg.Pool, city: City): Promise<AnomalyResult> {
  await resetFixture(pool, city.id);
  await pool.query(
    `ALTER TABLE marches ADD CONSTRAINT eval_fail
     CHECK (NOT (status='completed' AND cargo->>'eval_fail'='true'))`,
  );
  try {
    const scenarioStart = Date.now();
    await insertCaravans(pool, city, 50, scenarioStart - 3000, new Date(Date.now() - 3000));
    await insertCaravans(pool, city, 1, scenarioStart - 2000, new Date(Date.now() - 2000), true);
    await insertCaravans(pool, city, 129, scenarioStart - 1000, new Date(Date.now() - 1000));
    await insertDueBuilds(pool, city, options.otherBuilds);
    const due = await probeDueWork(pool);
    const result: SimulatedTickResult = await simulateTick({
      policy: policies[policies.length - 1],
      tickIndex: 0,
      tickStartMs: scenarioStart,
      marchDue: due.marches,
      seasonBarrier: async () => 'idle',
      otherTasks: [{
        name: 'builds',
        run: async () => {
          await processDueBuilds(pool);
        },
      }],
      runMarchBatch: () => processDueMarches(pool),
    });
    assert.ok(result.marchError, '异常场景应捕获行军错误');
    assert.equal(result.attemptedBatches, 2, '失败后不得追加第三批');
    assert.equal(result.batches, 1);
    assert.equal(result.settled, 50);
    assert.equal(result.otherTaskEvents.length, 1, '行军异常后其他任务仍应执行');
    const pendingAfterError = Number(
      (await pool.query(`SELECT count(*)::int AS n FROM marches WHERE status='marching'`)).rows[0].n,
    );
    const woodAfterError = Number((await pool.query('SELECT wood FROM cities WHERE id=$1', [city.id])).rows[0].wood);
    assert.equal(pendingAfterError, 130);
    assert.equal(woodAfterError, 50);

    await pool.query('ALTER TABLE marches DROP CONSTRAINT eval_fail');
    let recoveryBatches = 0;
    let pending = pendingAfterError;
    for (let tick = 1; tick <= 10 && pending > 0; tick += 1) {
      const nextDue = await probeDueWork(pool);
      const next = await simulateTick({
        policy: policies[policies.length - 1],
        tickIndex: tick,
        tickStartMs: scenarioStart + tick * options.tickMs,
        marchDue: nextDue.marches,
        seasonBarrier: async () => 'idle',
        otherTasks: [],
        runMarchBatch: () => processDueMarches(pool),
      });
      assert.equal(next.marchError, undefined);
      recoveryBatches += next.batches;
      pending = Number((await pool.query(`SELECT count(*)::int AS n FROM marches WHERE status='marching'`)).rows[0].n);
    }
    const total = Number((await pool.query(`SELECT count(*)::int AS n FROM marches WHERE status='completed'`)).rows[0].n);
    const woodTotal = Number((await pool.query('SELECT wood FROM cities WHERE id=$1', [city.id])).rows[0].wood);
    assert.equal(pending, 0);
    assert.equal(total, 180);
    assert.equal(woodTotal, 180, '异常回滚 + 恢复后不得重复或漏入账');
    return {
      attemptedBeforeError: result.attemptedBatches,
      batchesBeforeError: result.batches,
      settledBeforeError: result.settled,
      pendingAfterError,
      woodAfterError,
      otherTaskRanAfterError: result.otherTaskEvents.length > 0,
      recoveryBatches,
      recoveredTotal: total,
      woodTotal,
    };
  } finally {
    await pool.query('ALTER TABLE marches DROP CONSTRAINT IF EXISTS eval_fail').catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const temp = await createTempDatabase(baseUrl, 'march_eval');
  const pool = new pg.Pool({ connectionString: temp.url, max: 4 });
  try {
    await ensureSchema(pool);
    await pool.query(
      `CREATE TABLE IF NOT EXISTS march_eval_meta (
         march_id uuid PRIMARY KEY REFERENCES marches(id) ON DELETE CASCADE,
         virtual_arrive_at timestamptz NOT NULL
       )`,
    );
    const city = (await pool.query(
      `WITH a AS (INSERT INTO accounts(username,password_hash) VALUES ('eval','x') RETURNING id)
       INSERT INTO cities(account_id,name,x,y,gold,wood,food)
       SELECT id,'eval-city',100,100,0,0,0 FROM a RETURNING id, account_id`,
    )).rows[0] as City;
    const safeUrl = `${parsedBase.hostname}:${parsedBase.port || '5432'}${new URL(temp.url).pathname}`;
    console.log('AISLG-368 行军调度对照实验（真实临时 PostgreSQL + 现有 processDueMarches）');
    console.log(`数据库: ${safeUrl}`);
    console.log(
      `配置: tick=${options.tickMs}ms, 候选上限=${options.maxBatches} 批 / 追加预算=${options.budgetMs}ms, ` +
      `其他任务每 tick 到期建造=${options.otherBuilds} 条（批次大小沿用线上 50 队）`,
    );
    console.log('');
    console.log('| 场景 | 方案 | 结算数 | 完成tick | 吞吐(队/s) | 逾期P50(ms) | 逾期P95(ms) | 逾期最大(ms) | >5s | >10s | 其他任务延迟P95(ms) | 其他任务最大延迟(ms) | 批次数 | 单批最大耗时(ms) | 校验 |');
    console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
    for (const scenario of scenarios) {
      for (const policy of policies) {
        const metrics = await runScenario(pool, city, scenario, policy);
        console.log(
          `| ${metrics.scenario} | ${metrics.policy} | ${metrics.total} | ${metrics.ticks} | ` +
          `${round1(metrics.throughput)} | ${round1(metrics.overdueP50)} | ${round1(metrics.overdueP95)} | ` +
          `${round1(metrics.overdueMax)} | ${metrics.over5s} | ${metrics.over10s} | ` +
          `${round1(metrics.otherP95)} | ${round1(metrics.otherMax)} | ${metrics.batches} | ` +
          `${round1(metrics.maxBatchMs)} | ${metrics.verified ? '通过' : '失败'} |`,
        );
      }
    }
    const anomaly = await runAnomaly(pool, city);
    console.log('');
    console.log(
      `异常场景（约束使第二批失败）: 尝试批次=${anomaly.attemptedBeforeError}, 成功批次=${anomaly.batchesBeforeError}, ` +
      `已结算=${anomaly.settledBeforeError}, 失败后待结算=${anomaly.pendingAfterError}, ` +
      `失败后资源=${anomaly.woodAfterError}, 其他任务仍执行=${anomaly.otherTaskRanAfterError ? '是' : '否'}; ` +
      `解除异常后恢复批次=${anomaly.recoveryBatches}, 总完成=${anomaly.recoveredTotal}, 总资源=${anomaly.woodTotal}（无重复/漏结算）`,
    );
  } finally {
    await pool.end();
    await temp.drop();
  }
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
