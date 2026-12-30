import type pg from 'pg';
import type { PaymentService } from './payments';
import type { PaymentEvent, PurchaseQuote } from './payments/types';
import type { ErrorCode } from './protocol';
import { lookupKeysOf, UUID_PATTERN } from './topup-lookup';

export const QIANLI_THEME_ID = 'qianli-jiangshan';

type Order = {
  id: string;
  account_id: string;
  provider: string;
  provider_product_id: string;
  price_minor: number;
  currency: string;
  status: 'pending' | 'paid' | 'expired' | 'reversed';
  checkout_id: string | null;
  checkout_url: string | null;
  amount_paid_minor: number | null;
  refunded_minor: number;
};

type Offer = PurchaseQuote & { providerProductId: string };

export function qianliOffer(payments: PaymentService | null | undefined, env = process.env): Offer | null {
  const priceMinor = Number(env.QIANLI_PRICE_MINOR);
  const currency = env.QIANLI_CURRENCY?.trim();
  const providerProductId = env.QIANLI_PROVIDER_PRODUCT_ID?.trim();
  if (!payments || !payments.provider.verifyPurchaseProduct || !env.QIANLI_PAYMENT_PROVIDER
    || payments.provider.provider !== env.QIANLI_PAYMENT_PROVIDER
    || !Number.isInteger(priceMinor) || priceMinor <= 0 || priceMinor > 2_147_483_647
    || !currency || !Intl.supportedValuesOf('currency').includes(currency) || !providerProductId
    || Object.values(payments.productIds).includes(providerProductId)) return null;
  return { priceMinor, currency, providerProductId };
}

async function liveOrder(pool: pg.Pool, accountId: string): Promise<Order | undefined> {
  const result = await pool.query<Order>(
    `SELECT * FROM theme_purchases WHERE account_id = $1 AND theme_id = $2 AND status IN ('pending', 'paid')`,
    [accountId, QIANLI_THEME_ID],
  );
  return result.rows[0];
}

export async function themePurchaseState(pool: pg.Pool, accountId: string, payments: PaymentService | null | undefined) {
  const order = await liveOrder(pool, accountId);
  const offer = qianliOffer(payments);
  const quote = order && offer && order.provider === payments?.provider.provider
    ? { priceMinor: order.price_minor, currency: order.currency }
    : offer && !order ? { priceMinor: offer.priceMinor, currency: offer.currency } : null;
  return { owned: order?.status === 'paid', pending: order?.status === 'pending', quote };
}

export async function requestThemeCheckout(
  pool: pg.Pool, accountId: string, payments: PaymentService | null | undefined,
  quote: PurchaseQuote, successUrl: string,
): Promise<{ owned?: true; checkoutUrl?: string; error?: ErrorCode }> {
  const order = await liveOrder(pool, accountId);
  if (order?.status === 'paid') return { owned: true };
  const offer = qianliOffer(payments);
  if (!offer || !payments || !successUrl || (order && order.provider !== payments.provider.provider)) {
    return { error: 'TOPUP_UNAVAILABLE' };
  }
  const priceMinor = order?.price_minor ?? offer.priceMinor;
  const currency = order?.currency ?? offer.currency;
  if (quote.priceMinor !== priceMinor || quote.currency !== currency) return { error: 'ITEM_PRICE_CHANGED' };
  if (order?.checkout_id && order.checkout_url) {
    if (await payments.provider.checkoutExpired?.(order.checkout_id)) {
      await pool.query(`UPDATE theme_purchases SET status = 'expired' WHERE id = $1 AND status = 'pending'`, [order.id]);
      return { error: 'ITEM_PRICE_CHANGED' };
    }
    return { checkoutUrl: order.checkout_url };
  }

  const providerProductId = order?.provider_product_id ?? offer.providerProductId;
  if (!await payments.provider.verifyPurchaseProduct?.(providerProductId, quote)) return { error: 'TOPUP_UNAVAILABLE' };

  const claimed = await pool.query<Order>(
    `INSERT INTO theme_purchases
       (account_id, theme_id, provider, provider_product_id, price_minor, currency, creating_until)
     VALUES ($1, $2, $3, $4, $5, $6, now() + interval '1 minute')
     ON CONFLICT (account_id, theme_id) WHERE status IN ('pending', 'paid')
     DO UPDATE SET creating_until = excluded.creating_until
       WHERE theme_purchases.status = 'pending' AND theme_purchases.checkout_id IS NULL
         AND theme_purchases.provider = excluded.provider
         AND theme_purchases.provider_product_id = excluded.provider_product_id
         AND theme_purchases.price_minor = excluded.price_minor
         AND theme_purchases.currency = excluded.currency
         AND COALESCE(theme_purchases.creating_until, '-infinity') < now()
     RETURNING *`,
    [accountId, QIANLI_THEME_ID, payments.provider.provider, providerProductId, priceMinor, currency],
  );
  const pending = claimed.rows[0];
  if (!pending) return { error: 'TOPUP_TOO_MANY_PENDING' };

  try {
    // Creem uses request_id to deduplicate retries of the same session.
    const session = await payments.provider.createCheckout({
      orderId: pending.id, providerProductId, successUrl,
    });
    const saved = await pool.query(
      `UPDATE theme_purchases SET checkout_id = $2, checkout_url = $3
       WHERE id = $1 AND status = 'pending' AND checkout_id IS NULL`,
      [pending.id, session.checkoutId, session.checkoutUrl],
    );
    if (saved.rowCount) return { checkoutUrl: session.checkoutUrl };
    const existing = await liveOrder(pool, accountId);
    return existing?.status === 'paid' ? { owned: true } : { error: 'TOPUP_TOO_MANY_PENDING' };
  } finally {
    await pool.query(`UPDATE theme_purchases SET creating_until = NULL WHERE id = $1`, [pending.id]);
  }
}

export async function resolveThemeOrder(
  client: pg.PoolClient, provider: string, event: Exclude<PaymentEvent, { kind: 'ignored' }>,
): Promise<Order | undefined> {
  const { orderIds, providerCheckoutId, providerOrderId } = lookupKeysOf(event);
  const orderRefs = orderIds.filter((id) => UUID_PATTERN.test(id));
  const result = await client.query<Order>(
    `SELECT * FROM theme_purchases WHERE provider = $1
       AND (id = ANY($2::uuid[]) OR checkout_id = $3 OR provider_order_id = $4)
     ORDER BY (COALESCE(id = $2[1], false)) DESC, id LIMIT 1 FOR UPDATE`,
    [provider, orderRefs, event.kind === 'checkout_completed' ? null : providerCheckoutId,
      event.kind === 'checkout_completed' ? null : providerOrderId],
  );
  return result.rows[0];
}

export async function settleThemeOrder(
  client: pg.PoolClient, order: Order, event: Exclude<PaymentEvent, { kind: 'ignored' }>,
): Promise<{ owned: boolean; changed: boolean }> {
  if (event.kind === 'checkout_completed') {
    if (order.status !== 'pending' || event.providerProductId !== order.provider_product_id
      || (order.checkout_id && event.providerCheckoutId !== order.checkout_id)
      || !event.providerOrderId || event.currency !== order.currency
      || !event.amountPaidCents || event.amountPaidCents < order.price_minor) {
      return { owned: order.status === 'paid', changed: false };
    }
    await client.query(
      `UPDATE theme_purchases
       SET status = 'paid', paid_at = now(), provider_order_id = $2, amount_paid_minor = $3,
           checkout_id = COALESCE(checkout_id, $4)
       WHERE id = $1 AND status = 'pending'`,
      [order.id, event.providerOrderId, event.amountPaidCents, event.providerCheckoutId],
    );
    return { owned: true, changed: true };
  }

  if (order.status === 'reversed' || order.status === 'expired') return { owned: false, changed: false };
  const charged = order.amount_paid_minor ?? event.amountPaidCents ?? order.price_minor;
  const refunded = event.kind === 'refund' ? Math.min(charged, order.refunded_minor + event.refundCents) : charged;
  const reversed = refunded >= charged;
  await client.query(
    `UPDATE theme_purchases SET refunded_minor = $2, status = CASE WHEN $3 THEN 'reversed' ELSE status END WHERE id = $1`,
    [order.id, refunded, reversed],
  );
  return { owned: order.status === 'paid' && !reversed, changed: order.status === 'paid' && reversed };
}
