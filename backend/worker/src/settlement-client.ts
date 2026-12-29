// AISLG-371：事务和提交后的通知共用一次借用，失败诊断不记录 SQL 或业务参数。
import type pg from 'pg';
import { dbErrorReason } from '../../common/src/db-diag';
import { diagLogThrottled } from '../../common/src/diag-log';

export async function checkoutSettlement(pool: pg.Pool, task: string) {
  const start = performance.now();
  let client: pg.PoolClient;
  let committed = false;
  function report(stage: string, err: unknown) {
    const reason = dbErrorReason(err);
    diagLogThrottled(`settlement:${task}:${stage}:${reason}`, 10000, 'worker-settlement',
      `task=${task} stage=${stage} reason=${reason} elapsed_ms=${Math.round(performance.now() - start)} waiting=${pool.waitingCount}`, 'warn');
  }
  try {
    client = await pool.connect();
  } catch (err) {
    report('checkout', err);
    throw err;
  }
  const wait = Math.round(performance.now() - start);
  if (wait >= 100) {
    diagLogThrottled('settlement-wait:' + task, 10000, 'worker-settlement',
      `task=${task} pool_ms=${wait} waiting=${pool.waitingCount}`, 'warn');
  }
  return {
    client,
    async commit() {
      await client.query('COMMIT');
      committed = true;
    },
    async failed(err: unknown) {
      report(committed ? 'notify' : 'transaction', err);
      if (!committed) await client.query('ROLLBACK').catch(() => undefined);
    },
  };
}
