// 幕僚令的存取（AISLG-291 / AISLG-292 / AISLG-344）：accounts.agent_slot_count（额外条数）+ agent_slot_until（统一到期时刻）。
// 规则（每张 +1 条、封顶 10 条、有效期对齐本赛季结束时间、换季清空）见 items.ts 的 advisorOrderNext。名额判定见 api/src/agent-conn-limit.ts。

import type pg from 'pg';

type Queryable = pg.Pool | pg.PoolClient;

export interface AgentSlotState {
  /** 记录的额外条数（未按基础上限截断；未生效时为 0） */
  count: number;
  /** 到期时刻；无记录或已过期为 null */
  until: Date | null;
}

/** 账号的幕僚令状态（过期视为 count 0 / until null；以数据库 now() 为准，避免两台机器时钟不一致） */
export async function loadAgentSlot(q: Queryable, accountId: string): Promise<AgentSlotState> {
  const res = await q.query(
    `SELECT agent_slot_count, agent_slot_until FROM accounts WHERE id = $1 AND agent_slot_until > now()`,
    [accountId],
  );
  const row = res.rows[0] as { agent_slot_count: number; agent_slot_until: Date } | undefined;
  return row ? { count: row.agent_slot_count, until: row.agent_slot_until } : { count: 0, until: null };
}

/** 加锁读状态与数据库当前时间（事务内；锁序：先 user_items 再 accounts）；返回原始记录，是否过期由调用方按 now 判断 */
export async function lockAgentSlot(
  client: pg.PoolClient,
  accountId: string,
): Promise<{ count: number; until: Date | null; now: Date }> {
  const res = await client.query(
    `SELECT agent_slot_count, agent_slot_until, now() AS now FROM accounts WHERE id = $1 FOR UPDATE`,
    [accountId],
  );
  const row = res.rows[0] as { agent_slot_count: number; agent_slot_until: Date | null; now: Date } | undefined;
  return { count: row?.agent_slot_count ?? 0, until: row?.agent_slot_until ?? null, now: row?.now ?? new Date() };
}

/** 写入新状态（事务内，已持有 accounts 行锁） */
export async function setAgentSlot(client: pg.PoolClient, accountId: string, count: number, until: Date): Promise<void> {
  await client.query(`UPDATE accounts SET agent_slot_count = $2, agent_slot_until = $3 WHERE id = $1`, [accountId, count, until]);
}
