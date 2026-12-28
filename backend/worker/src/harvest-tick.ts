// 丰收令到期结算（AISLG-364）：到期记录由 Worker 结算一次并把 finalized_at 置位，
// 保证到期提醒 / 城池状态及时刷新；结算本身仍按生效区间（starts_at..ends_at）分段，
// 过期的时段不会多发，未到期的时段不会提前生效。读取侧懒结算与之同口径（幂等）。

import type pg from 'pg';
import { settleOwnerCity } from './tick-shared';

const HARVEST_TICK_BATCH = 50;

export async function processDueHarvestOrders(pool: pg.Pool): Promise<number> {
  const due = await pool.query(
    `SELECT id, city_id FROM harvest_orders
     WHERE ends_at <= now() AND finalized_at IS NULL
     ORDER BY ends_at
     LIMIT $1`,
    [HARVEST_TICK_BATCH],
  );
  let settled = 0;
  for (const row of due.rows as Array<{ id: string; city_id: string }>) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // 锁序：先锁城池（settleOwnerCity）再改生效记录，与 USE_ITEM 一致
      await settleOwnerCity(client, row.city_id);
      const updated = await client.query(
        `UPDATE harvest_orders
         SET finalized_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE id = $1 AND finalized_at IS NULL AND ends_at <= now()`,
        [row.id],
      );
      await client.query('COMMIT');
      if (updated.rowCount) {
        settled += 1;
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      // 单条失败不影响其余记录；下一轮 tick 会再次尝试
      console.error('harvest order settle failed:', row.id, err instanceof Error ? err.message : err);
    } finally {
      client.release();
    }
  }
  return settled;
}
