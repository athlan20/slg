// 能工巧匠令每日使用额度的读写（AISLG-363）。
// 表结构见 artisan-order-schema.ts；规则常量见 artisan-order.ts。
// 额度按账号 + 游戏日独立记录（本道具自己的表，与其它道具独立计数）。
// 写操作必须在调用方事务内执行；行锁保证同账号同日并发使用不会超过上限。

import type pg from 'pg';
import {
  ARTISAN_ORDER_DAILY_LIMIT,
  artisanOrderDailyView,
  artisanOrderDay,
  type ArtisanOrderDailyView,
} from './artisan-order';

type Queryable = pg.Pool | pg.PoolClient;

/** 取数据库当前时刻（无有效行时回落 JS 时钟） */
async function dbNow(q: Queryable): Promise<Date> {
  const res = await q.query(`SELECT now() AS now`);
  const raw = res.rowCount ? (res.rows[0] as { now?: Date | string }).now : undefined;
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw;
  }
  if (typeof raw === 'string') {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return new Date();
}

/** 读取账号当前游戏日的能工巧匠令已用次数与剩余额度（只读；跨日视为 0） */
export async function loadArtisanOrderDaily(
  q: Queryable,
  accountId: string,
  now?: Date,
): Promise<ArtisanOrderDailyView> {
  const at = now ?? (await dbNow(q));
  const day = artisanOrderDay(at);
  const res = await q.query(
    `SELECT uses FROM artisan_order_daily_uses WHERE account_id = $1 AND day = $2`,
    [accountId, day],
  );
  const used = res.rowCount ? Math.max(0, Number((res.rows[0] as { uses: number | string }).uses)) : 0;
  return artisanOrderDailyView(used, at);
}

export interface ArtisanOrderQuotaResult {
  ok: boolean;
  used: number;
  view: ArtisanOrderDailyView;
}

/**
 * 在事务内预占 1 次当日额度（行锁下读取并递增；达到上限返回 ok=false 且不递增）。
 * 调用方若后续失败须 ROLLBACK，额度随之回滚。调用前应已锁住 user_items（统一锁序）。
 */
export async function reserveArtisanOrderUse(
  client: pg.PoolClient,
  accountId: string,
  now: Date,
  limit: number = ARTISAN_ORDER_DAILY_LIMIT,
): Promise<ArtisanOrderQuotaResult> {
  const day = artisanOrderDay(now);
  await client.query(
    `INSERT INTO artisan_order_daily_uses (account_id, day, uses) VALUES ($1, $2, 0)
     ON CONFLICT (account_id, day) DO NOTHING`,
    [accountId, day],
  );
  const res = await client.query(
    `SELECT uses FROM artisan_order_daily_uses WHERE account_id = $1 AND day = $2 FOR UPDATE`,
    [accountId, day],
  );
  const used = res.rowCount ? Math.max(0, Number((res.rows[0] as { uses: number | string }).uses)) : 0;
  if (used >= limit) {
    return { ok: false, used, view: artisanOrderDailyView(used, now) };
  }
  const next = used + 1;
  await client.query(
    `UPDATE artisan_order_daily_uses SET uses = $3 WHERE account_id = $1 AND day = $2`,
    [accountId, day, next],
  );
  return { ok: true, used: next, view: artisanOrderDailyView(next, now) };
}
