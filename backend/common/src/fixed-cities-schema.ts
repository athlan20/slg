// 固定城池登记表（AISLG-316）。只记录**本季刷出**的固定城：换季时随 RESET_TABLES 清空，
// 再由 fixed-cities-db.ts 的 ensureFixedCities 按 common/src/fixed-cities.ts 的静态配置重新落位。
// 归属不在这张表里重复存：谁占着这座城看地块（world_tiles.owner_city_id → cities.account_id），
// 固定城被放弃 / 被 NPC 收回后仍留在本表里（固定城不删除，原地恢复 NPC 城）。
export const FIXED_CITIES_SCHEMA_SQL = `
-- 记录当季冲突。玩家迁走或放弃后也只在下季补刷。
CREATE TABLE IF NOT EXISTS fixed_city_skips (
  id integer PRIMARY KEY,
  reason text NOT NULL
);
CREATE TABLE IF NOT EXISTS fixed_cities (
  id integer PRIMARY KEY,
  name text NOT NULL,
  tier text NOT NULL,
  x integer NOT NULL,
  y integer NOT NULL,
  UNIQUE (x, y)
);
`;
