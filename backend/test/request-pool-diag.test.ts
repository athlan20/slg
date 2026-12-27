import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { instrumentPool, traceRequest } from '../api/src/request-timing';
import { readPoolOf } from '../api/src/pool-config';
import { Op } from '../common/src/protocol';
import { buffer } from '../common/src/perf';
import { captureConsole, withEnv } from './diag-capture';

const trace = <T>(op: number, pool: pg.Pool, run: () => Promise<T>) =>
  traceRequest(op, 'agent', null, pool, run);

test('共用池的读请求只归入写池，慢样本与分钟计数一致，关闭诊断不采集', async () => {
  const pool = instrumentPool({ connect: async () => ({ release() {} }) } as unknown as pg.Pool);
  const read = instrumentPool(readPoolOf({ pool }));
  const run = () => trace(Op.GET_TILES, pool, async () => {
    (await read.connect()).release();
    (await pool.connect()).release();
  });
  await withEnv({ DIAG_LOG: '0' }, run);
  assert.deepEqual(buffer.drain(), []);
  await withEnv({ SLOW_REQ_MS: '0' }, async () => {
    const logs = await captureConsole(async () => { await run(); });
    assert.match(logs.join(' '), /read_checkouts=0 .*write_checkouts=2 /);
  });
  const [row] = buffer.drain();
  assert.equal(row.op, 'tiles_summary');
  assert.equal(row.metrics.checkouts.sum, 2);
  assert.equal(row.metrics.write_checkouts.sum, 2);
  assert.equal(row.metrics.read_checkouts.sum, 0);
  assert.equal(row.slow[0].write_checkouts, 2);
  assert.equal(row.slow[0].read_pool_ms, 0);
});

test('并发请求分别借读写池，超时归入对应池，回调与 Promise 不串账', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const make = () => instrumentPool(new pg.Pool({
    connectionString: process.env.TEST_DATABASE_URL, max: 1, connectionTimeoutMillis: 250,
  }));
  const pool = make();
  const read = make();
  const held = [];
  try {
    held.push(await pool.connect());
    held.push(await read.connect());
    await withEnv({ SLOW_REQ_MS: '0' }, async () => {
      await captureConsole(async () => {
        await Promise.all([
          assert.rejects(trace(Op.MARCH, pool, () => pool.connect()), /timeout/i),
          assert.rejects(trace(Op.SCOUT, pool, () => read.query('SELECT 1')), /timeout/i),
        ]);
      });
    });
    const rows = buffer.drain();
    assert.equal(rows.length, 2);
    for (const [op, side, other] of [['march', 'write', 'read'], ['scout', 'read', 'write']]) {
      const row = rows.find(r => r.op === op)!;
      assert.equal(row.outcome, 'error');
      assert.equal(row.metrics.checkouts.sum, 1);
      assert.equal(row.metrics[`${side}_checkouts`].sum, 1);
      assert.equal(row.metrics[`${side}_checkout_failures`].sum, 1);
      assert.equal(row.metrics[`${other}_checkout_failures`].sum, 0);
      assert.ok(row.metrics[`${side}_pool_ms`].sum >= 200);
      assert.equal(row.metrics.pool_ms.sum, row.metrics[`${side}_pool_ms`].sum);
      assert.equal(row.slow[0][`${side}_checkout_failures`], 1);
      assert.equal(row.slow[0][`${other}_pool_ms`], 0);
    }
    for (const client of held.splice(0)) client.release();
    await trace(Op.MARCH, pool, async () => {
      await read.query('SELECT 1');
      (await pool.connect()).release();
    });
    const [{ metrics }] = buffer.drain();
    assert.equal(metrics.checkouts.sum, 2);
    assert.equal(metrics.read_checkouts.sum, 1);
    assert.equal(metrics.write_checkouts.sum, 1);
    assert.equal(metrics.read_checkout_failures.sum + metrics.write_checkout_failures.sum, 0);
  } finally {
    for (const client of held) client.release();
    await Promise.all([pool.end(), read.end()]);
  }
});
