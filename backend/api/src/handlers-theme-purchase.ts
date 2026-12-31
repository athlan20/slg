import { Op } from '../../common/src/protocol';
import { purchaseTheme, QIANLI_INGOT_PRICE, themePurchaseState } from '../../common/src/theme-purchase';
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
    respondOk(ctx.registry, conn, op, seq, await themePurchaseState(ctx.pool, accountId));
    return;
  }
  if (data.confirm !== true || !Number.isInteger(data.expectedPrice)) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  if (data.expectedPrice !== QIANLI_INGOT_PRICE) {
    respondError(ctx.registry, conn, op, seq, 'ITEM_PRICE_CHANGED');
    return;
  }
  const result = await purchaseTheme(ctx.pool, accountId);
  if (!result.ok) {
    respondError(ctx.registry, conn, op, seq, result.code, { balance: result.balance });
    return;
  }
  respondOk(ctx.registry, conn, op, seq, result.state);
  if (result.purchased) {
    ctx.registry.broadcast(accountId, {
      op: Op.PUSH_ACCOUNT_STATE, push: true,
      data: { reason: 'theme_changed', ingot: result.state.ingot },
    });
  }
}
