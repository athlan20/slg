// 幕僚令的迁移（AISLG-291，v126）：accounts.agent_slot_until（Agent 额外连接名额的到期时刻，null = 没有）。
// 只加一个可空列、不回填，幂等；旧代码面对新列照常运行（只加不改）。

import type pg from 'pg';

export async function migrateAgentSlotColumn(client: pg.PoolClient): Promise<void> {
  await client.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS agent_slot_until timestamptz`);
}
