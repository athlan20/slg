// 能工巧匠令每日使用额度表（AISLG-363）。
// 每账号每个游戏日一行；主键 (account_id, day) 加行锁保证并发使用不超限。
// day 为 arenaDayIndex 派生的游戏日序号（与竞技场 / 武将每日次数同口径）。
// 换季时随 RESET_TABLES 清空；跨日由读写时按 day 判定自然归零。

export const ARTISAN_ORDER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS artisan_order_daily_uses (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  day integer NOT NULL,
  uses integer NOT NULL DEFAULT 0 CHECK (uses >= 0),
  PRIMARY KEY (account_id, day)
);
`;
