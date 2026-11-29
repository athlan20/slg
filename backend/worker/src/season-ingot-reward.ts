// 综合战力榜前 10 名换季送元宝（v119，AISLG-271）：换季事务里按归档名次把元宝发到 accounts.ingot，
// 走现有的 grantIngot（common/src/ingot-db.ts，reason = season_power_reward），元宝与充值 / 兑换码同账户、
// 不随换季清零。数额规则（名次 → 元宝）在 common/src/season-ingot-reward.ts，这里只负责落库与防重复。
// 名次来源是 season_archives 里 kind = power 的名次——与发称号、进名人堂同一份快照；account_id 为空的行跳过，
// 名次不顺延（第 11 名及以后不发，缺人的名次也不会补给后一名）。
// 防重复：归档本身每季只跑一次；发放前再按 (account_id, seasonId, reason) 查 INGOT_GRANTED 事件，
// 已经发过的账号跳过，保证重跑不会重复发。
// 调用位置在 season-reset.ts 的**清表之后**（不是 archiveSeason 里）：events 在 RESET_TABLES 里，写在清表之前
// 会被同一事务的 TRUNCATE 清掉，玩家看不到「第 N 赛季综合战力第 k 名」的事件，防重复也查不到凭据。
// 归档行（season_archives）跨季保留，所以清表之后再读名次仍是本季那份快照。

import type pg from 'pg';
import { grantIngot } from '../../common/src/ingot-db';
import { EventType } from '../../common/src/protocol-city';
import {
  powerIngotForRank,
  SEASON_POWER_REWARD_FROM_KEY,
  SEASON_POWER_REWARD_REASON,
  SEASON_POWER_REWARD_TOP_N,
} from '../../common/src/season-ingot-reward';

/**
 * 发放某赛季综合战力榜前 10 名的元宝（调用方事务内；同一事务里重跑不会重复发）。
 * 每笔都写一条 INGOT_GRANTED 事件，detail = { reason, seasonId, rank, amount, balance }。
 */
export async function grantSeasonPowerIngotRewards(client: pg.PoolClient, seasonId: number): Promise<void> {
  // 记下首发赛季（只写一次）：「我的荣誉」的元宝历史从这季起按归档名次算（events 换季清空，不能当历史）
  await client.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (key) DO NOTHING`,
    [SEASON_POWER_REWARD_FROM_KEY, JSON.stringify({ seasonId })],
  );
  const archived = await client.query(
    `SELECT rank, account_id FROM season_archives
     WHERE season_id = $1 AND kind = 'power' AND rank <= $2 AND account_id IS NOT NULL
     ORDER BY rank`,
    [seasonId, SEASON_POWER_REWARD_TOP_N],
  );
  const rows = archived.rows as Array<{ rank: number | string; account_id: string }>;
  if (rows.length === 0) {
    return;
  }
  const granted = await client.query(
    `SELECT DISTINCT account_id FROM events
     WHERE type = $1 AND detail->>'reason' = $2 AND detail->>'seasonId' = $3 AND account_id = ANY($4::uuid[])`,
    [EventType.INGOT_GRANTED, SEASON_POWER_REWARD_REASON, String(seasonId), rows.map((row) => row.account_id)],
  );
  const alreadyGranted = new Set((granted.rows as Array<{ account_id: string }>).map((row) => row.account_id));
  for (const row of rows) {
    const rank = Number(row.rank);
    const amount = powerIngotForRank(rank);
    if (amount === null || alreadyGranted.has(row.account_id)) {
      continue;
    }
    await grantIngot(client, row.account_id, amount, SEASON_POWER_REWARD_REASON, { seasonId, rank });
  }
}