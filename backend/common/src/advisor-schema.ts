// 幕僚令的迁移（AISLG-291 / AISLG-292 / AISLG-344）：accounts.agent_slot_until（额外连接名额的统一到期时刻，null = 没有）
// 与 accounts.agent_slot_count（额外条数）。只加列；把 291 时期仍在生效的账号（until > now()）置 count = 1，幂等
// （只处理 count = 0 的行，新规则下生效中的账号 count >= 1，不会被重复改写）。
// AISLG-344（v163）：有效期仍在本赛季内的存量账号（agent_slot_until <= active_season.end_at）保持不变；
// 仅将超过本赛季结束时间的存量账号（agent_slot_until > active_season.end_at）收敛回 active_season.end_at
// （同时保证 agent_slot_count 至少为 1）。无进行中或已过期的活跃赛季则跳过不报错，不改已过期账号。旧代码面对新数据照常运行。

import type pg from 'pg';

export async function migrateAgentSlotColumn(client: pg.PoolClient): Promise<void> {
  await client.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS agent_slot_until timestamptz`);
  await client.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS agent_slot_count integer NOT NULL DEFAULT 0`);
  await client.query(`UPDATE accounts SET agent_slot_count = 1 WHERE agent_slot_until > now() AND agent_slot_count = 0`);
  // AISLG-344：仅将到期时间超过当前活跃赛季结束时间的存量账号拉回本赛季结束时间；本赛季内早到期的保持不变（幂等；无活跃赛季则跳过）
  const activeSeason = await client.query(
    `SELECT end_at FROM seasons WHERE status = 'active' AND end_at > now() ORDER BY id DESC LIMIT 1`,
  );
  if (activeSeason.rowCount) {
    const seasonEndAt = activeSeason.rows[0].end_at as Date;
    await client.query(
      `UPDATE accounts
       SET agent_slot_until = $1,
           agent_slot_count = GREATEST(agent_slot_count, 1)
       WHERE agent_slot_until > $1`,
      [seasonEndAt],
    );
  }
}
