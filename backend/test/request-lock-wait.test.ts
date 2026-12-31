// 真实 PostgreSQL 行锁竞争（AISLG-327）：需要 TEST_DATABASE_URL 指向临时集群（会新建并删除独立库），
// 否则跳过。另一个事务先 FOR UPDATE 锁住行，请求执行 UPDATE 阻塞，锁等待采样应把慢请求归因为 lock。

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { Op } from '../common/src/protocol';
import { buffer } from '../common/src/perf';
import { createTempDatabase } from './season-test-db';
import {
  startRequestDbSampling,
  instrumentPool,
  noteResponse,
  requestTiming,
  runTimed,
} from '../api/src/request-timing';
import { captureConsole, withEnv } from './diag-capture';

const baseUrl = process.env.TEST_DATABASE_URL;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function parseFields(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of line.split(/\s+/)) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return out;
}

describe('真实数据库锁等待（需 TEST_DATABASE_URL）', { skip: baseUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  test('行锁竞争：慢请求标明 attribution=lock 且 lock_p95 计入等待', async () => {
    const db = await createTempDatabase(baseUrl as string, 'lockwait');
    const setup = new pg.Client({ connectionString: db.url });
    await setup.connect();
    await setup.query('CREATE TABLE lock_items (id int PRIMARY KEY, v int NOT NULL)');
    await setup.query('INSERT INTO lock_items (id, v) VALUES (1, 0)');
    await setup.end();

    const blocker = new pg.Client({ connectionString: db.url, application_name: 'slg-worker' });
    await blocker.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT * FROM lock_items WHERE id = 1 FOR UPDATE');

    const pool = new pg.Pool({ connectionString: db.url, max: 2, application_name: 'test-lock-wait' });
    instrumentPool(pool);
    const sampler = startRequestDbSampling({
      name: 'test-lock-wait',
      intervalMs: 30,
      connectionString: db.url,
      startTimer: false,
    });
    let ticker: NodeJS.Timeout | undefined;
    try {
      requestTiming.drainRows();
      let lines: string[] = [];
      await withEnv({ SLOW_REQ_MS: '50' }, async () => {
        lines = await captureConsole(async () => {
          const req = runTimed(
            Op.MARCH,
            'acc-real-lock',
            pool,
            async () => {
              const client = await pool.connect();
              try {
                await client.query('UPDATE lock_items SET v = v + 1 WHERE id = 1');
              } finally {
                client.release();
              }
              noteResponse({ ok: true });
            },
            'agent',
          );
          ticker = setInterval(() => {
            void sampler.tick();
          }, 30);
          await sleep(250);
          await blocker.query('ROLLBACK');
          await req;
        });
      });
      const line = lines.find((l) => l.includes('[slow-req]')) ?? '';
      assert.match(line, /op=32 account=acc-real-lock role=agent /);
      assert.match(line, /lock_wait_src=sampled /);
      assert.match(line, /attribution=lock/);
      const lockMs = Number(/lock_wait_ms=(\d+)/.exec(line)?.[1] ?? '0');
      assert.ok(lockMs >= 50, `lock_wait_ms=${lockMs} line=${line}`);
      const row = parseFields(requestTiming.drainRows()[0] ?? '');
      assert.equal(row.role, 'agent');
      assert.equal(row.ok, '1');
      assert.ok(Number(row.lock_p95) >= 50, `lock_p95=${row.lock_p95}`);
      assert.equal(row.unattributed, '0');
      const stats = buffer.drain().find(entry => entry.op === 'march');
      assert.ok(stats && stats.metrics.db_observed_lock_ticks.sum > 0);
      assert.equal(stats.metrics.db_observed_lock_ticks.sum, stats.metrics.db_blocked_by_worker_ticks.sum);
      const [sample] = stats.slow;
      assert.ok(sample.started_at_ms <= sample.finished_at_ms);
      assert.ok(!('started_at_ms' in stats.metrics));
      assert.ok(!JSON.stringify(stats).includes('acc-real-lock'));
    } finally {
      if (ticker) clearInterval(ticker);
      sampler.stop();
      await blocker.end().catch(() => undefined);
      await pool.end();
      await db.drop();
    }
  });
});
