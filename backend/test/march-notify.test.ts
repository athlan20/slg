import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ensureSchema, NOTIFY_CHANNEL } from '../common/src/db';
import { buffer } from '../common/src/perf';
import type { MovingTargetRow } from '../common/src/moving-target-db';
import { runMarchBatch } from '../worker/src/march-batch';
import { createTempDatabase } from './season-test-db';

const url = process.env.TEST_DATABASE_URL;
type Arrival = Parameters<typeof runMarchBatch>[1];

test('AISLG-357 行军结算提交后通知', { skip: !url }, async t => {
  const db = await createTempDatabase(url!, 'march_notify');
  const listener = new pg.Client({ connectionString: db.url });
  const previous = process.env.DIAG_LOG;
  process.env.DIAG_LOG = '1';
  const received: string[] = [];
  try {
    await listener.connect();
    const setup = new pg.Pool({ connectionString: db.url });
    try {
      await ensureSchema(setup);
    } finally {
      await setup.end();
    }
    await listener.query("INSERT INTO accounts(username,password_hash) VALUES ('sender','x')");
    await listener.query(`INSERT INTO cities(account_id,name,gold,wood,food,x,y)
      SELECT id,'city',1000,1000,1000,300,300 FROM accounts WHERE username='sender'`);
    const enqueue = async () => {
      await listener.query(`INSERT INTO marches(account_id,from_city_id,x,y,troops,purpose,status,initiator,started_at,arrive_at)
        SELECT account_id,id,301,300,'{"militia":1}','scout','marching','player',now()-interval '2 seconds',now()-interval '1 second'
        FROM cities WHERE name='city'`);
    };
    await listener.query('LISTEN ' + NOTIFY_CHANNEL);
    listener.on('notification', msg => {
      const p = JSON.parse(msg.payload!);
      received.push(p.reason === 'moving_target' ? p.data.reason : p.reason);
    });
    // 在同一监听连接上发下一条查询，确保此前已提交的通知已被读取。
    const notifications = async () => {
      await listener.query('SELECT 1');
      return received.splice(0);
    };
    const row: MovingTargetRow = {
      id: 'target', kind: 'caravan', level: 1, status: 'expired', route: [[300, 300]],
      started_at: new Date(0), ends_at: new Date(1000), garrison: {}, stock: {},
      passed_index: 0, defeated_by: null, resolved_at: null,
    };
    const arrive: Arrival = async (client, march, _troops, _tile, _city, notifies, moving, yt) => {
      await client.query("UPDATE marches SET status='arrived', resolved_at=now() WHERE id=$1", [march.id]);
      notifies.push({ reason: 'march_resolved', accountId: march.account_id, marchId: march.id });
      yt.warnings.push({ accountId: march.account_id, data: {} });
      yt.moving.push(row);
      moving.push({ reason: 'expired', row });
    };
    const expected = ['march_resolved', 'npc_warning', 'spawned', 'expired'];
    for (const max of [1, 2]) {
      await t.test(`池容量 ${max}，仅剩一个可用连接时顺序推送，且只借一次连接`, async () => {
        const pool = new pg.Pool({ connectionString: db.url, max, connectionTimeoutMillis: 1000 });
        const held = max === 2 ? await pool.connect() : null;
        let checkouts = 0;
        pool.on('acquire', () => checkouts++);
        try {
          await enqueue();
          buffer.drain();
          assert.equal(await runMarchBatch(pool, arrive), 1);
          assert.equal(checkouts, 1);
          assert.equal(pool.idleCount, 1);
          assert.deepEqual(await notifications(), expected);
          const { metrics } = buffer.drain()[0];
          assert.ok(metrics.transaction_ms && metrics.notify_ms);
        } finally {
          held?.release();
          await pool.end();
        }
      });
    }

    await t.test('事务失败不通知，通知失败不回滚已结算行军，连接可继续结算下一批', async () => {
      const pool = new pg.Pool({ connectionString: db.url, max: 1, connectionTimeoutMillis: 1000 });
      try {
        await enqueue();
        buffer.drain();
        await assert.rejects(runMarchBatch(pool, async (...args) => {
          await arrive(...args);
          throw new Error('abort arrival');
        }), /abort arrival/);
        assert.deepEqual(await notifications(), []);
        assert.equal(pool.idleCount, 1);
        const rollback = buffer.drain()[0];
        assert.equal(rollback.metrics.transaction_errors.sum, 1);
        assert.equal(rollback.metrics.notify_ms, undefined);

        // 首条通知超过 PostgreSQL 的 payload 长度上限，触发真实 SQL 错误。
        await assert.rejects(runMarchBatch(pool, async (...args) => {
          await arrive(...args);
          args[5][0].data = { text: 'x'.repeat(9000) };
        }), { code: '22023' });
        assert.equal(pool.idleCount, 1);
        const failed = buffer.drain()[0];
        assert.equal(failed.outcome, 'error');
        assert.equal(failed.metrics.notify_errors.sum, 1);
        assert.ok(failed.metrics.notify_ms);
        assert.equal(failed.metrics.transaction_errors, undefined);
        assert.deepEqual(await notifications(), []);
        assert.equal(await runMarchBatch(pool, arrive), 0);
        await enqueue();
        assert.equal(await runMarchBatch(pool, arrive), 1);
        assert.deepEqual(await notifications(), expected);
      } finally {
        await pool.end();
      }
    });
  } finally {
    if (previous === undefined) delete process.env.DIAG_LOG;
    else process.env.DIAG_LOG = previous;
    buffer.drain();
    await listener.end();
    await db.drop();
  }
});
