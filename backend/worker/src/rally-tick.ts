// Worker 联盟集结周期任务（v167，AISLG-348）：二段行军推进。
// 0. 第一段到达（marching_to_rally 且 gather_arrive_at <= now()）：推进为 arrived 并全盟推送；
// 1. 待命超时（gathering 且 expires_at <= now()）：自动解散并让各成员真实返程/本城退兵；
// 2. 第二段到达（marching 且 arrive_at <= now()）：按目标类型分发合并战斗结算。

import { checkoutSettlement } from './settlement-client';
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

export async function processAllianceRallies(
  pool: pg.Pool,
): Promise<{ arrived: number; expired: number; resolved: number }> {
  let arrived = 0;
  let expired = 0;
  let resolved = 0;

  // 0) 第一段：到期赶往集合点的成员推进为 arrived
  const arrClient = await pool.connect();
  try {
    await arrClient.query('BEGIN');
    const dueArr = await arrClient.query(
      `UPDATE alliance_rally_members m
       SET status = 'arrived'
       FROM alliance_rallies r
       WHERE m.rally_id = r.id
         AND r.status = 'gathering'
         AND m.status = 'marching_to_rally'
         AND m.gather_arrive_at <= now()
       RETURNING r.id AS rally_id, r.alliance_id AS alliance_id`,
    );
    arrived = dueArr.rowCount ?? 0;
    const seen = new Set<string>();
    for (const row of dueArr.rows as Array<{ rally_id: string; alliance_id: string }>) {
      if (seen.has(row.rally_id)) continue;
      seen.add(row.rally_id);
      await notifyAllianceRally(arrClient, row.alliance_id, row.rally_id, 'member_arrived', 'gathering');
    }
    await arrClient.query('COMMIT');
  } catch (err) {
    await arrClient.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    arrClient.release();
  }

  // 1) 过期待命集结（集合点本城退兵，其余真实返程）
  const expiry = await checkoutSettlement(pool, 'rally_expire');
  const expClient = expiry.client;
  const expReturnAccounts = new Set<string>();
  try {
    await expClient.query('BEGIN');
    const nowRes = await expClient.query(`SELECT now() AS now`);
    const now = nowRes.rows[0].now as Date;
    const dueExp = await expClient.query(
      `SELECT * FROM alliance_rallies
       WHERE status = 'gathering' AND expires_at <= now()
       ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [BATCH_LIMIT],
    );
    for (const rally of dueExp.rows as RallyRow[]) {
      const affected = await disbandRallyTx(expClient, rally, 'expired', now);
      for (const id of affected) expReturnAccounts.add(id);
      await notifyAllianceRally(expClient, rally.alliance_id, rally.id, 'expired', 'expired');
      expired += 1;
    }
    await expiry.commit();
    for (const accountId of expReturnAccounts) {
      await expClient.query('SELECT pg_notify($1, $2)', [
        NOTIFY_CHANNEL,
        JSON.stringify({ reason: 'march_resolved', accountId }),
      ]);
    }
  } catch (err) {
    await expiry.failed(err);
    throw err;
  } finally {
    expClient.release();
  }

  // 2) 到期总攻集结
  const resolution = await checkoutSettlement(pool, 'rally_resolve');
  const resClient = resolution.client;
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
    await resolution.commit();
    for (const payload of notifies) {
      await resClient.query('SELECT pg_notify($1, $2)', [NOTIFY_CHANNEL, JSON.stringify(payload)]);
    }
    for (const accountId of marchRefreshAccounts) {
      await resClient.query('SELECT pg_notify($1, $2)', [
        NOTIFY_CHANNEL,
        JSON.stringify({ reason: 'march_resolved', accountId }),
      ]);
    }
  } catch (err) {
    await resolution.failed(err);
    throw err;
  } finally {
    resClient.release();
  }
  return { arrived, expired, resolved };
}
