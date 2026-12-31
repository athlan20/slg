import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { seedAccount } from '../account-seed';
import { Client, Op, startHarness, type Harness } from './harness';
import { createTempDatabase } from '../../backend/test/season-test-db';
import { purchaseTheme } from '../../backend/common/src/theme-purchase';
import { setTimeout as delay } from 'node:timers/promises';
import { runSeasonReset } from '../../backend/worker/src/season-reset';

const pg = createRequire(require.resolve('../../backend/package.json'))('pg') as typeof import('pg');
const dbUrl = process.env.DATABASE_URL;
const port = 18390;
const password = 'test-theme-389';
const purchase = { confirm: true, expectedPrice: 2000 };

async function player(harness: Harness, username: string) {
  const client = await harness.connect();
  const login = await client.call(Op.LOGIN, { username, password, asAgent: false });
  assert.ok(login.ok, JSON.stringify(login));
  return client;
}

async function status(client: Client) {
  const statusFrame = await client.call(Op.THEME_PURCHASE);
  assert.ok(statusFrame.ok, JSON.stringify(statusFrame));
  return statusFrame.data;
}

test('paid theme purchase and rollover with isolated API, ingots and PostgreSQL', { skip: !dbUrl, timeout: 240_000 }, async () => {
  const database = await createTempDatabase(dbUrl as string, 'theme_389');
  const pool = new pg.Pool({ connectionString: database.url });
  let harness: Harness | undefined;
  try {
    harness = await startHarness({ apiPort: port, paymentsEnabled: false, databaseUrl: database.url });
    await seedAccount('theme-owner', password, database.url);
    await seedAccount('theme-other', password, database.url);
    const client = await player(harness, 'theme-owner');
    const other = await player(harness, 'theme-other');
    const empty = { owned: false, ingot: 0, price: 2000 };
    await pool.query('UPDATE accounts SET ingot = 0');
    assert.deepEqual(await status(client), empty);
    assert.equal((await client.call(Op.THEME_PURCHASE, { confirm: false })).error?.code, 'INVALID_PARAMS');
    assert.equal((await client.call(Op.THEME_PURCHASE, { ...purchase, expectedPrice: 1 })).error?.code, 'ITEM_PRICE_CHANGED');
    await pool.query('UPDATE accounts SET ingot = 1999');
    assert.equal((await client.call(Op.THEME_PURCHASE, purchase)).error?.code, 'INSUFFICIENT_INGOT');
    assert.deepEqual(await status(client), { ...empty, ingot: 1999 });
    assert.equal((await pool.query('SELECT count(*) FROM theme_purchases')).rows[0].count, '0');

    // 余额足够购买两次，并发确认仍只扣一次。
    await pool.query('UPDATE accounts SET ingot = 4100');
    const buy = () => client.call(Op.THEME_PURCHASE, purchase);
    const owned = { owned: true, ingot: 2100, price: 2000 };
    for (const frame of await Promise.all([buy(), buy()])) assert.deepEqual(frame.data, owned);
    await client.waitPush(frame => frame.op === Op.PUSH_ACCOUNT_STATE &&
      frame.data?.reason === 'theme_changed' && frame.data.ingot === 2100);
    assert.deepEqual((await buy()).data, owned);
    assert.deepEqual(await status(client), owned);
    assert.deepEqual(await status(other), { ...empty, ingot: 4100 });
    assert.equal((await pool.query('SELECT count(*) FROM theme_purchases')).rows[0].count, '1');

    // 同账号登录互踢，直接调用真实购买事务。先锁住账号，确认两个后端连接同时在等锁。
    await seedAccount('theme-race', password, database.url);
    const raceId = (await pool.query("UPDATE accounts SET ingot = 4000 WHERE username = 'theme-race' RETURNING id")).rows[0].id;
    const blocker = await pool.connect();
    let locked = false;
    try {
      await blocker.query('BEGIN');
      locked = true;
      await blocker.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [raceId]);
      const attempts = Promise.allSettled([purchaseTheme(pool, raceId), purchaseTheme(pool, raceId)]);
      let waiting = 0;
      for (let i = 0; i < 100 && waiting < 2; i++) {
        await delay(20);
        waiting = (await pool.query(
          `SELECT pid FROM pg_stat_activity WHERE datname = current_database()
           AND wait_event_type = 'Lock' AND query LIKE 'SELECT id FROM accounts%FOR UPDATE%'`,
        )).rows.length;
      }
      await blocker.query('ROLLBACK');
      locked = false;
      const outcomes = await attempts;
      assert.equal(waiting, 2);
      assert.deepEqual(outcomes.map(r => {
        assert.equal(r.status, 'fulfilled');
        assert.ok(r.value.ok);
        assert.deepEqual(r.value.state, { ...owned, ingot: 2000 });
        return r.value.purchased;
      }).sort(), [false, true]);
      assert.equal((await pool.query('SELECT * FROM theme_purchases WHERE account_id = $1', [raceId])).rowCount, 1);
      assert.equal((await pool.query("SELECT id FROM events WHERE account_id = $1 AND type = 'ingot_spent'", [raceId])).rowCount, 1);
      assert.equal(Number((await pool.query('SELECT ingot FROM accounts WHERE id = $1', [raceId])).rows[0].ingot), 2000);
    } finally {
      if (locked) await blocker.query('ROLLBACK');
      blocker.release();
    }

    // A second device authenticates using the account and sees the same entitlement.
    client.close();
    const secondDevice = await player(harness, 'theme-owner');
    assert.equal((await status(secondDevice))?.owned, true);

    // Exercise the worker's real season reset against this test's dedicated temporary database.
    await pool.query(`UPDATE seasons SET end_at = now() - interval '1 second' WHERE end_at > now()`);
    const reset = await runSeasonReset(pool);
    assert.equal(reset.status, 'reset', JSON.stringify(reset));
    assert.equal(await secondDevice.waitClose(), 1012);
    assert.equal(await other.waitClose(), 1012);
    const nextSeasonOwner = await player(harness, 'theme-owner');
    const nextSeasonOther = await player(harness, 'theme-other');
    assert.equal((await status(nextSeasonOwner))?.owned, true);
    assert.equal((await status(nextSeasonOther))?.owned, false);

    await pool.query('UPDATE accounts SET ingot = 2000');
    assert.deepEqual((await nextSeasonOther.call(Op.THEME_PURCHASE, purchase)).data, { ...owned, ingot: 0 });
  } finally {
    harness?.stop();
    await pool.end();
    await database.drop();
  }
});
