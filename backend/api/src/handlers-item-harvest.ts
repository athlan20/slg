// 丰收令使用处理（AISLG-364，v171）：USE_ITEM（op 159）itemId = 'harvest_order'。
// 目标二选一：data.cityId（本账号城池，含主城 / 分城）或 data.x + data.y（本账号已占领的野地）。
// 每日额度按账号 + 游戏日 + 道具 id 统计 ITEM_USED 事件（与其它道具独立），账号行锁串行化并发，
// 校验通过才 consumeItem（失败回滚，不扣道具）。锁序：目标城池 → 目标地块 → user_items → accounts → harvest_orders。

import { Op, type ErrorCode } from '../../common/src/protocol';
import { consumeItem, lockItemCount } from '../../common/src/items-db';
import {
  HARVEST_ORDER_DAILY_LIMIT,
  HARVEST_ORDER_DURATION_MS,
  HARVEST_ORDER_EXTEND_MS,
  HARVEST_ORDER_ITEM_ID,
  harvestGameDayRange,
  type HarvestTargetType,
} from '../../common/src/harvest-order';
import { loadHarvestOrderDailyUsed, loadHarvestOrderState } from '../../common/src/harvest-order-db';
import {
  loadArmyFoodUsePerHour,
  loadBuildingLevels,
  settleCityProduction,
  type CityProductionRow,
} from '../../common/src/production';
import { loadTerritory } from '../../common/src/world-db';
import { inWorld } from '../../common/src/world';
import { scaledMs } from '../../common/src/time-scale';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';
import { pushItemsState } from './handlers-items';
import { UUID_RE } from './stratagem-target';

interface LockedCityRow extends CityProductionRow {
  name: string;
  x: number | null;
  y: number | null;
}

export async function handleItemHarvestOrder(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const accountId = conn.accountId as string;
  const rawCityId = data?.cityId;
  const rawX = data?.x;
  const rawY = data?.y;
  const hasCityTarget = rawCityId !== undefined && rawCityId !== null;
  const hasTileTarget = rawX !== undefined || rawY !== undefined;
  if (hasCityTarget === hasTileTarget) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  let targetType: HarvestTargetType;
  let cityId: string;
  let tileX: number | null = null;
  let tileY: number | null = null;
  if (hasCityTarget) {
    if (typeof rawCityId !== 'string' || !UUID_RE.test(rawCityId)) {
      respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
      return;
    }
    targetType = 'city';
    cityId = rawCityId;
  } else {
    if (
      typeof rawX !== 'number' ||
      typeof rawY !== 'number' ||
      !Number.isInteger(rawX) ||
      !Number.isInteger(rawY) ||
      !inWorld(rawX, rawY)
    ) {
      respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
      return;
    }
    targetType = 'tile';
    tileX = rawX;
    tileY = rawY;
    cityId = '';
  }

  const client = await ctx.pool.connect();
  let response:
    | {
        itemId: typeof HARVEST_ORDER_ITEM_ID;
        count: number;
        paidCount: number;
        targetType: HarvestTargetType;
        cityId: string;
        x?: number;
        y?: number;
        harvestOrderUntil: string;
        harvestOrderExtended: boolean;
        harvestOrder: Awaited<ReturnType<typeof loadHarvestOrderState>>;
      }
    | undefined;
  try {
    await client.query('BEGIN');
    const reject = async (code: ErrorCode, extra?: Record<string, unknown>): Promise<void> => {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, code, extra);
    };
    const now = (await client.query('SELECT now() AS now')).rows[0].now as Date;

    let cityRow: LockedCityRow | undefined;
    if (targetType === 'city') {
      const res = await client.query(
        `SELECT id, name, x, y, gold, wood, food, stone, iron,
                settled_at, gold_rem, food_rem, wood_rem, stone_rem, iron_rem,
                population, population_rem
         FROM cities WHERE id = $1 AND account_id = $2 FOR UPDATE`,
        [cityId, accountId],
      );
      cityRow = res.rows[0] as LockedCityRow | undefined;
      if (!cityRow) {
        return await reject('HARVEST_ORDER_TARGET_INVALID', { targetType });
      }
    } else {
      // 锁序 cities → world_tiles：无锁探查地块归属，再锁所属城，最后锁地块并复核
      const probe = await client.query(
        `SELECT owner_city_id, kind FROM world_tiles WHERE x = $1 AND y = $2`,
        [tileX, tileY],
      );
      const ownerCityId = (probe.rows[0] as { owner_city_id: string | null; kind: string } | undefined)?.owner_city_id;
      if (!ownerCityId || (probe.rows[0] as { kind: string }).kind !== 'wilderness') {
        return await reject('HARVEST_ORDER_TARGET_INVALID', { targetType, x: tileX, y: tileY });
      }
      cityId = ownerCityId;
      const res = await client.query(
        `SELECT id, name, x, y, gold, wood, food, stone, iron,
                settled_at, gold_rem, food_rem, wood_rem, stone_rem, iron_rem,
                population, population_rem
         FROM cities WHERE id = $1 AND account_id = $2 FOR UPDATE`,
        [cityId, accountId],
      );
      cityRow = res.rows[0] as LockedCityRow | undefined;
      if (!cityRow) {
        return await reject('HARVEST_ORDER_TARGET_INVALID', { targetType, x: tileX, y: tileY });
      }
      const tileRes = await client.query(
        `SELECT x, y, kind, owner_city_id FROM world_tiles WHERE x = $1 AND y = $2 FOR UPDATE`,
        [tileX, tileY],
      );
      const tile = tileRes.rows[0] as { kind: string; owner_city_id: string | null } | undefined;
      if (!tile || tile.kind !== 'wilderness' || tile.owner_city_id !== cityId) {
        return await reject('HARVEST_ORDER_TARGET_INVALID', { targetType, x: tileX, y: tileY });
      }
    }

    // 先把目标城的生产结算到当前时刻（旧的丰收令按旧区间结算，新效果只从 now 起生效）
    const levels = await loadBuildingLevels(client, cityId);
    const territory = await loadTerritory(client, cityId);
    const armyFood = await loadArmyFoodUsePerHour(client, cityId);
    await settleCityProduction(client, cityRow, levels, now, territory, armyFood);

    // 锁序：user_items → accounts；未持有道具则直接拒绝（不消耗、不改其它数据）
    const have = await lockItemCount(client, accountId, HARVEST_ORDER_ITEM_ID);
    if (have <= 0) {
      return await reject('INSUFFICIENT_ITEM', { itemId: HARVEST_ORDER_ITEM_ID, count: have });
    }
    await client.query(`SELECT id FROM accounts WHERE id = $1 FOR UPDATE`, [accountId]);
    const usedBefore = await loadHarvestOrderDailyUsed(client, accountId, now);
    if (usedBefore >= HARVEST_ORDER_DAILY_LIMIT) {
      const range = harvestGameDayRange(now);
      return await reject('HARVEST_ORDER_DAILY_LIMIT', {
        limit: HARVEST_ORDER_DAILY_LIMIT,
        used: usedBefore,
        remaining: 0,
        resetAt: range.endAt.toISOString(),
      });
    }
    const used = await consumeItem(client, accountId, HARVEST_ORDER_ITEM_ID, 1, 'harvest_order');
    if (!used.ok) {
      return await reject('INSUFFICIENT_ITEM', { itemId: HARVEST_ORDER_ITEM_ID, count: used.count });
    }

    const activeRes =
      targetType === 'city'
        ? await client.query(
            `SELECT id, ends_at FROM harvest_orders
             WHERE account_id = $1 AND target_type = 'city' AND city_id = $2
               AND x IS NULL AND y IS NULL AND ends_at > $3
             ORDER BY ends_at DESC LIMIT 1 FOR UPDATE`,
            [accountId, cityId, now],
          )
        : await client.query(
            `SELECT id, ends_at FROM harvest_orders
             WHERE account_id = $1 AND target_type = 'tile' AND city_id = $2 AND x = $3 AND y = $4
               AND ends_at > $5
             ORDER BY ends_at DESC LIMIT 1 FOR UPDATE`,
            [accountId, cityId, tileX, tileY, now],
          );
    const activeRow = activeRes.rows[0] as { id: string; ends_at: Date } | undefined;
    const extended = Boolean(activeRow);
    let until: Date;
    if (activeRow) {
      until = new Date(activeRow.ends_at.getTime() + scaledMs(HARVEST_ORDER_EXTEND_MS));
      await client.query(
        `UPDATE harvest_orders SET ends_at = $2, updated_at = $3, finalized_at = NULL WHERE id = $1`,
        [activeRow.id, until, now],
      );
    } else {
      until = new Date(now.getTime() + scaledMs(HARVEST_ORDER_DURATION_MS));
      await client.query(
        `INSERT INTO harvest_orders (account_id, target_type, city_id, x, y, starts_at, ends_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $6, $6)`,
        [accountId, targetType, cityId, tileX, tileY, now, until],
      );
    }
    await client.query('COMMIT');
    const harvestOrder = await loadHarvestOrderState(ctx.pool, accountId, now);
    response = {
      itemId: HARVEST_ORDER_ITEM_ID,
      count: used.count,
      paidCount: used.paidCount,
      targetType,
      cityId,
      ...(targetType === 'tile' ? { x: tileX as number, y: tileY as number } : {}),
      harvestOrderUntil: until.toISOString(),
      harvestOrderExtended: extended,
      harvestOrder,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  if (!response) {
    return;
  }
  respondOk(ctx.registry, conn, op, seq, response as unknown as Record<string, unknown>);
  // 同账号其他连接：刷新背包 / 额度与城池产量（单城或野地所属城）
  ctx.registry.broadcast(
    accountId,
    { op: Op.PUSH_CITY_STATE, push: true, data: { reason: 'harvest_changed', cityId: response.cityId } },
    conn,
  );
  await pushItemsState(ctx, accountId, conn);
}
