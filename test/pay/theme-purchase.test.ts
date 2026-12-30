import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createRequire } from 'node:module';
import { seedAccount } from '../account-seed';
import { Client, Op, postWebhook, startHarness, type Harness } from './harness';
import { createTempDatabase } from '../../backend/test/season-test-db';
import { runSeasonReset } from '../../backend/worker/src/season-reset';

const pg = createRequire(require.resolve('../../backend/package.json'))('pg') as typeof import('pg');
const dbUrl = process.env.DATABASE_URL;
const port = 18390;
const password = 'test-theme-389';
const quote = { priceMinor: 379, currency: 'EUR' };

function checkoutEvent(orderId: string, fields: { eventId?: string; amount?: number; product?: string } = {}) {
  return JSON.stringify({
    id: fields.eventId ?? randomUUID(),
    eventType: 'checkout.completed',
    object: {
      id: `fake_checkout_${orderId}`,
      request_id: orderId,
      order: { id: `checkout_order_${orderId}`, amount_paid: fields.amount ?? 405, currency: quote.currency },
      product: { id: fields.product ?? 'test_qianli' },
    },
  });
}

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

test('paid theme purchase and rollover with isolated API, fake hosted checkout and PostgreSQL', { skip: !dbUrl, timeout: 240_000 }, async () => {
  const database = await createTempDatabase(dbUrl as string, 'theme_389');
  const pool = new pg.Pool({ connectionString: database.url });
  let harness: Harness | undefined;
  let disabled: Harness | undefined;
  try {
    harness = await startHarness({ apiPort: port, themeEnabled: true, databaseUrl: database.url });
    await seedAccount('theme-owner', password, database.url);
    await seedAccount('theme-other', password, database.url);
    const client = await player(harness, 'theme-owner');
    const other = await player(harness, 'theme-other');
    assert.deepEqual(await status(client), { owned: false, pending: false, quote });

    const malformed = await client.call(Op.THEME_PURCHASE, { confirm: false, ...quote });
    const changed = await client.call(Op.THEME_PURCHASE, { confirm: true, ...quote, priceMinor: 1 });
    assert.equal(malformed.error?.code, 'INVALID_PARAMS');
    assert.equal(changed.error?.code, 'ITEM_PRICE_CHANGED');
    assert.equal((await pool.query('SELECT count(*) FROM theme_purchases')).rows[0].count, '0');

    const create = () => client.call(Op.THEME_PURCHASE, { confirm: true, ...quote });
    const raced = await Promise.all([create(), create()]);
    const checkoutUrl = raced.find((frame) => frame.ok)?.data?.checkoutUrl as string;
    assert.match(checkoutUrl, /^https:\/\/fake\.creem\.local\/checkout\//);
    assert.ok(raced.every((frame) => frame.data?.checkoutUrl === checkoutUrl || frame.error?.code === 'TOPUP_TOO_MANY_PENDING'));
    const orderId = new URL(checkoutUrl).pathname.split('/').at(-1)!;

    // Closing checkout leaves a resumable, unpaid order. No new session is issued after refresh.
    assert.deepEqual(await status(client), { owned: false, pending: true, quote });
    assert.equal((await create()).data?.checkoutUrl, checkoutUrl);
    assert.deepEqual(await status(other), { owned: false, pending: false, quote });
    assert.equal((await pool.query('SELECT count(*) FROM theme_purchases')).rows[0].count, '1');

    const goodEvent = checkoutEvent(orderId);
    assert.equal((await postWebhook(port, goodEvent, { signature: null })).status, 400);
    assert.equal((await postWebhook(port, checkoutEvent(orderId, { amount: 0 }))).body.status, undefined);
    assert.equal((await postWebhook(port, checkoutEvent(orderId, { product: 'topup_199' }))).body.status, undefined);
    assert.deepEqual(await status(client), { owned: false, pending: true, quote });

    const paid = await postWebhook(port, goodEvent);
    assert.equal(paid.body.status, 'theme_granted', JSON.stringify(paid));
    await client.waitPush((frame) => frame.op === Op.PUSH_ACCOUNT_STATE && frame.data?.reason === 'theme_changed');
    assert.equal((await postWebhook(port, goodEvent)).body.duplicate, true);
    assert.equal((await postWebhook(port, checkoutEvent(orderId))).body.status, undefined);
    assert.equal((await status(client))?.owned, true);
    assert.deepEqual((await create()).data, { owned: true });
    assert.equal((await status(other))?.owned, false);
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

    disabled = await startHarness({ apiPort: port + 1, paymentsEnabled: false, databaseUrl: database.url });
    const offlineOwner = await player(disabled, 'theme-owner');
    const offlineOther = await player(disabled, 'theme-other');
    assert.deepEqual(await status(offlineOwner), { owned: true, pending: false, quote: null });
    assert.deepEqual(await status(offlineOther), { owned: false, pending: false, quote: null });
    assert.equal((await offlineOther.call(Op.THEME_PURCHASE, { confirm: true, ...quote })).error?.code, 'TOPUP_UNAVAILABLE');
  } finally {
    disabled?.stop();
    harness?.stop();
    await pool.end();
    await database.drop();
  }
});
