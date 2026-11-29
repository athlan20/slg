// 运维脚本：补发某个已结束赛季的综合战力前 10 名元宝（AISLG-276）。
// 换季自动发元宝（AISLG-271，v119）从元宝上线后的第一次换季才开始；上线前已经结束的赛季用这个脚本一次性补发。
// 规则与换季自动发完全一致：名次取 season_archives 里 kind = power 的前 10 名，第 k 名 (11 − k) × 100 元宝，
// account_id 为空的行跳过、名次不顺延；走同一个发放函数（grantIngot，reason = season_power_reward，
// INGOT_GRANTED 事件带 seasonId / rank）。
//
// 防重复：
// - 每个赛季补发成功后在 settings 记一条 season_power_reward_backfill_<赛季号>（settings 跨季保留），
//   有这条标记就拒绝再发——events 换季会清空，只靠事件去重不够；
// - 同一事务里还会按事件去重（与换季自动发同一套逻辑），中途失败整体回滚。
// 「我的荣誉」的元宝历史只算起算赛季（settings.season_power_reward_from）及以后，补发后把起算赛季
// 改成 min(现有, 本次补发赛季)，玩家能看到补发的记录。
//
// 运行（在 backend/ 目录）：
//   npx tsx --env-file=.env scripts/season-power-ingot-backfill.ts 2            # 预览第 2 季的名单与数额，不写库
//   npx tsx --env-file=.env scripts/season-power-ingot-backfill.ts 2 --apply    # 确认无误后真正发放

import { createPool, ensureSchema } from '../common/src/db';
import {
  powerIngotForRank,
  SEASON_POWER_REWARD_FROM_KEY,
  SEASON_POWER_REWARD_TOP_N,
} from '../common/src/season-ingot-reward';
import { grantSeasonPowerIngotRewards } from '../worker/src/season-ingot-reward';

const BACKFILL_KEY_PREFIX = 'season_power_reward_backfill_';

interface ArchiveRow {
  rank: number;
  account_id: string | null;
  username: string | null;
  ingot: string | number | null;
}

async function main(): Promise<void> {
  const seasonArg = process.argv[2];
  const apply = process.argv.includes('--apply');
  const seasonId = Number(seasonArg);
  if (!seasonArg || !Number.isInteger(seasonId) || seasonId <= 0) {
    throw new Error('用法：season-power-ingot-backfill.ts <赛季号> [--apply]');
  }

  const pool = createPool('season-power-ingot-backfill', 1);
  // 先补齐表结构（与 API / Worker 启动同一套幂等 DDL），再占用唯一的连接
  await ensureSchema(pool);
  const client = await pool.connect();
  try {
    const season = await client.query(`SELECT id, name, status FROM seasons WHERE id = $1`, [seasonId]);
    if (!season.rowCount) {
      throw new Error(`赛季不存在：${seasonId}`);
    }
    const { name, status } = season.rows[0] as { name: string; status: string };
    if (status !== 'ended') {
      throw new Error(`第 ${seasonId} 季（${name}）还没结束（status = ${status}），只能补发已结束的赛季`);
    }
    const marker = await client.query(`SELECT value, updated_at FROM settings WHERE key = $1`, [
      BACKFILL_KEY_PREFIX + seasonId,
    ]);
    if (marker.rowCount) {
      const row = marker.rows[0] as { updated_at: Date };
      throw new Error(`第 ${seasonId} 季已经补发过（${row.updated_at.toISOString()}），不能重复发放`);
    }

    const archived = await client.query(
      `SELECT a.rank, a.account_id, acc.username, acc.ingot
       FROM season_archives a LEFT JOIN accounts acc ON acc.id = a.account_id
       WHERE a.season_id = $1 AND a.kind = 'power' AND a.rank <= $2
       ORDER BY a.rank`,
      [seasonId, SEASON_POWER_REWARD_TOP_N],
    );
    const rows = archived.rows as ArchiveRow[];
    if (rows.length === 0) {
      throw new Error(`第 ${seasonId} 季没有综合战力榜的归档名次，无法补发`);
    }
    let total = 0;
    console.log(`第 ${seasonId} 季（${name}）综合战力前 ${SEASON_POWER_REWARD_TOP_N} 名：`);
    for (const row of rows) {
      const amount = powerIngotForRank(Number(row.rank)) ?? 0;
      const skip = row.account_id === null || row.username === null;
      if (!skip) {
        total += amount;
      }
      const who = skip ? '（账号已不存在，跳过）' : row.username;
      const balance = skip ? '' : `，当前元宝 ${Number(row.ingot ?? 0)}`;
      console.log(`  第 ${row.rank} 名  ${who}  +${skip ? 0 : amount} 元宝${balance}`);
    }
    console.log(`合计 ${total} 元宝`);

    if (!apply) {
      console.log('预览完毕，未写库。确认无误后加 --apply 执行发放。');
      return;
    }

    await client.query('BEGIN');
    try {
      // 先占标记（主键冲突说明有人同时在跑），再发放
      await client.query(`INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)`, [
        BACKFILL_KEY_PREFIX + seasonId,
        JSON.stringify({ seasonId, total, at: new Date().toISOString() }),
      ]);
      await grantSeasonPowerIngotRewards(client, seasonId);
      // 「我的荣誉」元宝历史的起算赛季：取 min(现有, 本次补发赛季)
      await client.query(
        `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (key) DO UPDATE SET value = $2::jsonb, updated_at = now()
         WHERE (settings.value->>'seasonId') !~ '^[0-9]+$' OR (settings.value->>'seasonId')::int > $3`,
        [SEASON_POWER_REWARD_FROM_KEY, JSON.stringify({ seasonId }), seasonId],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }

    const after = await client.query(
      `SELECT acc.username, acc.ingot FROM season_archives a JOIN accounts acc ON acc.id = a.account_id
       WHERE a.season_id = $1 AND a.kind = 'power' AND a.rank <= $2 ORDER BY a.rank`,
      [seasonId, SEASON_POWER_REWARD_TOP_N],
    );
    console.log('已发放，发放后元宝余额：');
    for (const row of after.rows as Array<{ username: string; ingot: string | number }>) {
      console.log(`  ${row.username}  ${Number(row.ingot)}`);
    }
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
