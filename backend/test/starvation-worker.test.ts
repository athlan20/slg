import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { processStarvation, resetStarvationQueue } from '../worker/src/starvation-tick';
import { createTempDatabase } from './season-test-db';

const url = process.env.TEST_DATABASE_URL;
test('断粮冷启动、预警、补算、重启和恢复', { skip: !url }, async () => {
  const db = await createTempDatabase(url!, 'starvation');
  const pool = new pg.Pool({ connectionString: db.url, max: 1, connectionTimeoutMillis: 500 });
  try {
    setTimeScaleCache(1);
    await ensureSchema(pool);
    const account = (await pool.query("INSERT INTO accounts(username,password_hash) VALUES('starve','x') RETURNING id")).rows[0].id;
    await pool.query(`WITH added AS (
        INSERT INTO cities(account_id,name,gold,wood,food,settled_at)
        SELECT $1, 'city'||i, 0,0,5000,now()-interval '1 minute' FROM generate_series(1,800) i RETURNING id)
      INSERT INTO city_army(city_id,troop,count) SELECT id,'militia',1 FROM added`, [account]);
    const id = (await pool.query("SELECT id FROM cities WHERE account_id=$1 ORDER BY id DESC LIMIT 1", [account])).rows[0].id;
    await pool.query("UPDATE cities SET food=0,mutiny_next_at=now()-interval '61 minutes' WHERE id=$1", [id]);
    await pool.query("UPDATE city_army SET count=100000 WHERE city_id=$1", [id]);
    const count = async () => (await pool.query("SELECT count FROM city_army WHERE city_id=$1", [id])).rows[0].count;
    const start = (await pool.query('SELECT now() AS at')).rows[0].at;
    resetStarvationQueue();
    for (let i = 0; i < 150; i++) {
      await processStarvation(pool, start.getTime() + i * 1000);
      if (i === 0) assert.equal(await count(), 81000);
      const n = (await pool.query('SELECT count(*)::int AS n FROM cities WHERE account_id=$1 AND settled_at >= $2', [account,start])).rows[0].n;
      assert.ok(n <= 10 * (i + 1));
      if (n === 800) break;
      assert.ok(i < 149, '800 城应全部完成首轮');
    }
    resetStarvationQueue();
    await processStarvation(pool);
    assert.equal(await count(), 81000);
    const events = await pool.query("SELECT type FROM events WHERE city_id=$1 AND type IN ('starvation_warning','mutiny') ORDER BY id", [id]);
    assert.deepEqual(events.rows.map(row => row.type), ['starvation_warning','mutiny','mutiny']);
    await pool.query("UPDATE cities SET food=5000 WHERE id=$1", [id]);
    await pool.query("DELETE FROM city_army WHERE city_id=$1", [id]);
    resetStarvationQueue();
    await processStarvation(pool);
    const state = await pool.query('SELECT mutiny_next_at,starve_warned_at FROM cities WHERE id=$1', [id]);
    assert.deepEqual(state.rows[0], { mutiny_next_at: null, starve_warned_at: null });
  } finally {
    resetStarvationQueue();
    await pool.end();
    await db.drop();
  }
});
