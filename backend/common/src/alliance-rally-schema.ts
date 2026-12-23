// 联盟集结表结构（v167，AISLG-348）：由 db.ts ensureSchema 幂等创建，向后兼容、不影响旧表。
// 二段行军调整：增加集合点（rally_city_id / rally_x / rally_y / rally_city_name）与
// 成员第一段行军状态（status: 'marching_to_rally' | 'arrived', gather_started_at, gather_arrive_at）。
// 换季：alliance_rallies / alliance_rally_members 归入 RESET_TABLES（见 season-tables.ts）。

export const ALLIANCE_RALLY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS alliance_rallies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alliance_id uuid NOT NULL REFERENCES alliances(id) ON DELETE CASCADE,
  creator_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  rally_city_id uuid,
  rally_x integer NOT NULL DEFAULT 0,
  rally_y integer NOT NULL DEFAULT 0,
  rally_city_name text NOT NULL DEFAULT '',
  x integer NOT NULL,
  y integer NOT NULL,
  target_kind text NOT NULL,
  target_city_id uuid,
  target_account_id uuid,
  target_name text NOT NULL,
  task text NOT NULL,
  status text NOT NULL DEFAULT 'gathering',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  launched_at timestamptz,
  arrive_at timestamptz,
  resolved_at timestamptz
);
ALTER TABLE alliance_rallies ADD COLUMN IF NOT EXISTS rally_city_id uuid;
ALTER TABLE alliance_rallies ADD COLUMN IF NOT EXISTS rally_x integer NOT NULL DEFAULT 0;
ALTER TABLE alliance_rallies ADD COLUMN IF NOT EXISTS rally_y integer NOT NULL DEFAULT 0;
ALTER TABLE alliance_rallies ADD COLUMN IF NOT EXISTS rally_city_name text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_alliance_rallies_alliance_status ON alliance_rallies (alliance_id, status);
CREATE INDEX IF NOT EXISTS idx_alliance_rallies_expires ON alliance_rallies (expires_at) WHERE status = 'gathering';
CREATE INDEX IF NOT EXISTS idx_alliance_rallies_arrive ON alliance_rallies (arrive_at) WHERE status = 'marching';

CREATE TABLE IF NOT EXISTS alliance_rally_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rally_id uuid NOT NULL REFERENCES alliance_rallies(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  from_city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  from_x integer NOT NULL,
  from_y integer NOT NULL,
  troops jsonb NOT NULL,
  hero_id uuid,
  initiator text NOT NULL DEFAULT 'player',
  status text NOT NULL DEFAULT 'arrived',
  gather_started_at timestamptz,
  gather_arrive_at timestamptz,
  joined_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rally_id, account_id)
);
ALTER TABLE alliance_rally_members ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'arrived';
ALTER TABLE alliance_rally_members ADD COLUMN IF NOT EXISTS gather_started_at timestamptz;
ALTER TABLE alliance_rally_members ADD COLUMN IF NOT EXISTS gather_arrive_at timestamptz;
CREATE INDEX IF NOT EXISTS idx_alliance_rally_members_rally ON alliance_rally_members (rally_id);
CREATE INDEX IF NOT EXISTS idx_alliance_rally_members_account ON alliance_rally_members (account_id);
CREATE INDEX IF NOT EXISTS idx_alliance_rally_members_from_city ON alliance_rally_members (from_city_id);
CREATE INDEX IF NOT EXISTS idx_alliance_rally_members_gather_arrive ON alliance_rally_members (gather_arrive_at) WHERE status = 'marching_to_rally';
`;
