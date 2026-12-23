// Worker 联盟集结周期任务（v167，AISLG-348）：
// 1. 待命超时（gathering 且 expires_at <= now()）：自动解散并退还全部兵力；
// 2. 同步到达（marching 且 arrive_at <= now()）：按目标类型分发合并战斗结算；
// 提交后统一经 pg_notify 通知 API 推送 PUSH_ALLIANCE_RALLY / 战报 / 地块变化。

import type pg from 'pg';
import { NOTIFY_CHANNEL } from '../../common/src/db';
import {
  disbandRallyTx,
  loadRallyMembers,
  notifyAllianceRally,
  type RallyRow,
} from '../../common/src/alliance-rally-db';
import { settleOwnerCity, type TileNotify } from './tick-shared';
import { resolveRallyVsPlayerBranch } from './rally-battle-city';
import { resolveRallyVsFactionLair, resolveRallyVsNpcCity } from './rally-battle-npc';
import { abortRallyToReturn } from './rally-battle';

const BATCH_LIMIT = 20;

export async function processAllianceRallies(pool: pg.Pool): Promise<{ expired: number; resolved: number }> {
  let expired = 0;
  let resolved = 0;

  // 1) 过期待命集结
  const expClient = await pool.connect();
  try {
    await expClient.query('BEGIN');
    const dueExp = await expClient.query(
      `SELECT * FROM alliance_rallies
       WHERE status = 'gathering' AND expires_at <= now()
       ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [BATCH_LIMIT],
    );
    for (const rally of dueExp.rows as RallyRow[]) {
      await disbandRallyTx(expClient, rally, 'expired');
      await notifyAllianceRally(expClient, rally.alliance_id, rally.id, 'expired', 'expired');
      expired += 1;
    }
    await expClient.query('COMMIT');
  } catch (err) {
    await expClient.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    expClient.release();
  }

  // 2) 到期总攻集结
  const resClient = await pool.connect();
  const notifies: TileNotify[] = [];
  const marchRefreshAccounts = new Set<string>();
  try {
    await resClient.query('BEGIN');
    const nowRes = await resClient.query(`SELECT now() AS now`);
    const now = nowRes.rows[0].now as Date;
    const dueMarch = await resClient.query(
      `SELECT * FROM alliance_rallies
       WHERE status = 'marching' AND arrive_at <= now()
       ORDER BY arrive_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [BATCH_LIMIT],
    );
    for (const rally of dueMarch.rows as RallyRow[]) {
      const members = await loadRallyMembers(resClient, rally.id);
      if (members.length === 0) {
        await resClient.query(
          `UPDATE alliance_rallies SET status = 'resolved', resolved_at = now() WHERE id = $1`,
          [rally.id],
        );
        await notifyAllianceRally(resClient, rally.alliance_id, rally.id, 'resolved', 'resolved');
        resolved += 1;
        continue;
      }
      // 锁序：cities（按 id 升序）→ world_tiles
      const cityIds = [...new Set(members.map((m) => m.from_city_id))];
      if (rally.target_city_id && !cityIds.includes(rally.target_city_id)) {
        cityIds.push(rally.target_city_id);
      }
      cityIds.sort();
      for (const cid of cityIds) {
        await settleOwnerCity(resClient, cid, rally.arrive_at ?? now);
      }
      let affected: string[];
      if (rally.target_kind === 'player_branch') {
        affected = await resolveRallyVsPlayerBranch(resClient, rally, members, now, notifies);
      } else if (rally.target_kind === 'npc_city') {
        affected = await resolveRallyVsNpcCity(resClient, rally, members, now, notifies);
      } else if (rally.target_kind === 'faction_lair') {
        affected = await resolveRallyVsFactionLair(resClient, rally, members, now, notifies);
      } else {
        affected = await abortRallyToReturn(resClient, rally, members, 'target_gone', now);
      }
      for (const id of affected) marchRefreshAccounts.add(id);
      await notifyAllianceRally(resClient, rally.alliance_id, rally.id, 'resolved', 'resolved');
      resolved += 1;
    }
    await resClient.query('COMMIT');
    for (const payload of notifies) {
      await pool.query('SELECT pg_notify($1, $2)', [NOTIFY_CHANNEL, JSON.stringify(payload)]);
    }
    for (const accountId of marchRefreshAccounts) {
      await pool.query('SELECT pg_notify($1, $2)', [
        NOTIFY_CHANNEL,
        JSON.stringify({ reason: 'march_resolved', accountId }),
      ]);
    }
  } catch (err) {
    await resClient.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    resClient.release();
  }
  return { expired, resolved };
}
