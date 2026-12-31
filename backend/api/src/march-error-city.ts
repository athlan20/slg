import type pg from 'pg';
import { phase } from '../../common/src/perf';
import { loadCityState } from './city-state-read';
import { marchStage } from './march-diagnostics';

/** 拒绝出征/侦察后，调用方须先 ROLLBACK 并释放写连接，再通过 readPoolOf(ctx) 调用本函数，
 *  走无锁只读快照回查城池状态（不再占用写池开启二次 FOR UPDATE 事务）。 */
export function loadMarchErrorCity(
  pool: pg.Pool,
  accountId: string,
  cityId?: string,
) {
  marchStage('error_state');
  return phase('error_state_ms', () => loadCityState(pool, accountId, cityId));
}
