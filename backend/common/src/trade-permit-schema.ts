// 通商令的迁移（AISLG-349，v168）：accounts.trade_permit_until（本赛季生效截止时刻，null = 未生效）。
// 向后兼容：只新增可空列，旧代码面对新列照常运行。

import type pg from 'pg';

export async function migrateTradePermitColumn(client: pg.PoolClient): Promise<void> {
  await client.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS trade_permit_until timestamptz`);
}
