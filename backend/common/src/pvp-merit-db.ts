// 战功榜的落库（v129，AISLG-302）：每日计数（攻方 × 守方账号 × 日）与账号累计战功。
// 存储：accounts.pvp_merit / pvp_merit_at（同分先达到者在前）+ 表 pvp_merit_daily（随换季清空），
// 见 db.ts 的迁移（只加列、只建表）。读写都在调用方（Worker 攻破结算）的事务里。

import pg from 'pg';
import { arenaDayIndex } from './arena';
import { PVP_MERIT_DAILY_PAIR_CAP, pvpMeritBase, pvpMeritOf, type PvpMeritInput } from './pvp-merit';

/** 一次结算的战功结果：gained 为实际入账；capped 表示本次本应计分但已超每日上限 */
export interface PvpMeritAward {
  gained: number;
  capped: boolean;
}

/**
 * 记战功：本次有分可得时占用一次「攻方 × 守方 × 日」的计数（前 3 次计分，之后 capped）。
 * 本次没有分（输 / 空城且未夺城）不占用计数。单条 UPSERT 保证并发安全。必须在结算事务内调用。
 */
export async function awardPvpMerit(
  client: pg.PoolClient,
  attackerAccountId: string,
  defenderAccountId: string,
  input: PvpMeritInput,
  now: Date,
): Promise<PvpMeritAward> {
  if (pvpMeritBase(input) <= 0) {
    return { gained: 0, capped: false };
  }
  const day = arenaDayIndex(now);
  const used = await client.query(
    `INSERT INTO pvp_merit_daily (attacker_id, defender_id, day, count) VALUES ($1, $2, $3, 1)
     ON CONFLICT (attacker_id, defender_id, day) DO UPDATE SET count = pvp_merit_daily.count + 1
       WHERE pvp_merit_daily.count < $4
     RETURNING count`,
    [attackerAccountId, defenderAccountId, day, PVP_MERIT_DAILY_PAIR_CAP],
  );
  if (!used.rowCount) {
    return { gained: 0, capped: true };
  }
  const gained = pvpMeritOf(input);
  if (gained > 0) {
    await client.query(
      `UPDATE accounts SET pvp_merit = pvp_merit + $2, pvp_merit_at = $3 WHERE id = $1`,
      [attackerAccountId, gained, now],
    );
  }
  return { gained, capped: false };
}

/** 战报补字段（jsonb 合并追加）：本次战功与是否超每日上限；两者都为空时不写 */
export async function patchBattleReportMerit(
  client: pg.PoolClient,
  reportId: number,
  award: PvpMeritAward,
): Promise<void> {
  const fields: Record<string, unknown> = {};
  if (award.gained > 0) {
    fields.pvpMerit = award.gained;
  }
  if (award.capped) {
    fields.pvpMeritCapped = true;
  }
  if (Object.keys(fields).length === 0) {
    return;
  }
  await client.query(`UPDATE battle_reports SET detail = detail || $2::jsonb WHERE id = $1`, [reportId, JSON.stringify(fields)]);
}
