// 道具背包的表结构（AISLG-222，v90）：每个账号每种道具一行存数量。与其他表一起由 db.ts 的 ensureSchema 幂等创建。
// 换季只保留付费库存，已使用的执政令按实际起止时间结算。

export const ITEMS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS governance_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  starts_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > starts_at)
);
CREATE INDEX IF NOT EXISTS idx_governance_expiry ON governance_orders(account_id, expires_at);
CREATE TABLE IF NOT EXISTS user_items (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  item_id text NOT NULL,
  count integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, item_id)
);
`;
