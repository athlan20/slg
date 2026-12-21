// 道具免战独立于被动免战和账号免费免战。只有原城主可享受当前挂牌的保护。
import type pg from 'pg';
import { activeAt } from './protection';

export const ITEM_TRUCE_MS = 6 * 3600_000;
export const ITEM_TRUCE_COOLDOWN_MS = 24 * 3600_000;

export interface ItemTruceAccountRow {
  item_truce_city_id: string | null;
  item_truce_until: Date | null;
  item_truce_next_at: Date | null;
}

export interface ItemTruceView {
  itemTruceCityId: string | null;
  itemTruceUntil: string | null;
  itemTruceNextAt: string | null;
}

/** 生效城池仍属于当前账号才有效；冷却与城池存亡无关。 */
export async function loadItemTruce(q: pg.Pool | pg.PoolClient, accountId: string): Promise<ItemTruceView> {
  const result = await q.query(
    `SELECT c.id AS item_truce_city_id, a.item_truce_until, a.item_truce_next_at, clock_timestamp() AS now
     FROM accounts a LEFT JOIN cities c ON c.id = a.item_truce_city_id AND c.account_id = a.id
     WHERE a.id = $1`, [accountId],
  );
  const row = result.rows[0] as (ItemTruceAccountRow & { now: Date }) | undefined;
  const until = row?.item_truce_city_id ? activeAt(row.item_truce_until, row.now) : null;
  return {
    itemTruceCityId: until ? row!.item_truce_city_id : null,
    itemTruceUntil: until?.toISOString() ?? null,
    itemTruceNextAt: row ? activeAt(row.item_truce_next_at, row.now)?.toISOString() ?? null : null,
  };
}

export function cityItemTruce(row: ItemTruceAccountRow, cityId: string): Date | null {
  return row.item_truce_city_id === cityId ? row.item_truce_until : null;
}
