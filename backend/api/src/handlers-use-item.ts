// 使用道具（AISLG-291，v126；AISLG-292，v127）：USE_ITEM（op 159）。支持执政令和幕僚令。幕僚令规则如下：
// 每张额外名额 +1（总数封顶 10），所有额外名额共用一个到期时刻、每张延期 7 天（最多使用时刻起 28 天）；
// 额外名额已满且到期时刻已到上限时拒绝（ADVISOR_ORDER_MAX_DURATION，不消耗）。规则见 items.ts 的 advisorOrderNext。
// 校验顺序：itemId 非字符串 / 缺失 → INVALID_PARAMS；不是 advisor_order / governance_order（含未知 id）→ ITEM_NOT_USABLE；
// 事务内：消耗 1 张（不足 INSUFFICIENT_ITEM）→ 锁 accounts 行读到期时刻 → 算新到期（超 28 天回滚，不消耗）→ 写入。
// 锁序与 BUY_ITEM 一致：先 user_items 再 accounts。消耗优先用免费的那部分（consumeItem 的规则）。

import { advisorOrderNext, effectiveExtraSlots, ADVISOR_ORDER_MAX_REMAIN_MS } from '../../common/src/items';
import { activateGovernance } from '../../common/src/governance';
import { consumeItem } from '../../common/src/items-db';
import { lockAgentSlot, setAgentSlot } from '../../common/src/advisor-order-db';
import type { UseItemResponseData } from '../../common/src/protocol';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';
import { baseAgentConnLimit } from './agent-conn-limit';
import { rememberAgentSlot } from './agent-quota';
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
  if (rawItemId !== ADVISOR_ORDER && rawItemId !== 'governance_order') {
    respondError(ctx.registry, conn, op, seq, 'ITEM_NOT_USABLE', { itemId: rawItemId });
    return;
  }

  const base = rawItemId === ADVISOR_ORDER ? await baseAgentConnLimit(ctx.pool) : 0;
  const client = await ctx.pool.connect();
  let result: UseItemResponseData | undefined;
  try {
    await client.query('BEGIN');
    const used = await consumeItem(client, accountId, rawItemId, 1, 'use');
    if (!used.ok) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'INSUFFICIENT_ITEM', { itemId: rawItemId, count: used.count });
      return;
    }
    if (rawItemId === 'governance_order') {
      const governanceUntil = await activateGovernance(client, accountId);
      if (!governanceUntil) {
        await client.query('ROLLBACK');
        respondError(ctx.registry, conn, op, seq, 'GOVERNANCE_ORDER_LIMIT');
        return;
      }
      result = { itemId: rawItemId, count: used.count, paidCount: used.paidCount, governanceUntil };
    } else {
      const slot = await lockAgentSlot(client, accountId);
      const { now } = slot;
      const active = slot.until !== null && slot.until.getTime() > now.getTime() ? slot.until : null;
      const next = advisorOrderNext(slot.count, slot.until, now, base);
      if (!next) {
        await client.query('ROLLBACK');
        respondError(ctx.registry, conn, op, seq, 'ADVISOR_ORDER_MAX_DURATION', {
          maxDays: ADVISOR_ORDER_MAX_REMAIN_MS / 86_400_000,
          remainSeconds: active ? Math.max(0, Math.round((active.getTime() - now.getTime()) / 1000)) : 0,
          agentSlotUntil: active ? active.toISOString() : null,
          agentSlotCount: effectiveExtraSlots(slot.count, slot.until, now, base),
        });
        return;
      }
      await setAgentSlot(client, accountId, next.count, next.until);
      result = {
        itemId: ADVISOR_ORDER,
        count: used.count,
        paidCount: used.paidCount,
        agentSlotUntil: next.until.toISOString(),
        agentSlotCount: next.count,
        extended: active !== null,
        agentConnLimit: base + next.count,
      };
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  if (!result) {
    return;
  }
  // AISLG-318：额度缓存立刻按新状态算，在线 Agent 下一次请求即按新额度判定（不查库）
  if (result.itemId === ADVISOR_ORDER) {
    rememberAgentSlot(accountId, result.agentSlotCount, new Date(result.agentSlotUntil));
  }
  respondOk(ctx.registry, conn, op, seq, result as unknown as Record<string, unknown>);
  await pushItemsState(ctx, accountId, conn);
}
