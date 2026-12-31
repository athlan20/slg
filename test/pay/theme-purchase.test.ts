import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { seedAccount } from '../account-seed';
import { Client, Op, startHarness, type Harness } from './harness';
import { createTempDatabase } from '../../backend/test/season-test-db';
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
