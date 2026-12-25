// 通商令使用处理（AISLG-349，v168）：USE_ITEM（op 159）itemId = 'trade_permit'。
// 规则：本赛季有效、不可叠加、新赛季清空。
// 锁序与 advisor_order 一致：事务内先 user_items（consumeItem 扣 1 张，优先扣免费/礼金购买），再 accounts（lockTradePermit）；
// 校验失败则整体回滚（不消耗道具）。

import { tradePermitNext } from '../../common/src/items';
import { consumeItem } from '../../common/src/items-db';
import { getCurrentSeason } from '../../common/src/season-db';
import { lockTradePermit, setTradePermitUntil } from '../../common/src/trade-permit-db';
import type { UseItemResponseData } from '../../common/src/protocol';
import type { ConnInfo } from './connections';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import { pushItemsState } from './handlers-items';

const TRADE_PERMIT = 'trade_permit' as const;

export async function handleItemTradePermit(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
): Promise<void> {
  const accountId = conn.accountId as string;
  const client = await ctx.pool.connect();
  let result: (UseItemResponseData & { tradePermitUntil: string }) | undefined;
  try {
    await client.query('BEGIN');
    const used = await consumeItem(client, accountId, TRADE_PERMIT, 1, 'use');
    if (!used.ok) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'INSUFFICIENT_ITEM', { itemId: TRADE_PERMIT, count: used.count });
      return;
    }
    const permit = await lockTradePermit(client, accountId);
    const { now } = permit;
    const active = permit.until !== null && permit.until.getTime() > now.getTime() ? permit.until : null;
    const season = await getCurrentSeason(client);
    const decision = tradePermitNext(permit.until, now, season ? season.endAt : null);
    if (!decision.ok) {
      await client.query('ROLLBACK');
      const code = decision.reason === 'already_active' ? 'TRADE_PERMIT_ACTIVE' : 'TRADE_PERMIT_NO_SEASON';
      const remainSeconds = active ? Math.max(0, Math.round((active.getTime() - now.getTime()) / 1000)) : 0;
      respondError(ctx.registry, conn, op, seq, code, {
        reason: decision.reason,
        seasonEndsAt: season ? season.endAt.toISOString() : null,
        remainSeconds,
        tradePermitUntil: active ? active.toISOString() : null,
      });
      return;
    }
    await setTradePermitUntil(client, accountId, decision.until);
    await client.query('COMMIT');
    result = {
      itemId: TRADE_PERMIT,
      count: used.count,
      paidCount: used.paidCount,
      tradePermitUntil: decision.until.toISOString(),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  if (!result) {
    return;
  }
  respondOk(ctx.registry, conn, op, seq, result as unknown as Record<string, unknown>);
  await pushItemsState(ctx, accountId, conn);
}
