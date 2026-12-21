import { Op, type ErrorCode } from '../../common/src/protocol';
import { consumeItem, lockItemCount } from '../../common/src/items-db';
import { ITEM_TRUCE_MS, ITEM_TRUCE_COOLDOWN_MS, type ItemTruceAccountRow } from '../../common/src/item-truce';
import { activeAt, settleDurability } from '../../common/src/protection';
import { loadTechLevels } from '../../common/src/tech-db';
import { repairPercent } from '../../common/src/tech';
import { scaledMs } from '../../common/src/time-scale';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';
import { pushItemsState } from './handlers-items';
import { UUID_RE } from './stratagem-target';

export async function handleItemTruce(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
  cancel = false,
): Promise<void> {
  const cityId = data?.cityId;
  if (typeof cityId !== 'string' || !UUID_RE.test(cityId)) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const accountId = conn.accountId as string;
  const client = await ctx.pool.connect();

  try {
    await client.query('BEGIN');
    const reject = async (code: ErrorCode, extra?: Record<string, unknown>) => {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, code, extra);
    };
    // 锁城阻止本城出兵、易主或受 NPC 结算；NO KEY UPDATE 与进攻预警写入的 FK 锁兼容。
    const cityRes = await client.query(
      `SELECT c.id, c.x, c.y, c.truce_until, c.durability, c.durability_settled_at,
              c.id = (SELECT id FROM cities WHERE account_id = $2 ORDER BY created_at, id LIMIT 1) AS is_main
       FROM cities c WHERE c.id = $1 AND c.account_id = $2 FOR NO KEY UPDATE`, [cityId, accountId],
    );
    const city = cityRes.rows[0] as {
      id: string; x: number | null; y: number | null; is_main: boolean; truce_until: Date | null;
      durability: number | null; durability_settled_at: Date | null;
    } | undefined;
    if (!city || city.x === null || city.y === null) {
      return await reject('INVALID_PARAMS');
    }
    // MARCH / SCOUT 同样先锁目标格再插入行军；谁先获得格锁，谁先完成操作。
    await client.query('SELECT 1 FROM world_tiles WHERE x = $1 AND y = $2 FOR UPDATE', [city.x, city.y]);
    // 道具购买与消耗统一先锁背包，再锁账号（并与免费免战串行）。
    const count = cancel ? null : await lockItemCount(client, accountId, 'truce_card');
    const account = (await client.query(
      `SELECT item_truce_city_id, item_truce_until, item_truce_next_at, self_truce_until,
              EXISTS (SELECT 1 FROM cities c2 WHERE c2.id = accounts.item_truce_city_id AND c2.account_id = accounts.id) AS item_city_owned
       FROM accounts WHERE id = $1 FOR UPDATE`, [accountId],
    )).rows[0] as ItemTruceAccountRow & { self_truce_until: Date | null; item_city_owned: boolean };
    const now = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
    const active = account.item_city_owned ? activeAt(account.item_truce_until, now) : null;
    const nextAt = activeAt(account.item_truce_next_at, now);
    if (cancel) {
      if (account.item_truce_city_id !== cityId || !active) {
        return await reject('ITEM_TRUCE_NOT_ACTIVE');
      }
      await client.query(
        `UPDATE accounts SET item_truce_city_id = NULL, item_truce_until = NULL WHERE id = $1`, [accountId],
      );
      await client.query('COMMIT');
      respondOk(ctx.registry, conn, op, seq, { cityId, itemTruceUntil: null, itemTruceNextAt: nextAt?.toISOString() ?? null });
    } else {
      const existing = activeAt(city.truce_until, now) ?? activeAt(account.self_truce_until, now) ?? active;
      if (existing) {
        return await reject('ITEM_TRUCE_ACTIVE', { until: existing.toISOString() });
      }
      if (nextAt) {
        return await reject('ITEM_TRUCE_COOLDOWN', { nextAvailableAt: nextAt.toISOString() });
      }
      // 包括当前坐标的盲打（有效的去程）、过往版本的 attack；NPC / 势力走各自表。
      const incoming = await client.query(
        `SELECT 1 FROM marches WHERE account_id <> $1 AND x = $2 AND y = $3 AND status = 'marching'
           AND purpose IN ('plunder', 'occupy', 'attack', 'scout') AND NOT fog_denied LIMIT 1`,
        [accountId, city.x, city.y],
      );
      if (incoming.rowCount) {
        return await reject('ITEM_TRUCE_INCOMING');
      }
      if (!city.is_main) {
        const techs = await loadTechLevels(client, accountId);
        const durability = settleDurability(city.durability, city.durability_settled_at, city.truce_until, now, repairPercent(techs));
        if (durability < 100) {
          return await reject('ITEM_TRUCE_DURABILITY', { durability });
        }
      }
      if (count === 0) {
        return await reject('INSUFFICIENT_ITEM', { itemId: 'truce_card', count });
      }
      const used = await consumeItem(client, accountId, 'truce_card', 1, 'city_truce');
      if (!used.ok) {
        return await reject('INSUFFICIENT_ITEM', { itemId: 'truce_card', count: used.count });
      }
      const until = new Date(now.getTime() + scaledMs(ITEM_TRUCE_MS));
      const cooldown = new Date(now.getTime() + scaledMs(ITEM_TRUCE_COOLDOWN_MS));
      await client.query(
        `UPDATE accounts SET item_truce_city_id = $2, item_truce_until = $3, item_truce_next_at = $4 WHERE id = $1`,
        [accountId, cityId, until, cooldown],
      );
      await client.query('COMMIT');
      respondOk(ctx.registry, conn, op, seq, {
        itemId: 'truce_card', cityId, count: used.count, paidCount: used.paidCount,
        itemTruceUntil: until.toISOString(), itemTruceNextAt: cooldown.toISOString(),
      });
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  ctx.registry.broadcast(accountId, { op: Op.PUSH_CITY_STATE, push: true, data: { reason: 'item_truce_changed', cityId } });
  await pushItemsState(ctx, accountId);
}
