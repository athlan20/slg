// 执政令按真实时间独立生效。保留历史区间，供离线分城延迟结算，区间左闭右开。
import type pg from 'pg';

export const GOVERNANCE_MAX = 3;
export const GOVERNANCE_DAYS = 7;
export const GOVERNANCE_RECOVERY = 0.2;
type Queryable = pg.Pool | pg.PoolClient;
interface Term { starts_at: Date; expires_at: Date }

export function governedMultiplier(base: number, count: number): number {
  return base + (1 - base) * GOVERNANCE_RECOVERY * Math.min(GOVERNANCE_MAX, Math.max(0, count));
}

export async function activeGovernance(q: Queryable, id: string, at?: Date): Promise<string[]> {
  const result = await q.query<Term>(
    `SELECT expires_at FROM governance_orders WHERE account_id=$1
     AND starts_at <= COALESCE($2, now()) AND expires_at > COALESCE($2, now()) ORDER BY expires_at`,
    [id, at ?? null],
  );
  return result.rows.map(row => row.expires_at.toISOString());
}

/** consumeItem 已锁定该账号的执政令库存。串行检查层数，满层由调用者回滚扣减。 */
export async function activateGovernance(client: pg.PoolClient, id: string): Promise<string[] | null> {
  const { rows } = await client.query<{ at: Date }>('SELECT clock_timestamp() AS at');
  const at = rows[0].at;
  const active = await activeGovernance(client, id, at);
  if (active.length >= GOVERNANCE_MAX) return null;
  const until = new Date(at.getTime() + GOVERNANCE_DAYS * 86_400_000);
  await client.query('INSERT INTO governance_orders(account_id, starts_at, expires_at) VALUES ($1,$2,$3)', [id, at, until]);
  return [...active, until.toISOString()];
}

export interface ProductionPeriod { end: Date; multiplier: number }

/** 只在层数可能变化处切分。档位系数在恢复损失后单独乘，不能用令消除档位差异。 */
export async function governancePeriods(
  q: Queryable, id: string, from: Date, to: Date, tier: number, base: number,
): Promise<ProductionPeriod[]> {
  const { rows } = await q.query<Term>(
    `SELECT starts_at, expires_at FROM governance_orders
     WHERE account_id=$1 AND expires_at > $2 AND starts_at < $3`, [id, from, to],
  );
  const cuts = new Set<number>([to.getTime()]);
  for (const row of rows) {
    for (const at of [row.starts_at, row.expires_at]) {
      if (at > from && at < to) cuts.add(at.getTime());
    }
  }
  let start = from;
  return [...cuts].sort((a, b) => a - b).map(ms => {
    const count = rows.filter(row => row.starts_at <= start && row.expires_at > start).length;
    start = new Date(ms);
    return { end: start, multiplier: tier * governedMultiplier(base, count) };
  });
}
