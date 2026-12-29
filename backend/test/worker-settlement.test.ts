import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { insertAccountWithCity } from '../api/src/auth';
import { ensureSchema, NOTIFY_CHANNEL } from '../common/src/db';
import { processDueBuilds, processDueRecruits, processDueDefenseCrafts } from '../worker/src/queue-tick';
import { checkoutSettlement } from '../worker/src/settlement-client';
import { createTempDatabase } from './season-test-db';

const url = process.env.TEST_DATABASE_URL;
test('AISLG-371 提交后通知复用最后一个空闲连接', { skip: !url }, async t => {
  const db = await createTempDatabase(url!, 'settlement');
  const setup = new pg.Pool({ connectionString: db.url });
  const listener = new pg.Client({ connectionString: db.url });
  try {
    await ensureSchema(setup);
    await listener.connect();
    const received: string[] = [];
    listener.on('notification', msg => received.push(JSON.parse(msg.payload!).reason));
    await listener.query('LISTEN ' + NOTIFY_CHANNEL);
    for (const max of [1, 2]) {
      await t.test('连接上限 ' + max, async () => {
        const pool = new pg.Pool({ connectionString: db.url, max, connectionTimeoutMillis: 500 });
        const held = max === 2 ? await pool.connect() : undefined;
        let borrowed = 0;
        pool.on('acquire', () => borrowed++);
        try {
          const seed = await setup.connect();
          const account = await insertAccountWithCity(seed, { username: 'worker' + max, passwordHash: 'x', signupIp: null })
            .finally(() => seed.release());
          const args = [account.id, (await setup.query('SELECT id FROM cities WHERE account_id=$1', [account.id])).rows[0].id];
          await setup.query(`INSERT INTO builds(account_id,city_id,kind,status,level,initiator,due_at)
            VALUES($1,$2,'farm','building',2,'player',now())`, args);
          await setup.query(`INSERT INTO recruits(account_id,city_id,troop,count,status,initiator,due_at)
            VALUES($1,$2,'militia',10,'recruiting','player',now())`, args);
          await setup.query(`INSERT INTO defense_crafts(account_id,city_id,kind,count,status,initiator,unit_seconds,due_at)
            VALUES($1,$2,'trap',1,'crafting','player',10,now())`, args);
          assert.equal(await processDueBuilds(pool), 1);
          assert.equal(await processDueRecruits(pool), 1);
          assert.equal(await processDueDefenseCrafts(pool), 1);
          assert.equal(borrowed, 3);
          assert.equal(pool.idleCount, 1);
          await listener.query('SELECT 1');
          assert.deepEqual(received.splice(0), ['build_completed', 'recruit_completed', 'defense_changed']);
          assert.equal(await processDueRecruits(pool), 0);
          assert.equal((await setup.query("SELECT count FROM city_army WHERE city_id=$1 AND troop='militia'", [args[1]])).rows[0].count, 10);
        } finally {
          held?.release();
          await pool.end();
        }
      });
    }
    await t.test('事务失败回滚，超长通知失败保留已提交数据且不发 ROLLBACK', async () => {
      await setup.query('CREATE TABLE settlement_test(n int)');
      for (const commit of [false, true]) {
        const tx = await checkoutSettlement(setup, 'test');
        const notices: string[] = [];
        const notice = (n: { code?: string }) => notices.push(n.code ?? '');
        tx.client.on('notice', notice);
        try {
          await tx.client.query('BEGIN');
          await tx.client.query('INSERT INTO settlement_test VALUES(1)');
          if (commit) await tx.commit();
          await assert.rejects(async () => {
            try {
              await tx.client.query('SELECT pg_notify($1,$2)', [NOTIFY_CHANNEL, 'x'.repeat(9000)]);
            } catch (err) {
              await tx.failed(err);
              throw err;
            }
          }, /payload string too long/);
          assert.deepEqual(notices, []);
          assert.equal((await tx.client.query('SELECT * FROM settlement_test')).rowCount, Number(commit));
        } finally {
          tx.client.removeListener('notice', notice);
          tx.client.release();
        }
      }
    });
  } finally {
    await listener.end();
    await setup.end();
    await db.drop();
  }
});
