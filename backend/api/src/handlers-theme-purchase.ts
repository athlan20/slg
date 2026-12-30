import { requestThemeCheckout, themePurchaseState } from '../../common/src/theme-purchase';
import { respondError, respondOk } from './frames';
import type { ConnInfo } from './connections';
import type { HandlerContext } from './handlers';

export async function handleThemePurchase(
  ctx: HandlerContext, conn: ConnInfo, op: number, seq: number | undefined, data: Record<string, unknown> | undefined,
): Promise<void> {
  const accountId = conn.accountId;
  if (conn.role !== 'player' || !accountId) {
    respondError(ctx.registry, conn, op, seq, 'AGENT_FORBIDDEN');
    return;
  }
  if (!data || data.confirm === undefined) {
    respondOk(ctx.registry, conn, op, seq, await themePurchaseState(ctx.pool, accountId, ctx.payments));
    return;
  }
  const { confirm, priceMinor, currency } = data;
  if (confirm !== true || typeof priceMinor !== 'number' || typeof currency !== 'string') {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const site = ctx.payments?.publicSiteUrl ?? conn.origin;
  let result;
  try {
    const url = site ? new URL('/', site) : null;
    if (url) url.searchParams.set('themePurchase', 'return');
    result = await requestThemeCheckout(ctx.pool, accountId, ctx.payments, { priceMinor, currency }, url?.href ?? '');
  } catch (error) {
    console.error('Theme checkout failed:', error instanceof Error ? error.message : error);
    respondError(ctx.registry, conn, op, seq, 'TOPUP_UNAVAILABLE');
    return;
  }
  if (result.error) {
    respondError(ctx.registry, conn, op, seq, result.error);
    return;
  }
  respondOk(ctx.registry, conn, op, seq, result);
}
