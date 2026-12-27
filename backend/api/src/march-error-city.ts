import { marchStage } from './march-diagnostics';
import type pg from 'pg';
import { phase } from '../../common/src/perf';
import { lockCitySnapshot, toCityView } from './views';

/** 拒绝出征/侦察、原事务回滚后，在同一连接的新事务中读取完整快照。
 * 调用方仍负责异常回滚及释放连接，避免持有写池连接时再借一条。 */
export function loadMarchErrorCity(client: pg.PoolClient, accountId: string) {
  marchStage('error_state');
  return phase('error_state_ms', async () => {
    await client.query('BEGIN');
    const snap = await lockCitySnapshot(client, accountId);
    await client.query('COMMIT');
    return snap ? toCityView(snap) : null;
  });
}
