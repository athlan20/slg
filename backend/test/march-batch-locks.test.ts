import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { lockCityForMarch } from '../api/src/march-city-lock';
import { ensureSchema } from '../common/src/db';
import { processDueMarches } from '../worker/src/world-tick';
import { createTempDatabase } from './season-test-db';

for (const size of [2, 50]) {
  test(`AISLG-358 侦察 B 城野地后同批 B 城返程，与 B 城出征并发（${size} 队）`,
    { skip: !process.env.TEST_DATABASE_URL }, async () => {
      const db = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'batch_locks');
      const pool = new pg.Pool({ connectionString: db.url, statement_timeout: 8000 });
      const api = await pool.connect();
      try {
        await ensureSchema(pool);
        const city = async (name: string, x: number) => (await pool.query(
          `WITH a AS (INSERT INTO accounts(username,password_hash) VALUES ($1,'x') RETURNING id)
           INSERT INTO cities(account_id,name,x,y,gold,wood,food)
           SELECT id,$1,$2,100,1000,1000,1000 FROM a RETURNING id,account_id`, [name,x],
        )).rows[0];
        const a = await city('a', 100);
        const b = await city('b', 102);
        await pool.query(`INSERT INTO world_tiles(x,y,terrain,kind,level,owner_city_id)
          VALUES (101,100,'plain','wilderness',1,$1)`, [b.id]);
        await pool.query(`INSERT INTO marches(account_id,from_city_id,x,y,troops,purpose,status,initiator,started_at,arrive_at)
          VALUES ($1,$2,101,100,'{"scout":1}','scout','marching','player',now()-interval '3s',now()-interval '2s')`,
          [a.account_id, a.id]);
        await pool.query(`INSERT INTO marches(account_id,from_city_id,x,y,troops,purpose,status,initiator,started_at,arrive_at,cargo)
          SELECT $1,$2,102,100,'{"militia":1}','return','marching','player',now()-interval '2s',now()-interval '1s','{"wood":1}'
          FROM generate_series(1,$3::int)`, [b.account_id, b.id, size - 1]);

        // 在返程部队与货物已入城时中断整批。重试后用最终余额及事件数检查是否重复。
        if (size === 2) {
          await pool.query(`ALTER TABLE marches ADD CONSTRAINT interrupt_return CHECK (status <> 'returned')`);
          await assert.rejects(processDueMarches(pool), { code: '23514' });
          assert.equal((await pool.query("SELECT id FROM marches WHERE status='marching'")).rowCount, size);
          assert.equal((await pool.query("SELECT id FROM events WHERE type='march_completed'")).rowCount, 0);
          await pool.query('ALTER TABLE marches DROP CONSTRAINT interrupt_return');
        }

        // 把 API 暂停在锁城后、更新野地储量前。用真实阻塞关系同步，不靠固定睡眠猜测锁序。
        await api.query('BEGIN');
        await api.query('SELECT id FROM cities WHERE id=$1 FOR UPDATE', [b.id]);
        const batch = processDueMarches(pool).catch((err: Error) => err);
        try {
          const deadline = Date.now() + 5000;
          while (!(await api.query(`SELECT 1 FROM pg_stat_activity
            WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount) {
            assert.ok(Date.now() < deadline, 'Worker 应在 B 城等待');
            await delay(5);
          }
          assert.ok(await lockCityForMarch(api, b.account_id, b.id));
          await api.query(`SELECT * FROM world_tiles WHERE x=101 AND y=100 FOR UPDATE`);
        } finally {
          await api.query('ROLLBACK');
        }
        const result = await batch;
        if (result instanceof Error) throw result;
        assert.equal(result, size);
        const state = (await pool.query(`SELECT wood, owner_city_id, count AS troops,
          (SELECT count(*)::int FROM events WHERE type='march_completed') AS completed,
          (SELECT count(*)::int FROM marches WHERE status='returned') AS returned
          FROM cities c JOIN city_army a ON a.city_id=c.id JOIN world_tiles t ON t.owner_city_id=c.id
          WHERE c.id=$1 AND a.troop='militia'`, [b.id])).rows[0];
        assert.deepEqual(state, {
          wood: 1000 + size - 1, owner_city_id: b.id, troops: size - 1, completed: size, returned: size - 1,
        });
      } finally {
        api.release(true);
        await pool.end();
        await db.drop();
      }
    });
}
