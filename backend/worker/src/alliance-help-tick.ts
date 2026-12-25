// Worker 联盟资源求助过期清理（v168，AISLG-350）：
// 每 10 秒清理一次超过 12 小时未募满的求助单，并经 pg_notify 推送 PUSH_ALLIANCE_HELP（已发出商队照常送达）。

import type pg from 'pg';
import { expireDueHelps, notifyAllianceHelp } from '../../common/src/alliance-help-db';

export const ALLIANCE_HELP_TICK_MS = 10_000;

let lastRunMs = 0;

export async function processAllianceHelps(pool: pg.Pool, nowMs: number = Date.now()): Promise<number> {
  if (nowMs - lastRunMs < ALLIANCE_HELP_TICK_MS) {
    return 0;
  }
  lastRunMs = nowMs;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const expired = await expireDueHelps(client, undefined, 50);
    for (const item of expired) {
      await notifyAllianceHelp(client, item.allianceId, item.id, 'expired', 'expired');
    }
    await client.query('COMMIT');
    return expired.length;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
