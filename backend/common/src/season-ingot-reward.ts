// 综合战力榜前 10 名换季送元宝（v119，AISLG-271，2026-11-28 改定）：这是全赛季**唯一的数值奖励**，
// 其他榜不发元宝，也不给资源 / 兵 / 道具 / 加成。名次来源是换季归档时 season_archives 里 kind = power 的名次
// （与发称号、进名人堂同一份快照），第 k 名得 (11 − k) × 100：1000 / 900 / … / 100，每季合计最多 5,500。
// 名次不顺延：只有 rank 1..10 有名额，account_id 为空的行跳过（不发、也不顺延给第 11 名）。
// 元宝与充值 / 兑换码是同一个账户（accounts.ingot），不随换季清零。
// 本文件只有规则与读取：纯函数 powerIngotForRank 在这里，写库（grantIngot）在 worker/src/season-ingot-reward.ts。

import type pg from 'pg';
import type { IngotRewardView } from './protocol-season';

/** INGOT_GRANTED 事件里的 reason：与充值（topup）、兑换码（redeem_code）区分开 */
export const SEASON_POWER_REWARD_REASON = 'season_power_reward';
/** 有名额的名次上限 */
export const SEASON_POWER_REWARD_TOP_N = 10;
/** 每降一名少发的元宝数 */
export const SEASON_POWER_REWARD_STEP = 100;

/**
 * 名次 → 元宝数额（纯函数；名次不在 1..10 返回 null，所以顺延不会意外发生）。
 * 第 k 名 = (TOP_N + 1 − k) × STEP：第 1 名 1000、第 10 名 100。
 */
export function powerIngotForRank(rank: number): number | null {
  if (!Number.isInteger(rank) || rank < 1 || rank > SEASON_POWER_REWARD_TOP_N) {
    return null;
  }
  return (SEASON_POWER_REWARD_TOP_N + 1 - rank) * SEASON_POWER_REWARD_STEP;
}

/** 一季最多发出去的元宝（10 个名次都有人）：5,500，展示与单测用 */
export const SEASON_POWER_REWARD_MAX_TOTAL = Array.from(
  { length: SEASON_POWER_REWARD_TOP_N },
  (_, index) => powerIngotForRank(index + 1) ?? 0,
).reduce((sum, amount) => sum + amount, 0);

/** settings 里记「第一次发战力榜元宝的赛季」的键（之前的赛季归档有名次但没发过元宝） */
export const SEASON_POWER_REWARD_FROM_KEY = 'season_power_reward_from';

/**
 * 本账号历次赛季拿到的战力榜元宝（GET_SEASON 的 myIngotRewards）。
 * 不从 events 读：events 换季清空，只能留住最近一季。改从跨季保留的 season_archives（kind = power、
 * rank ≤ 10）按名次算数额，只算 settings[season_power_reward_from] 记下的首发赛季及以后（之前的赛季没发过）。
 * 数额规则与发放同一个 powerIngotForRank，所以与实际入账一致。最新的赛季在前。
 */
export async function loadSeasonPowerIngotRewards(
  db: pg.Pool | pg.PoolClient,
  accountId: string,
): Promise<IngotRewardView[]> {
  const res = await db.query(
    `SELECT a.season_id, a.rank
     FROM season_archives a
     JOIN settings s ON s.key = $3 AND (s.value->>'seasonId') ~ '^[0-9]+$'
     WHERE a.account_id = $1 AND a.kind = 'power' AND a.rank <= $2
       AND a.season_id >= (s.value->>'seasonId')::int
     ORDER BY a.season_id DESC`,
    [accountId, SEASON_POWER_REWARD_TOP_N, SEASON_POWER_REWARD_FROM_KEY],
  );
  return (res.rows as Array<{ season_id: number | string; rank: number | string }>).flatMap((row) => {
    const rank = Number(row.rank);
    const amount = powerIngotForRank(rank);
    return amount === null ? [] : [{ seasonId: Number(row.season_id), rank, amount }];
  });
}
