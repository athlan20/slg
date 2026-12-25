// 联盟资源求助与捐助表结构（v168，AISLG-350）：由 db.ts ensureSchema 幂等创建，向后兼容。
// 换季：alliance_help_requests / alliance_help_donations 归入 RESET_TABLES（见 season-tables.ts）。

export const ALLIANCE_HELP_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS alliance_help_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alliance_id uuid NOT NULL REFERENCES alliances(id) ON DELETE CASCADE,
  requester_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  target_city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  resource text NOT NULL,
  amount bigint NOT NULL,
  received_amount bigint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'open',
  close_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  closed_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_alliance_help_requests_one_open
  ON alliance_help_requests (requester_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_alliance_help_requests_alliance_status
  ON alliance_help_requests (alliance_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alliance_help_requests_requester_created
  ON alliance_help_requests (requester_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alliance_help_requests_expires
  ON alliance_help_requests (expires_at) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS alliance_help_donations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES alliance_help_requests(id) ON DELETE CASCADE,
  alliance_id uuid NOT NULL REFERENCES alliances(id) ON DELETE CASCADE,
  donor_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  donor_city_id uuid,
  recipient_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  target_city_id uuid,
  resource text NOT NULL,
  amount bigint NOT NULL,
  delivered bigint NOT NULL,
  fee bigint NOT NULL,
  march_id uuid,
  reward_gold integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_alliance_help_donations_alliance_created
  ON alliance_help_donations (alliance_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alliance_help_donations_donor_created
  ON alliance_help_donations (donor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alliance_help_donations_recipient_created
  ON alliance_help_donations (recipient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alliance_help_donations_request
  ON alliance_help_donations (request_id, created_at DESC);
`;
