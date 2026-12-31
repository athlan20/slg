// 账号级永久权益，换季保留。仅成功购买时写入。
export const THEME_PURCHASE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS theme_purchases (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  theme_id text NOT NULL,
  ingot_cost integer NOT NULL CHECK (ingot_cost > 0),
  paid_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, theme_id)
);
`;
