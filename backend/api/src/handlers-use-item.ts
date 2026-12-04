// 使用道具（AISLG-291，v126）：USE_ITEM（op 159）。目前只支持幕僚令 advisor_order：
// 账号 Agent 连接上限 +1，7 天；名额不叠加，生效中再用顺延 7 天，顺延后剩余超过 28 天拒绝（ADVISOR_ORDER_MAX_DURATION）。
// 校验顺序：itemId 非字符串 / 缺失 → INVALID_PARAMS；不是 advisor_order（含未知 id）→ ITEM_NOT_USABLE；
// 事务内：消耗 1 张（不足 INSUFFICIENT_ITEM）→ 锁 accounts 行读到期时刻 → 算新到期（超 28 天回滚，不消耗）→ 写入。
// 锁序与 BUY_ITEM 一致：先 user_items 再 accounts。消耗优先用免费的那部分（consumeItem 的规则）。

import { advisorOrderNextUntil, ADVISOR_ORDER_MAX_REMAIN_MS } from '../../common/src/items';
import { consumeItem } from '../../common/src/items-db';
import { lockAgentSlotUntil, setAgentSlotUntil } from '../../common/src/advisor-order-db';
import type { UseItemResponseData } from '../../common/src/protocol';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';
import { baseAgentConnLimit } from './agent-conn-limit';
import { pushItemsState } from './handlers-items';

const ADVISOR_ORDER = 'advisor_order' as const;

export async function handleUseItem(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const accountId = conn.accountId as string;
  const rawItemId = data?.itemId;
  if (typeof rawItemId !== 'string' || rawItemId === '') {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  if (rawItemId !== ADVISOR_ORDER) {
    respondError(ctx.registry, conn, op, seq, 'ITEM_NOT_USABLE', { itemId: rawItemId });
    return;
  }

  const client = await ctx.pool.connect();
  let result: UseItemResponseData | undefined;
  try {
    await client.query('BEGIN');
    const used = await consumeItem(client, accountId, ADVISOR_ORDER, 1, 'use');
    if (!used.ok) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'INSUFFICIENT_ITEM', { itemId: ADVISOR_ORDER, count: used.count });
      return;
    }
    const { until, now } = await lockAgentSlotUntil(client, accountId);
    const active = until !== null && until.getTime() > now.getTime() ? until : null;
    const next = advisorOrderNextUntil(active, now);
    if (!next) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'ADVISOR_ORDER_MAX_DURATION', {
        maxDays: ADVISOR_ORDER_MAX_REMAIN_MS / 86_400_000,
        remainSeconds: active ? Math.max(0, Math.round((active.getTime() - now.getTime()) / 1000)) : 0,
        agentSlotUntil: active ? active.toISOString() : null,
      });
      return;
    }
    await setAgentSlotUntil(client, accountId, next);
    await client.query('COMMIT');
    result = {
      itemId: ADVISOR_ORDER,
      count: used.count,
      paidCount: used.paidCount,
      agentSlotUntil: next.toISOString(),
      extended: active !== null,
      agentConnLimit: (await baseAgentConnLimit(ctx.pool)) + 1,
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
