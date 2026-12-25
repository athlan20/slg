// 通商令的存取（AISLG-349，v168）：accounts.trade_permit_until（本赛季生效截止时刻，null = 未生效）。
// 规则（本赛季有效、不可叠加、换季清空）见 items.ts 的 tradePermitNext。

import type pg from 'pg';

type Queryable = pg.Pool | pg.PoolClient;

/** 账号的通商令生效截止时刻（已过期或未启用返回 null；以数据库 now() 为准） */
export async function loadTradePermitUntil(q: Queryable, accountId: string): Promise<Date | null> {
  const res = await q.query(
    `SELECT trade_permit_until FROM accounts WHERE id = $1 AND trade_permit_until > now()`,
    [accountId],
  );
  const row = res.rows[0] as { trade_permit_until: Date } | undefined;
  return row ? row.trade_permit_until : null;
}

/** 加锁读状态与数据库当前时间（事务内；锁序：先 user_items 再 accounts） */
export async function lockTradePermit(
  client: pg.PoolClient,
  accountId: string,
): Promise<{ until: Date | null; now: Date }> {
  const res = await client.query(
    `SELECT trade_permit_until, now() AS now FROM accounts WHERE id = $1 FOR UPDATE`,
    [accountId],
  );
  const row = res.rows[0] as { trade_permit_until: Date | null; now: Date } | undefined;
  return { until: row?.trade_permit_until ?? null, now: row?.now ?? new Date() };
}

/** 写入通商令截止时刻（事务内，已持有 accounts 行锁） */
export async function setTradePermitUntil(client: pg.PoolClient, accountId: string, until: Date): Promise<void> {
  await client.query(`UPDATE accounts SET trade_permit_until = $2 WHERE id = $1`, [accountId, until]);
}
