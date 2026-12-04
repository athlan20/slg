// 幕僚令的迁移（AISLG-291 / AISLG-292）：accounts.agent_slot_until（额外连接名额的统一到期时刻，null = 没有）
// 与 accounts.agent_slot_count（额外条数）。只加列；把 291 时期仍在生效的账号（until > now()）置 count = 1，幂等
// （只处理 count = 0 的行，新规则下生效中的账号 count >= 1，不会被重复改写）。旧代码面对新列照常运行。

import type pg from 'pg';

export async function migrateAgentSlotColumn(client: pg.PoolClient): Promise<void> {
  await client.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS agent_slot_until timestamptz`);
  await client.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS agent_slot_count integer NOT NULL DEFAULT 0`);
  await client.query(`UPDATE accounts SET agent_slot_count = 1 WHERE agent_slot_until > now() AND agent_slot_count = 0`);
}
