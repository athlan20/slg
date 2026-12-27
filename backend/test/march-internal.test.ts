import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buffer, tracePerf, addMetric } from '../common/src/perf';
import { PERF_SCHEMA, startPerfReporter } from '../common/src/perf-db';
import { ensureSchema } from '../common/src/db';
import { Op } from '../common/src/protocol';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import type { ConnInfo } from '../api/src/connections';
import { marchStage, reportRouteException } from '../api/src/march-diagnostics';
import { captureConsole, withEnv } from './diag-capture';
import { createTempDatabase } from './season-test-db';

test('AISLG-360 快速失败与慢请求独立限额，关闭诊断不采集，异常内容不进入样本', async () => {
  const run = (i: number) => tracePerf('march', 'agent', async () => {
    marchStage('target');
    await Promise.resolve();
    reportRouteException(Op.MARCH, i % 2 ? new Error('private-message') : 'private-input');
    addMetric('error_internal', 1);
  });
  const logs = await captureConsole(async () => {
    await withEnv({ DIAG_LOG: '0' }, () => run(0));
    assert.deepEqual(buffer.drain(), []);
    await withEnv({ DIAG_LOG: '1', SLOW_REQ_MS: '0' }, async () => {
      await Promise.all(Array.from({ length: 12 }, (_, i) => run(i)));
    });
  });
  const rows = buffer.drain();
  assert.doesNotMatch(JSON.stringify([logs, rows]), /private-/);
  for (const r of rows) {
    assert.equal(r.metrics.internal_stage_target.sum, r.n);
    assert.equal(r.slow.length, Math.min(5, r.n));
    assert.equal(r.internal_samples.length, Math.min(5, r.n));
  }
  for (const tag of ['unknown','application']) {
    assert.equal(rows.reduce((n, r) => n + (r.metrics['internal_reason_' + tag]?.sum ?? 0), 0), 6);
  }
});

test('AISLG-360 升级旧表并落库，真实出征、侦察分别识别无城、坐标缺失和数据库异常',
  { skip: !process.env.TEST_DATABASE_URL }, async () => {
    const tmp = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'internal');
    const pool = new pg.Pool({ connectionString: tmp.url });
    try {
      await ensureSchema(pool);
      await pool.query(`CREATE TABLE api_performance_stats (
        minute timestamptz,op text,role text,outcome text,n int,metrics jsonb,slow jsonb);
        INSERT INTO api_performance_stats VALUES(now(),'old','agent','ok',1,'{}','[]')`);
      await pool.query(PERF_SCHEMA);
      const accountId = (await pool.query("INSERT INTO accounts(username,password_hash) VALUES ('test','x') RETURNING id")).rows[0].id;
      const errors: string[] = [];
      const ctx = { pool, registry: { send: (_: unknown, f: { error: {code: string} }) => errors.push(f.error.code) } } as unknown as HandlerContext;
      const send = (op: number) => handleMessage(ctx, { accountId, role: 'player' } as ConnInfo,
        JSON.stringify({ op, seq: 1, data: { x: 301, y: 300, count: 1, troops: { militia: 1 } } }));
      await withEnv({ DIAG_LOG: '1', SLOW_REQ_MS: '60000' }, async () => {
        await send(Op.MARCH);
        await pool.query("INSERT INTO cities(account_id,name,gold,wood,food) VALUES($1,'home',100,100,100)", [accountId]);
        await send(Op.SCOUT);
        await pool.query('ALTER TABLE cities RENAME COLUMN move_lock_until TO private_field');
        const logs = await captureConsole(() => send(Op.MARCH));
        assert.doesNotMatch(logs.join(' '), /move_lock_until|private_field/);
        await startPerfReporter(pool)();
      });
      assert.deepEqual(errors, ['INTERNAL','INTERNAL','INTERNAL']);
      const { rows } = await pool.query('SELECT * FROM api_performance_stats');
      assert.equal(rows.find(r => r.op === 'old').internal_samples, null);
      const reports = rows.filter(r => r.outcome === 'error');
      const samples = reports.flatMap(r => r.internal_samples);
      assert.equal(samples.length, 3);
      assert.ok(reports.every(r => r.slow.length === 0 && r.n === r.metrics.error_internal.sum));
      assert.ok(samples.some(s => s.internal_reason_city_missing && s.internal_stage_city));
      assert.ok(samples.some(s => s.internal_reason_coordinates_missing && s.internal_stage_city));
      assert.ok(samples.some(s => s.internal_reason_database && s.internal_stage_city));
      assert.ok(!JSON.stringify(rows).includes(accountId));
      assert.doesNotMatch(JSON.stringify(rows), /move_lock_until|private_field|militia/);
    } finally {
      await pool.end();
      await tmp.drop();
    }
  });
