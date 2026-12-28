// 使用道具（AISLG-291 v126；AISLG-292 v127；AISLG-344 v163；AISLG-349 v168）：USE_ITEM（op 159）。支持幕僚令 advisor_order、免战牌 truce_card 与通商令 trade_permit。
// 幕僚令规则：每张额外 Agent 连接名额 +1（总数封顶 10，前 3 张提升请求额度），有效期固定对齐当前活跃赛季的 end_at，新赛季换季清空；
// 额外名额已满或无进行中赛季 / 赛季已结束时拒绝（ADVISOR_ORDER_MAX_DURATION，不消耗）。规则见 items.ts 的 advisorOrderNext。
// 校验顺序：itemId 非字符串 / 缺失 → INVALID_PARAMS；不是 advisor_order / truce_card / trade_permit → ITEM_NOT_USABLE；
// 事务内：消耗 1 张（不足 INSUFFICIENT_ITEM）→ 锁 accounts 行读状态与数据库时间 → 读当前活跃赛季 → 校验并计算新状态（失败回滚，不消耗）→ 写入。
// 锁序与 BUY_ITEM 一致：先 user_items 再 accounts。消耗优先用免费的那部分（consumeItem 的规则）。

import { advisorOrderNext, effectiveExtraSlots } from '../../common/src/items';
import { consumeItem } from '../../common/src/items-db';
import { lockAgentSlot, setAgentSlot } from '../../common/src/advisor-order-db';
import { getCurrentSeason } from '../../common/src/season-db';
import type { UseItemResponseData } from '../../common/src/protocol';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';
import { baseAgentConnLimit } from './agent-conn-limit';
import { rememberAgentSlot } from './agent-quota';
import { pushItemsState } from './handlers-items';
import { handleItemTruce } from './handlers-item-truce';
import { handleItemTradePermit } from './handlers-item-trade-permit';
import { handleArtisanOrder } from './handlers-artisan-order';
import { handleItemHarvestOrder } from './handlers-item-harvest';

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
  if (rawItemId === 'truce_card') {
    await handleItemTruce(ctx, conn, op, seq, data);
    return;
  }
  if (rawItemId === 'trade_permit') {
    await handleItemTradePermit(ctx, conn, op, seq);
    return;
  }
  if (rawItemId === 'artisan_order') {
    await handleArtisanOrder(ctx, conn, op, seq, data);
    return;
  }
  if (rawItemId === 'harvest_order') {
    await handleItemHarvestOrder(ctx, conn, op, seq, data);
    return;
  }
  if (rawItemId !== ADVISOR_ORDER) {
    respondError(ctx.registry, conn, op, seq, 'ITEM_NOT_USABLE', { itemId: rawItemId });
    return;
  }

  const base = await baseAgentConnLimit(ctx.pool);
  const client = await ctx.pool.connect();
  let result: (UseItemResponseData & { agentSlotCount: number; agentSlotUntil: string }) | undefined;
  try {
    await client.query('BEGIN');
    const used = await consumeItem(client, accountId, ADVISOR_ORDER, 1, 'use');
    if (!used.ok) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'INSUFFICIENT_ITEM', { itemId: ADVISOR_ORDER, count: used.count });
      return;
    }
    const slot = await lockAgentSlot(client, accountId);
    const { now } = slot;
    const active = slot.until !== null && slot.until.getTime() > now.getTime() ? slot.until : null;
    const season = await getCurrentSeason(client);
    const curExtra = effectiveExtraSlots(slot.count, slot.until, now, base);
    if (!season || season.endAt.getTime() <= now.getTime()) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'ADVISOR_ORDER_MAX_DURATION', {
        reason: 'season_ended',
        seasonEndsAt: season ? season.endAt.toISOString() : null,
        remainSeconds: 0,
        agentSlotUntil: active ? active.toISOString() : null,
        agentSlotCount: curExtra,
        agentConnLimit: base + curExtra,
      });
      return;
    }
    const next = advisorOrderNext(slot.count, slot.until, now, base, season.endAt);
    if (!next) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'ADVISOR_ORDER_MAX_DURATION', {
        reason: 'slot_full',
        seasonEndsAt: season.endAt.toISOString(),
        remainSeconds: active ? Math.max(0, Math.round((active.getTime() - now.getTime()) / 1000)) : 0,
        agentSlotUntil: active ? active.toISOString() : null,
        agentSlotCount: curExtra,
        agentConnLimit: base + curExtra,
      });
      return;
    }
    await setAgentSlot(client, accountId, next.count, next.until);
    await client.query('COMMIT');
    result = {
      itemId: ADVISOR_ORDER,
      count: used.count,
      paidCount: used.paidCount,
      agentSlotUntil: next.until.toISOString(),
      agentSlotCount: next.count,
      extended: active !== null,
      agentConnLimit: base + next.count,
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
  // AISLG-318：额度缓存立刻按新状态算，在线 Agent 下一次请求即按新额度判定（不查库）
  rememberAgentSlot(accountId, result.agentSlotCount, new Date(result.agentSlotUntil));
  respondOk(ctx.registry, conn, op, seq, result as unknown as Record<string, unknown>);
  await pushItemsState(ctx, accountId, conn);
}
