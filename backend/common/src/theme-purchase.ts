import type pg from 'pg';
import { spendIngot } from './ingot-db';

const THEME_ID = 'qianli-jiangshan';
export const QIANLI_INGOT_PRICE = 2000;

export async function themePurchaseState(db: pg.Pool | pg.PoolClient, accountId: string) {
  const result = await db.query(
    `SELECT ingot, EXISTS (
       SELECT 1 FROM theme_purchases WHERE account_id = $1 AND theme_id = $2
     ) AS owned FROM accounts WHERE id = $1`,
    [accountId, THEME_ID],
  );
  const row = result.rows[0];
  return { owned: row.owned as boolean, ingot: Number(row.ingot), price: QIANLI_INGOT_PRICE };
}

export async function purchaseTheme(pool: pg.Pool, accountId: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 先串行化同一账号的购买，再读取已提交的权益。重复提交直接返回当前余额。
    await client.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [accountId]);
    const state = await themePurchaseState(client, accountId);
    if (state.owned) {
      await client.query('COMMIT');
      return { ok: true, purchased: false, state } as const;
    }
    const spent = await spendIngot(client, accountId, state.price, 'buy:' + THEME_ID);
    if (!spent.ok) {
      await client.query('ROLLBACK');
      return spent;
    }
    await client.query(
      'INSERT INTO theme_purchases (account_id, theme_id, ingot_cost) VALUES ($1, $2, $3)',
      [accountId, THEME_ID, state.price],
    );
    await client.query('COMMIT');
    return { ok: true, purchased: true, state: { ...state, owned: true, ingot: spent.balance } } as const;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
