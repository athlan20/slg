// 幕僚令的存取（AISLG-291，v126）：accounts.agent_slot_until 的读取与续期。
// 规则（时长、顺延、28 天上限）见 items.ts 的 advisorOrderNextUntil。名额判定见 api/src/agent-conn-limit.ts。

import type pg from 'pg';

type Queryable = pg.Pool | pg.PoolClient;

/** 账号的幕僚令到期时刻（无记录或已过期返回 null；以数据库 now() 为准，避免两台机器时钟不一致） */
export async function loadAgentSlotUntil(q: Queryable, accountId: string): Promise<Date | null> {
  const res = await q.query(
    `SELECT agent_slot_until FROM accounts WHERE id = $1 AND agent_slot_until > now()`,
    [accountId],
  );
  const row = res.rows[0] as { agent_slot_until: Date } | undefined;
  return row ? row.agent_slot_until : null;
}

/** 加锁读到期时刻与数据库当前时间（事务内；锁序：先 user_items 再 accounts） */
export async function lockAgentSlotUntil(
  client: pg.PoolClient,
  accountId: string,
): Promise<{ until: Date | null; now: Date }> {
  const res = await client.query(
    `SELECT agent_slot_until, now() AS now FROM accounts WHERE id = $1 FOR UPDATE`,
    [accountId],
  );
  const row = res.rows[0] as { agent_slot_until: Date | null; now: Date } | undefined;
  return { until: row?.agent_slot_until ?? null, now: row?.now ?? new Date() };
}

/** 写入新的到期时刻（事务内，已持有 accounts 行锁） */
export async function setAgentSlotUntil(client: pg.PoolClient, accountId: string, until: Date): Promise<void> {
  await client.query(`UPDATE accounts SET agent_slot_until = $2 WHERE id = $1`, [accountId, until]);
}
