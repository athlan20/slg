// 固定城联盟转让（v162，AISLG-343）的表结构与冷却列：与其它表一起由 db.ts 的 ensureSchema 幂等创建。
// 换季：city_transfers 列入 RESET_TABLES（随世界与城池清空）；cities.transfer_cooldown_until 随 cities 清空。
// 部分唯一索引保证同一座城同一时间最多存在一条 pending 转让申请。

export const CITY_TRANSFER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS city_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  alliance_id uuid NOT NULL REFERENCES alliances(id) ON DELETE CASCADE,
  from_account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  to_account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  resolved_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_city_transfers_pending_city
  ON city_transfers (city_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_city_transfers_to_account
  ON city_transfers (to_account_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_city_transfers_from_account
  ON city_transfers (from_account_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_city_transfers_alliance
  ON city_transfers (alliance_id, status);
CREATE INDEX IF NOT EXISTS idx_city_transfers_expires
  ON city_transfers (expires_at) WHERE status = 'pending';

ALTER TABLE cities ADD COLUMN IF NOT EXISTS transfer_cooldown_until timestamptz;
`;
