// PostgreSQL 连接与表结构引导。
// 迁移工具尚未选定（见 docs/phase-1-mvp.md「尚未确定」），先用幂等 DDL + 咨询锁
// 保证 API / Worker 两进程并发启动时只建一次表；引入正式迁移工具时替换 ensureSchema。

import pg from 'pg';
import { CHAT_SCHEMA_SQL } from './chat-schema';
import { ARENA_SCHEMA_SQL } from './arena-schema';
import { STAR_TOWER_SCHEMA_SQL } from './star-tower-schema';
import { HERO_SCHEMA_SQL } from './hero-schema';
import { ANNOUNCEMENT_SCHEMA_SQL } from './announcement-schema';
import { ALLIANCE_SCHEMA_SQL } from './alliance-schema';
import { BATTLEFIELD_SCHEMA_SQL } from './battlefield-schema';
import { NOBILITY_SCHEMA_SQL } from './nobility-schema';
import { MARKET_SCHEMA_SQL } from './market-schema';
import { STRATAGEM_SCHEMA_SQL } from './stratagem-schema';
import { ITEMS_SCHEMA_SQL } from './items-schema';
import { ARTISAN_ORDER_SCHEMA_SQL } from './artisan-order-schema';
import { HARVEST_ORDER_SCHEMA_SQL } from './harvest-order-schema';
import { MOVE_CITY_SCHEMA_SQL } from './move-city-schema';
import { SEASON_SCHEMA_SQL } from './season-schema';
import { FIXED_CITIES_SCHEMA_SQL } from './fixed-cities-schema';
import { CITY_TRANSFER_SCHEMA_SQL } from './city-transfer-schema';
import { ALLIANCE_RALLY_SCHEMA_SQL } from './alliance-rally-schema';
import { ALLIANCE_HELP_SCHEMA_SQL } from './alliance-help-schema';
import { seedFirstSeason } from './season-seed';
import { attachPoolDiagnostics, logConnError } from './db-diag';
import { migrateMainOnlyBuildings } from './main-only-db';
import { migrateGiftColumn } from './gift-schema';
import { migrateIngotColumns } from './ingot-schema';
import { migrateAgentSlotColumn } from './advisor-schema';
import { migrateTradePermitColumn } from './trade-permit-schema';
import { TOPUP_SCHEMA_SQL } from './topup-schema';
import { THEME_PURCHASE_SCHEMA_SQL } from './theme-purchase-schema';
import { FOG_SCHEMA_SQL } from './fog-schema';
import { FACILITY_SCHEMA_SQL } from './facility-schema';
import { FACTION_SCHEMA_SQL } from './faction-schema';
import { REDEEM_SCHEMA_SQL } from './redeem-schema';
import { famousTenureMs } from './famous-tenure';
import { migrateFactionLairAnchors } from './faction-lair-migrate';
import { splitSqlStatements } from './schema-split';

/** Worker 完成建造后通知 API 的 PostgreSQL 通道名 */
export const NOTIFY_CHANNEL = 'slg_build_completed';

/** DDL 引导用的咨询锁 ID（任意固定值，两进程一致即可） */
export const SCHEMA_LOCK_ID = 8721401;

export interface DbConfig {
  host: string;
  port: number;
  user: string;
  password?: string;
  database: string;
  /** libpq options（如 search_path）：需要用独立 schema 隔离验证环境时经 URL 参数透传 */
  options?: string;
}

/** 读取连接配置：DATABASE_URL 优先，其次 PG* 环境变量，最后本地默认值 */
export function readDbConfig(): DbConfig {
  if (process.env.DATABASE_URL) {
    const url = new URL(process.env.DATABASE_URL);
    return {
      host: url.hostname || '127.0.0.1',
      port: Number(url.port || 5432),
      user: decodeURIComponent(url.username || 'postgres'),
      password: decodeURIComponent(url.password) || undefined,
      database: url.pathname.replace(/^\//, '') || 'slg',
      options: url.searchParams.get('options') ?? undefined,
    };
  }
  return {
    host: process.env.PGHOST || '127.0.0.1',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || undefined,
    database: process.env.PGDATABASE || 'slg',
  };
}

/**
 * 维护类长语句（启动建表、世界重建、换季）的语句超时（毫秒）：这些语句在一次 DDL / 整图 DELETE 里
 * 可能跑十几秒到更久，不能套运行期的收紧值；它们走 createPool 的 maintenance 连接池。
 */
export const MAINTENANCE_STATEMENT_TIMEOUT_MS = 600_000;

/** 运行期语句超时默认值（毫秒）：环境变量 DB_STATEMENT_TIMEOUT_MS 可调 */
const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
/** 客户端读超时比语句超时多出的余量：健康链路上先由服务端取消语句并返回明确错误，客户端只兜底网络半死 */
const QUERY_TIMEOUT_GRACE_MS = 5_000;

export interface PoolOptions {
  /** 维护用连接池（启动迁移、世界重建、换季）：语句超时放宽到 MAINTENANCE_STATEMENT_TIMEOUT_MS */
  maintenance?: boolean;
}

export function createPool(applicationName: string, max = 5, options: PoolOptions = {}): pg.Pool {
  const config = readDbConfig();
  const statementTimeout = options.maintenance
    ? MAINTENANCE_STATEMENT_TIMEOUT_MS
    : Number(process.env.DB_STATEMENT_TIMEOUT_MS || DEFAULT_STATEMENT_TIMEOUT_MS);
  const pool = new pg.Pool({
    ...config,
    max,
    application_name: applicationName,
    // 只限制「从池里拿连接」（含新建 TCP 连接）的等待时长。
    // 数据库不可达（如 VPN 断开）时进程在启动阶段会卡在 ensureSchema 上：
    // 端口不监听、终端无任何输出，前端表现为 WebSocket 1006。加超时让它快速报错退出。
    connectionTimeoutMillis: 10_000,
    // 服务端语句超时：语句跑超时由服务端取消，连接本身仍可用。
    statement_timeout: statementTimeout,
    // 客户端读超时：服务端的取消也送不到客户端时（链路半死），在这里放弃等待，释放池位。
    query_timeout: statementTimeout + QUERY_TIMEOUT_GRACE_MS,
    // TCP keepalive：空闲 10 秒后开始探测，让半死的 TCP 连接尽快被内核判死（判死的最终时长取决于系统探测参数）
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
  // 查询读超时后 pg 不会结束仍在途的那条查询：连接会带着未完成的查询回到池里，之后拿到它的查询都会排队超时。
  // 调用方（多数是 pool.connect + client.release()）未把错误传给 release，这里主动结束这种连接，让池丢弃它。
  // 正常结束的连接 readyForQuery 为 true，不受影响。
  pool.on('release', (err, client) => {
    const busy = (client as unknown as { readyForQuery?: boolean }).readyForQuery === false;
    if (!err && busy) {
      void client.end().catch(() => undefined);
    }
  });
  // 空闲连接被网络中断（休眠唤醒、VPN/网络切换）时会触发池级 error；
  // 不挂处理器会让整个进程崩溃。打日志即可：死连接会被池丢弃并重建，
  // 进行中的查询按各自路径处理（Worker 下个 tick 重试、API 响应 INTERNAL）。
  // 错误输出走 logConnError（带错误码、同类限流；DIAG_LOG=0 时保留原来的 console.error 行）
  pool.on('error', (err) => {
    logConnError(applicationName, 'pool', err);
  });
  // 检出中的连接同样可能因网络瞬断在两条查询之间抛 socket error；pg 对被检出的
  // client 错误不走池级 error，若无监听会以未捕获事件击穿进程（2026-09-27 实测：
  // 远端数据库瞬断导致 Worker 以 EADDRNOTAVAIL 崩溃）。挂监听记日志，死连接由池重建。
  pool.on('connect', (client) => {
    client.on('error', (err) => {
      logConnError(applicationName, 'client', err);
    });
  });
  // AISLG-173 诊断：池状态、连接生命周期、占用者、慢语句（只观测，不改变上面的行为）
  attachPoolDiagnostics(pool, applicationName);
  return pool;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  signup_ip inet
);
-- 注册来源 IP（小号排查：按 IP 聚合注册数）。存量库补列，全新库由 CREATE 覆盖。
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS signup_ip inet;

CREATE TABLE IF NOT EXISTS sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions (account_id);

-- v43 微信扫码登录（docs/wechat-qr-login.md）：纯微信账号没有密码，密码登录对其一律拒绝
ALTER TABLE accounts ALTER COLUMN password_hash DROP NOT NULL;
CREATE TABLE IF NOT EXISTS wechat_identities (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  app_id     text NOT NULL,          -- 以后换成小程序或网站应用时会有多个 AppID
  openid     text NOT NULL,
  unionid    text,                   -- 小游戏没绑开放平台时为空，留给以后迁移用
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id, openid),
  UNIQUE (account_id, app_id)        -- 一个账号在同一个 AppID 下只绑一个微信
);
-- 区分浏览器会话和 Agent 令牌，方便列出和吊销
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'login';  -- login | agent_token
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS label text;

-- v44 Google 一键登录（AISLG-127）：一个 Google 账号（sub 唯一）只能绑一个游戏账号，
-- 一个游戏账号也只能绑一个 Google 账号。用户标识用 sub（永不变），email 仅展示存档（可变）
CREATE TABLE IF NOT EXISTS google_identities (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  sub text NOT NULL UNIQUE,
  email text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id)
);

-- v45（AISLG-128）：第三方 OAuth 身份的共用表（Google 迁入 provider='google'，GitHub 用 provider='github'）。
-- 每个提供商内 subject 唯一（Google sub / GitHub 数字 id），一个账号每个提供商最多绑一个。
-- display_name 为展示名（Google email / GitHub login），可变、仅存档，不作绑定键
CREATE TABLE IF NOT EXISTS oauth_identities (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider text NOT NULL,
  subject text NOT NULL,
  display_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, subject),
  UNIQUE (account_id, provider)
);
-- google_identities（v44）已有数据幂等迁入；此后全部读写走 oauth_identities
INSERT INTO oauth_identities (account_id, provider, subject, display_name, created_at)
SELECT account_id, 'google', sub, email, created_at FROM google_identities
ON CONFLICT DO NOTHING;

-- v46（AISLG-129）：每账号一个永久 Agent 令牌（sk_ 前缀）。原文入库是取舍——「随时可再显示」
-- 是本需求前提（复制给 AI 的提示词里自动带上）；登录按 token_hash（SHA-256）查。
-- id 是连接绑定的会话标识：LOGOUT 对它 DELETE sessions 是 0 行（不吊销永久令牌，只断连接），
-- RESET_AGENT_TOKEN 按 id 找到旧令牌的在线连接并断开
CREATE TABLE IF NOT EXISTS agent_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  token text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
-- 上线清理：v43 的多令牌体系（sessions.kind='agent_token'，30 天过期）废弃，旧行删除（幂等）
DELETE FROM sessions WHERE kind = 'agent_token';

CREATE TABLE IF NOT EXISTS cities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL,
  gold integer NOT NULL,
  wood integer NOT NULL,
  food integer NOT NULL,
  stone integer NOT NULL DEFAULT 0,
  iron integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cities_account ON cities (account_id);

-- 资源生产懒结算的锚点与微单位余数（见 common/src/production.ts）
ALTER TABLE cities ADD COLUMN IF NOT EXISTS stone integer NOT NULL DEFAULT 0;
ALTER TABLE cities ADD COLUMN IF NOT EXISTS iron integer NOT NULL DEFAULT 0;
ALTER TABLE cities ADD COLUMN IF NOT EXISTS settled_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE cities ADD COLUMN IF NOT EXISTS food_rem integer NOT NULL DEFAULT 0;
ALTER TABLE cities ADD COLUMN IF NOT EXISTS wood_rem integer NOT NULL DEFAULT 0;
ALTER TABLE cities ADD COLUMN IF NOT EXISTS stone_rem integer NOT NULL DEFAULT 0;
ALTER TABLE cities ADD COLUMN IF NOT EXISTS iron_rem integer NOT NULL DEFAULT 0;

-- v7：官府产金的余数、人口（当前值与增长余数）、城池数字等级（提升条件待设计，恒为 1）
ALTER TABLE cities ADD COLUMN IF NOT EXISTS gold_rem integer NOT NULL DEFAULT 0;
ALTER TABLE cities ADD COLUMN IF NOT EXISTS population integer NOT NULL DEFAULT 0;
ALTER TABLE cities ADD COLUMN IF NOT EXISTS population_rem integer NOT NULL DEFAULT 0;
ALTER TABLE cities ADD COLUMN IF NOT EXISTS level integer NOT NULL DEFAULT 1;
-- v22（AISLG-40 方案 A）：主城被 NPC 攻破后的免战截止（免战期内不再入袭击目标池）
ALTER TABLE cities ADD COLUMN IF NOT EXISTS truce_until timestamptz;

CREATE TABLE IF NOT EXISTS builds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  kind text NOT NULL,
  status text NOT NULL,
  level integer NOT NULL DEFAULT 1,
  initiator text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
-- 到期时间在「立即开工」时写入；排队中（status='queued'）为 NULL（v4 建造队列）。
-- ADD COLUMN 保证全新库可引导（此前 CREATE TABLE 未含 due_at、仅存量库可用）
ALTER TABLE builds ADD COLUMN IF NOT EXISTS due_at timestamptz;
-- v22（AISLG-43）：连续升级的目标等级（UPGRADE toLevel 整链占一个队列位、逐级推进）
ALTER TABLE builds ADD COLUMN IF NOT EXISTS to_level integer;
ALTER TABLE builds ALTER COLUMN due_at DROP NOT NULL;
-- v7：发起时扣减的成本快照；取消排队条目时按它全额返还（占位规则）。
-- 旧数据无快照（'{}'），取消时按零返还
ALTER TABLE builds ADD COLUMN IF NOT EXISTS cost jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX IF NOT EXISTS idx_builds_city_status ON builds (city_id, status);
CREATE INDEX IF NOT EXISTS idx_builds_due ON builds (due_at) WHERE status = 'building';
CREATE INDEX IF NOT EXISTS idx_builds_completed_at ON builds (completed_at) WHERE status = 'completed';

-- 城内建筑权威状态（v5 单实例 + 等级）：builds 表只作队列与历史，
-- 完成时由 Worker 把目标等级 upsert 进本表
CREATE TABLE IF NOT EXISTS city_buildings (
  city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  kind text NOT NULL,
  level integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (city_id, kind)
);
-- 旧数据回填：v5 之前完成的建造按各类型最高完成等级补入（幂等，只补缺失行）
INSERT INTO city_buildings (city_id, kind, level)
SELECT b.city_id, b.kind, max(b.level)
FROM builds b
WHERE b.status = 'completed'
  AND NOT EXISTS (SELECT 1 FROM city_buildings cb WHERE cb.city_id = b.city_id AND cb.kind = b.kind)
GROUP BY b.city_id, b.kind;

CREATE TABLE IF NOT EXISTS events (
  id bigserial PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  city_id uuid,
  build_id uuid,
  type text NOT NULL,
  initiator text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_events_account_id ON events (account_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_events_account_initiator ON events (account_id, initiator, id DESC);
-- AISLG-287：按时间范围查某账号事件（每日任务当天事件、活动起算计数）；
-- 含 type 的覆盖索引让 "按 type 聚合" 可只扫索引。普通 CREATE INDEX（ensureSchema 在隐式事务里，不能 CONCURRENTLY）
CREATE INDEX IF NOT EXISTS idx_events_account_created ON events (account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_account_type_created ON events (account_id, type, created_at);
-- AISLG-411：高频行军事件（march_started / march_completed）1 天留存部分索引；
-- 生产大表上线前先通过 backend/scripts/retention-indexes.sql 并发创建，确保启动迁移此处为空操作。
CREATE INDEX IF NOT EXISTS idx_events_high_freq_retention ON events (created_at, id) WHERE type IN ('march_started', 'march_completed');

-- v11：城内驻军（按兵种统计；征兵完成时由 Worker 累加，RESET_ACCOUNT 清空）
CREATE TABLE IF NOT EXISTS city_army (
  city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  troop text NOT NULL,
  count integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (city_id, troop)
);

-- v11：征兵队列与历史（形态对齐 builds；cost/population/unit_seconds 为取消返还与
-- 队首激活重算的快照）。due_at 在立即征募时写入；排队中为 NULL
CREATE TABLE IF NOT EXISTS recruits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  troop text NOT NULL,
  count integer NOT NULL,
  status text NOT NULL,
  initiator text NOT NULL,
  cost jsonb NOT NULL DEFAULT '{}'::jsonb,
  population integer NOT NULL DEFAULT 0,
  unit_seconds integer NOT NULL DEFAULT 1,
  started_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz,
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_recruits_city_status ON recruits (city_id, status);
CREATE INDEX IF NOT EXISTS idx_recruits_due ON recruits (due_at) WHERE status = 'recruiting';
CREATE INDEX IF NOT EXISTS idx_recruits_completed_at ON recruits (completed_at) WHERE status = 'completed';

-- v10：Agent 自报计划的账号级最新快照（展示信息，非游戏状态；RESET_ACCOUNT 时清空）
CREATE TABLE IF NOT EXISTS agent_plans (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  next_action text,
  overall_plan text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- v23（AISLG-52）：玩家给 Agent 的作战方针（账号级最新快照；Agent 连接可查询、
-- 变更时推送给账号全部在线连接；服务端不校验执行，仅存储与转发）
-- 上线清理（v49）：作战方针模块整体移除（玩家改与自己的 Agent 直接讨论），表一并删掉（幂等）
DROP TABLE IF EXISTS agent_directives;

-- v23（AISLG-54）：玩家（非 Agent 连接）最近一次转为离线的时刻。玩家连接全部断开时
-- 写入（有多条玩家连接时不断开不算）；上线后由 GET_OFFLINE_REPORT 据此计算离线时长
-- 与离线期间的收获 / 损失汇总；此前从未离线（新号 / 未断开过）为 NULL
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS last_online_at timestamptz;

-- v23（AISLG-54）：Agent 定期写好的离线日报（账号级最新一份，重写覆盖；玩家上线
-- 经 GET_OFFLINE_REPORT 直接读最近一份，不现写）
CREATE TABLE IF NOT EXISTS agent_daily_reports (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  content text NOT NULL,
  written_at timestamptz NOT NULL DEFAULT now()
);

-- v23（AISLG-61）：累计掠夺量台账（掠夺入账时累加，四资源合计；排行榜用）。
-- 记在账号上：玩家与 Agent 打出的成绩算同一账号
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS plunder_total bigint NOT NULL DEFAULT 0;

-- v23（AISLG-61）：排行榜快照（Worker 每 10 分钟整榜重算一次，查询读快照不实时全表统计）。
-- 每行一个名次：kind = power 综合战力 / territory 领地数量 / plunder 累计掠夺量
CREATE TABLE IF NOT EXISTS leaderboard_snapshots (
  id bigserial PRIMARY KEY,
  kind text NOT NULL,
  rank integer NOT NULL,
  account_id uuid NOT NULL,
  username text NOT NULL,
  city_name text NOT NULL,
  value bigint NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_leaderboard_kind_rank ON leaderboard_snapshots (kind, computed_at DESC, rank);
-- v50（AISLG-133）：玩家三榜条目带 Agent 自报模型（与 username 一样是展示快照；Worker 重算时回填）
ALTER TABLE leaderboard_snapshots ADD COLUMN IF NOT EXISTS agent_model text;

-- v50（AISLG-133）：Agent 自报模型（原文，限长 64，LOGIN asAgent=true 时以最近一次声明为准；
-- 自报不验证，排行榜标注「自报」）与最近一次 Agent 登录时刻（模型榜只统计最近 7 天上线过的账号）
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS agent_model text;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS agent_last_seen_at timestamptz;

-- v50（AISLG-133）：模型榜快照（与 leaderboard_snapshots 同一批重算，每行一个模型的聚合）：
-- model_id 为归类标识（undeclared / other / 名单内模型 id，见 common/src/agent-models.ts），
-- value = 该模型实力前 10 名的平均战力（排名依据）
CREATE TABLE IF NOT EXISTS leaderboard_model_snapshots (
  id bigserial PRIMARY KEY,
  rank integer NOT NULL,
  model_id text NOT NULL,
  model_label text NOT NULL,
  players integer NOT NULL,
  top_avg_value bigint NOT NULL,
  top_player_username text,
  top_player_value bigint,
  computed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_leaderboard_model_rank ON leaderboard_model_snapshots (computed_at DESC, rank);

-- v23（AISLG-57）：NPC 袭击预警与到达结算。袭击改为两阶段：Worker 按袭击间隔发起
-- （选定目标并固定编成，写入本表 + 预警事件 / 推送），到达时刻（预警提前量 =
-- 袭击基准间隔的 1/8，随 timeScale 缩放）由 Worker 结算战斗；预警期间玩家可增援
-- 或撤回驻军（到达时按最新驻军结算）。目标失效（召回 / 易主 / 免战）不战斗
-- v23（AISLG-60）：全服战况播报（只写大事，限频；断线重连可查最近 20 条）。
-- detail 按类型解释（username / cityName / x / y / level / streak），前端拼人话
CREATE TABLE IF NOT EXISTS server_broadcasts (
  id bigserial PRIMARY KEY,
  type text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_server_broadcasts_recent ON server_broadcasts (id DESC);

-- v23（AISLG-60）：连胜计数（「1 小时内连胜 5 场」的判定状态；输一场即清零）
CREATE TABLE IF NOT EXISTS win_streaks (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  count integer NOT NULL DEFAULT 0,
  last_win_at timestamptz NOT NULL DEFAULT now()
);
-- AISLG-262：本轮连胜的首胜时间（窗口从首胜起算）与该账号上次连胜播报时间（单账号限频）；可空、向后兼容
ALTER TABLE win_streaks ADD COLUMN IF NOT EXISTS streak_started_at timestamptz;
ALTER TABLE win_streaks ADD COLUMN IF NOT EXISTS last_broadcast_at timestamptz;

CREATE TABLE IF NOT EXISTS npc_attacks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  target_city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  x integer NOT NULL,
  y integer NOT NULL,
  target text NOT NULL,
  level integer NOT NULL,
  army jsonb NOT NULL,
  arrive_at timestamptz NOT NULL,
  resolved_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_npc_attacks_due ON npc_attacks (arrive_at) WHERE resolved_at IS NULL;

-- v12：世界地块（权威地图状态）。kind：wilderness 野地 / npc_city NPC 城池 / city 玩家城池；
-- owner_city_id：占领野地或城池地块归属的城；npc 为 NPC 城池快照（被占领后清除）
CREATE TABLE IF NOT EXISTS world_tiles (
  x integer NOT NULL,
  y integer NOT NULL,
  terrain text NOT NULL,
  kind text NOT NULL,
  level integer NOT NULL DEFAULT 0,
  owner_city_id uuid REFERENCES cities(id) ON DELETE SET NULL,
  npc jsonb,
  PRIMARY KEY (x, y)
);
CREATE INDEX IF NOT EXISTS idx_world_tiles_owner ON world_tiles (owner_city_id) WHERE owner_city_id IS NOT NULL;
-- v58（AISLG-160 小地图）：非野地地块的局部索引，小地图总览只扫城池（约万级），不扫全图百万格
CREATE INDEX IF NOT EXISTS idx_world_tiles_city_kind ON world_tiles (y, x) WHERE kind <> 'wilderness';
-- v16：最近一次成功掠夺（攻方胜利）的时间；按目标地块统一记录（野地 / NPC 城），
-- 掠夺冷却判定见 common/src/plunder.ts（inPlunderCooldown）。玩家城的冷却列留待 PvP 阶段
ALTER TABLE world_tiles ADD COLUMN IF NOT EXISTS plundered_at timestamptz;
-- v39（AISLG-123 玩家对抗二）：野地换主保护截止——被玩家抢占后 1 小时基准（随缩放）内
-- 谁都不能再抢这块地（玩家抢占与 NPC 袭击目标池都跳过）；无主化不设保护
ALTER TABLE world_tiles ADD COLUMN IF NOT EXISTS owner_changed_until timestamptz;
-- v61（AISLG-165 野地储量）：储量只在 (reserve, reserve_at) 落库，读取 / 结算时惰性推进（见 wilderness-reserve.ts）；
-- 无值 = 满储量（老地图与新占领的野地无需迁移）。reserve_empty_at 为按当前驻军预计采空的时刻，供 Worker 到点结算。
ALTER TABLE world_tiles ADD COLUMN IF NOT EXISTS reserve double precision;
ALTER TABLE world_tiles ADD COLUMN IF NOT EXISTS reserve_at timestamptz;
ALTER TABLE world_tiles ADD COLUMN IF NOT EXISTS reserve_empty_at timestamptz;
CREATE INDEX IF NOT EXISTS idx_world_tiles_reserve_empty ON world_tiles (reserve_empty_at) WHERE reserve_empty_at IS NOT NULL;

-- v24（AISLG-48）：未占领野地原住守军的战后存量。无行 = 满编；有行 = 战后幸存守军，
-- 按每小时恢复基准 25% 惰性回补（读取时按 updated_at 现算，见 common/src/native-garrison.ts）
CREATE TABLE IF NOT EXISTS native_garrison_state (
  x integer NOT NULL,
  y integer NOT NULL,
  remaining jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (x, y)
);

-- v24（AISLG-56）：名城登记（升格为名城的 NPC 城；被占领后地块转为玩家城，登记仍保留以防重复升格）
-- 与占领后的独占加成标记：cities.famous_name 非空 = 该城是名城分城，产量 +20%
CREATE TABLE IF NOT EXISTS famous_cities (
  name text PRIMARY KEY,
  x integer NOT NULL,
  y integer NOT NULL
);
ALTER TABLE cities ADD COLUMN IF NOT EXISTS famous_name text;

-- v12：地块驻军（占领野地的部队按兵种统计；未占领野地的原住守军不落库，战力按等级推导）
CREATE TABLE IF NOT EXISTS tile_army (
  x integer NOT NULL,
  y integer NOT NULL,
  troop text NOT NULL,
  count integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (x, y, troop)
);

-- v12：行军。到达由 Worker 结算并写 resolved_at。purpose：v16 起 plunder=掠夺出征 /
-- occupy=占领出征 / scout=侦察 / transfer=调兵 / reinforce=增援自有野地 / return=召回
-- 与失效返程；attack 仅存量在途行军（升级前发起，走 legacy 结算路径）
CREATE TABLE IF NOT EXISTS marches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  from_city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  x integer NOT NULL,
  y integer NOT NULL,
  troops jsonb NOT NULL,
  purpose text NOT NULL,
  status text NOT NULL,
  initiator text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  arrive_at timestamptz NOT NULL,
  resolved_at timestamptz
);
-- v26（AISLG-79）：运输行军随行货物（Resources 形 jsonb；运输行军与其撤回 / 失效返程携带，其余为空）
ALTER TABLE marches ADD COLUMN IF NOT EXISTS cargo jsonb;
-- v35（AISLG-112）：截击埋伏——部队提前到达、开始原地埋伏的时刻；此时 arrive_at 顺延为预计
-- 接战时刻（= max(到达时刻, 目标进入相邻范围的时刻)）。非埋伏行军（含到达即接战与太晚扑空的
-- 截击）为 NULL。
ALTER TABLE marches ADD COLUMN IF NOT EXISTS ambush_at timestamptz;
CREATE INDEX IF NOT EXISTS idx_marches_due ON marches (arrive_at) WHERE status = 'marching';
-- AISLG-395：按坐标查在途行军（城池/野地受袭、免战卡入站检查等），避免扫描全服 idx_marches_due
CREATE INDEX IF NOT EXISTS idx_marches_marching_xy ON marches (x, y) WHERE status = 'marching';
CREATE INDEX IF NOT EXISTS idx_marches_resolved ON marches (resolved_at) WHERE resolved_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_marches_city ON marches (from_city_id, status);
-- AISLG-352：按账号查在途行军（迷雾实时视野 marchVisionSources 等），避免扫描全服 idx_marches_due
CREATE INDEX IF NOT EXISTS idx_marches_account_marching ON marches (account_id) WHERE status = 'marching';

-- v12：城池在世界中的坐标（主城注册 / 存量回填时分配；NPC 城池占领后的分城在原地）
ALTER TABLE cities ADD COLUMN IF NOT EXISTS x integer;
ALTER TABLE cities ADD COLUMN IF NOT EXISTS y integer;

-- v13：战斗战报（每账号一行/场；攻方与被袭击的守方各得一份，双方可查询）。
-- detail 为完整战报视图载荷（双方编成 / 损失 / 逐回合统计）；id 自增作查询游标
CREATE TABLE IF NOT EXISTS battle_reports (
  id bigserial PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  x integer NOT NULL,
  y integer NOT NULL,
  kind text NOT NULL,
  detail jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_battle_reports_account ON battle_reports (account_id, id DESC);

-- v23（AISLG-53）：Agent 写回的战报点评（每份战报只保留最新一条，重写覆盖；独立列
-- 避免与 detail jsonb 的并发重写）。Agent 可经 AGENT_COMMENT_REPORT 覆盖更新
ALTER TABLE battle_reports ADD COLUMN IF NOT EXISTS agent_comment text;
ALTER TABLE battle_reports ADD COLUMN IF NOT EXISTS agent_commented_at timestamptz;

-- v13：侦察情报快照（账号 × 地块，最近一次侦察的守军 / 城墙 / 库存；GET_TILE 按此
-- 提供 NPC 城池详情——未侦察返回 null）
CREATE TABLE IF NOT EXISTS scout_intel (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  x integer NOT NULL,
  y integer NOT NULL,
  detail jsonb NOT NULL,
  scouted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, x, y)
);

-- v34（AISLG-107）：断粮哗变。mutiny_next_at = 已断粮（粮食 0 且净产量为负）时下一次哗变的时刻
-- （断粮起算 + 1 小时，随全局倍速缩放；恢复即清空）；starve_warned_at = 本轮断粮已发过预警的时刻（恢复 / 远离断粮即清空）
ALTER TABLE cities ADD COLUMN IF NOT EXISTS mutiny_next_at timestamptz;
ALTER TABLE cities ADD COLUMN IF NOT EXISTS starve_warned_at timestamptz;

-- v29（AISLG-76）：黄巾之乱。yt_events = 周期性全服事件（同一时间至多一条 active）；yt_camps = 事件的营地与
-- 老巢（tier=boss；active 营地占用所在野地格，同格至多一个 active）；remaining / remaining_at = 战后守军存量
-- （按野地同口径每小时恢复 25%）；outer_cleared_at = 老巢外围清空时刻（限时内可攻城守）；
-- yt_contrib = 每人歼灭黄巾兵力累计（结束按名次发奖）
CREATE TABLE IF NOT EXISTS yt_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status text NOT NULL DEFAULT 'active',
  started_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz NOT NULL,
  total_camps integer NOT NULL,
  cleared_camps integer NOT NULL DEFAULT 0,
  boss_appeared_at timestamptz,
  boss_cleared_at timestamptz,
  boss_cleared_by uuid REFERENCES accounts(id) ON DELETE SET NULL,
  finished_at timestamptz,
  finish_reason text,
  scattered_camps integer NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_yt_events_one_active ON yt_events (status) WHERE status = 'active';
CREATE TABLE IF NOT EXISTS yt_camps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES yt_events(id) ON DELETE CASCADE,
  x integer NOT NULL,
  y integer NOT NULL,
  tier text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  next_grow_at timestamptz,
  next_raid_at timestamptz,
  outer_cleared_at timestamptz,
  remaining jsonb,
  remaining_at timestamptz,
  cleared_by uuid REFERENCES accounts(id) ON DELETE SET NULL,
  cleared_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_yt_camps_tile_active ON yt_camps (x, y) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_yt_camps_event ON yt_camps (event_id, status);
CREATE TABLE IF NOT EXISTS yt_contrib (
  event_id uuid NOT NULL REFERENCES yt_events(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  killed integer NOT NULL DEFAULT 0,
  PRIMARY KEY (event_id, account_id)
);

-- v28（AISLG-78）：移动目标（运粮商队 / 流寇）。route = 路线 [[x,y]×24]，第 i 格从 started_at + i×步长起
-- 占据；步长 = (ends_at − started_at) ÷ 24（公开时刻表由此推出）；garrison / stock 为生成时的守军编成与
-- 携带资源（流寇路过玩家野地掠夺会增加 stock）；passed_index = 流寇已处理过掠夺的路线下标（防重复）。
-- marches.target_id = 截击行军指向的目标
CREATE TABLE IF NOT EXISTS moving_targets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  level integer NOT NULL,
  status text NOT NULL DEFAULT 'active',
  route jsonb NOT NULL,
  started_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  garrison jsonb NOT NULL,
  stock jsonb NOT NULL,
  passed_index integer NOT NULL DEFAULT -1,
  defeated_by uuid REFERENCES accounts(id) ON DELETE SET NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_moving_targets_active ON moving_targets (ends_at) WHERE status = 'active';
ALTER TABLE marches ADD COLUMN IF NOT EXISTS target_id uuid;

-- v27（AISLG-77）：科技。account_techs = 账号级科技等级（全账号所有城共享，缺行 = 0 级）；
-- tech_research = 研究记录（同一账号同一时间只有一条 researching；cost 为发起时的成本快照，
-- 取消时据此全额返还；city_id 为发起研究 / 扣资源的城，也是返还的城）
CREATE TABLE IF NOT EXISTS account_techs (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  tech text NOT NULL,
  level integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, tech)
);
CREATE TABLE IF NOT EXISTS tech_research (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  tech text NOT NULL,
  level integer NOT NULL,
  status text NOT NULL,
  initiator text NOT NULL,
  cost jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL,
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_tech_research_account ON tech_research (account_id, status);
CREATE INDEX IF NOT EXISTS idx_tech_research_due ON tech_research (due_at) WHERE status = 'researching';

-- v73（AISLG-193 城防器械）：城墙里囤的四种一次性守城器械（陷阱 / 拒马 / 滚木 / 擂石）。
-- city_defenses = 库存（城 × 器械；缺行 = 0，四种共用上限 城墙等级 × 60）；
-- defense_crafts = 打造队列（与征兵同模型：1 条在造 + 2 条排队；cost 为发起时成本快照，
-- 取消时全额返还；unit_seconds 为单件基准时长快照，在造期间的 due_at 按批次总时长计算）
CREATE TABLE IF NOT EXISTS city_defenses (
  city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  kind text NOT NULL,
  count integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (city_id, kind)
);
CREATE TABLE IF NOT EXISTS defense_crafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  kind text NOT NULL,
  count integer NOT NULL,
  status text NOT NULL,
  initiator text NOT NULL,
  cost jsonb NOT NULL DEFAULT '{}'::jsonb,
  unit_seconds integer NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz,
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_defense_crafts_city ON defense_crafts (city_id, status);
CREATE INDEX IF NOT EXISTS idx_defense_crafts_due ON defense_crafts (due_at) WHERE status = 'crafting';

-- v74（AISLG-194 盟友协防）：city_assist = 驻扎在盟友城里的协防部队（城 × 派出账号唯一：
-- 同一账号对同一座城最多 1 支）。troops 为 jsonb 快照，守城战后按同兵种伤亡比例拆分后回写；
-- 全灭 / 召回 / 遣返 / 退盟 / 易主时删除行。耗粮由派出方的出发城承担（2 倍），占派出城校场名额。
CREATE TABLE IF NOT EXISTS city_assist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  from_city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  troops jsonb NOT NULL,
  initiator text NOT NULL,
  arrive_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (city_id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_city_assist_city ON city_assist (city_id);
CREATE INDEX IF NOT EXISTS idx_city_assist_from ON city_assist (from_city_id);
CREATE INDEX IF NOT EXISTS idx_city_assist_account ON city_assist (account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tech_research_one_active ON tech_research (account_id) WHERE status = 'researching';

-- v36（AISLG-114/115/116）：武将。account_heroes = 账号级武将（普通将从酒馆招募、名将从 PvE 获得）；
-- tavern_candidates = 酒馆候选武将（读取时按 refreshed_at 惰性刷新，每 4 小时基准一批）；
-- v87（AISLG-217）：酒馆只在主城建造，候选账号只有一份——city_id 固定为主城 id（上线迁移与换主城均已收敛）。
-- famous_heroes = 名将归属（v104，AISLG-245；v158 合入原名城 8 名：主键 (name, owner_account_id)——37 名在野名将每个账号各能获得一份，
-- 同名多行；黄巾 / 势力首领 8 名仍全服唯一，由 hero-schema 的部分唯一索引保证。
-- 解雇 / 下野武将级联删除归属行 → 该账号可重新获得）。
-- cities.guard_hero_id = 城守；marches.hero_id = 随队武将（返程行军沿用，回城后自然释放）
CREATE TABLE IF NOT EXISTS account_heroes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL,
  famous boolean NOT NULL DEFAULT false,
  lead integer NOT NULL,
  force integer NOT NULL,
  wit integer NOT NULL,
  level integer NOT NULL DEFAULT 1,
  exp integer NOT NULL DEFAULT 0,
  arrears boolean NOT NULL DEFAULT false,
  salary_at timestamptz NOT NULL DEFAULT now(),
  wounded_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_account_heroes_account ON account_heroes (account_id);
CREATE INDEX IF NOT EXISTS idx_account_heroes_salary ON account_heroes (salary_at);
CREATE TABLE IF NOT EXISTS tavern_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  name text NOT NULL,
  lead integer NOT NULL,
  force integer NOT NULL,
  wit integer NOT NULL,
  refreshed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tavern_candidates_city ON tavern_candidates (city_id);
CREATE TABLE IF NOT EXISTS famous_heroes (
  name text NOT NULL,
  source text NOT NULL,
  hero_id uuid NOT NULL REFERENCES account_heroes(id) ON DELETE CASCADE,
  owner_account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (name, owner_account_id)
);
ALTER TABLE cities ADD COLUMN IF NOT EXISTS guard_hero_id uuid;
ALTER TABLE marches ADD COLUMN IF NOT EXISTS hero_id uuid;
CREATE INDEX IF NOT EXISTS idx_marches_hero ON marches (hero_id) WHERE status = 'marching' AND hero_id IS NOT NULL;

-- v38（AISLG-122 玩家对抗一）：账号级保护状态。newbie_until = 新手保护截止（注册后 3 天随缩放，
-- 任一城官府升到 5 级或自己侦察 / 攻击其他玩家即失效）；self_truce_until = 主动免战截止（每周一次、
-- 12 小时）；self_truce_used_at = 上次开启时刻（周窗口判定）。城级被动免战沿用 cities.truce_until。
-- 存量账号不回填：保持 NULL = 已出保（老玩家不因上线本功能获得新手保护）
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS newbie_until timestamptz;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS self_truce_until timestamptz;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS self_truce_used_at timestamptz;
-- AISLG-342：道具免战只保护指定且仍属于本账号的城，冷却独立于免费免战。
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS item_truce_city_id uuid;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS item_truce_until timestamptz;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS item_truce_next_at timestamptz;

-- v40（AISLG-124 玩家对抗三）：分城城防值。durability = 当前值（NULL = 满值：主城永不落值、
-- 从未被打过的分城；守城战打赢一次降一截，降到 0 当场换主）；durability_settled_at = 上次结算时刻
--（回涨惰性结算：免战截止前不累计，之后每小时回涨 5，见 common/src/protection.ts settleDurability）
ALTER TABLE cities ADD COLUMN IF NOT EXISTS durability integer;
ALTER TABLE cities ADD COLUMN IF NOT EXISTS durability_settled_at timestamptz;

-- v20：运行时配置（key-value）。time_scale = 全局时间缩放（AISLG-38，加速验证节奏）：
-- 耗时类 ÷ scale、速率类 × scale；进程内缓存 TTL 刷新，切换无需重启
CREATE TABLE IF NOT EXISTS settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- v56（AISLG-200 任务与签到）：日常任务的领取记录（按「北京日」去重，历史记录不清理也无碍，
-- 查询恒按 day 过滤）。完成判定读取 events 表当日事件，无需额外埋点。
CREATE TABLE IF NOT EXISTS quest_claims (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  quest_id text NOT NULL,
  day date NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, quest_id, day)
);
-- v56：签到状态（每账号一行）。last_day = 最近一次签到日（北京日）；streak = 连续签到天数；
-- total = 累计签到次数；7 天一轮循环，断签后 streak 归 1。
CREATE TABLE IF NOT EXISTS signin_state (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  last_day date,
  streak integer NOT NULL DEFAULT 0,
  total integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- v56（AISLG-200 任务与活动）：一次性领取记录（主线 / 支线 / 成就 / 开服活动阶梯）。
-- 与按天去重的 quest_claims 区分：这里 quest_id 全局唯一（每账号一条）。kind 仅作检索用。
CREATE TABLE IF NOT EXISTS quest_claims_once (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  quest_id text NOT NULL,
  kind text NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, quest_id)
);

-- v57（AISLG-153 放弃分城）：放弃后的占回冷却，按地块记录（放弃的是哪座 NPC 城、谁放弃、冷却到何时）。
-- until 为绝对时刻（已按时间缩放）；过期行不清理，判定时带 until > now()。
CREATE TABLE IF NOT EXISTS city_discards (
  x integer NOT NULL,
  y integer NOT NULL,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  until timestamptz NOT NULL,
  PRIMARY KEY (x, y)
);
-- v57：分城的来源 NPC 等级（占领时的地块等级，1..3）。放弃后按它回归同等级 NPC 城；
-- 历史分城（v57 前占领、此列为 NULL）放弃后按 1 级回归，名城恒为 3 级（登记在 famous_cities）。
ALTER TABLE cities ADD COLUMN IF NOT EXISTS origin_level integer;

-- v82（AISLG-205 设为主城）：设为主城后的冷却，每账号一条。until 为绝对时刻（已按时间缩放），
-- 判定时带 until > now()；过期行不清理。无记录 = 从未设为主城，第一次不受冷却。
CREATE TABLE IF NOT EXISTS capital_swaps (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  until timestamptz NOT NULL
);

-- v85（AISLG-212）：城池部队池——伤兵 / 俘虏 / 逃兵。每次入账一行（一批），
-- 过期时刻 = 入账时数据库 now() + 时长 ÷ 全局时间缩放（写入时缩放已折算死）；
-- 治后 / 招降 / 劝回按最早一批优先消耗（FIFO）。城池删除（放弃 / 重置）随 CASCADE 清空；
-- 城池易主（被占 / 换主）由结算事务显式 DELETE（clearCityTroopPools）
CREATE TABLE IF NOT EXISTS city_troop_pools (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  pool text NOT NULL,
  troops jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_city_troop_pools_city ON city_troop_pools (city_id, pool, expires_at);
CREATE INDEX IF NOT EXISTS idx_city_troop_pools_expire ON city_troop_pools (expires_at);

-- v111（AISLG-259 名城轮换）：名城任期与到期封禁。
-- cities.famous_expires_at：名城任期的绝对到期时刻（写入时按全局时间缩放折算死）；非名城恒为 NULL。
-- cities.famous_warn_stage：到期前提醒已发到哪一阶段（0 未提醒 / 1 已发 24 小时 / 2 已发 1 小时）。
-- famous_expiry_bans：到期失去名城的原主人 48 小时内不能再占回那一座（按名号 + 账号记，与地块无关）。
-- 只加列加表，不动存量数据（存量名城的回填在 migrateDataOnce 里，只补 NULL，幂等）。
ALTER TABLE cities ADD COLUMN IF NOT EXISTS famous_expires_at timestamptz;
ALTER TABLE cities ADD COLUMN IF NOT EXISTS famous_warn_stage smallint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_cities_famous_expires ON cities (famous_expires_at) WHERE famous_expires_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS famous_expiry_bans (
  famous_name text NOT NULL,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  until timestamptz NOT NULL,
  PRIMARY KEY (famous_name, account_id)
);

-- v118（AISLG-270 掠夺每日递减；v122 AISLG-275 起野地与 NPC 城共用）：账号当日的成功掠夺计数。
-- plunder_day = 该次数属于哪个游戏日（arenaDayIndex 的日序号，与竞技场 / 武将每日次数同口径）；
-- plunder_day_count = 当天的成功掠夺次数（野地 + NPC 城合计）。跨日结算时先重置为 1 再累加，日序号对不上即视为 0 次。
-- 只加列、都带默认值（NULL / 0 = 今天还没掠夺），不动存量数据。
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS plunder_day integer;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS plunder_day_count integer NOT NULL DEFAULT 0;

-- v135（AISLG-302 战功榜）：账号本赛季累计战功 pvp_merit 与达到当前数值的时刻 pvp_merit_at（同分先达到者在前）；
-- pvp_merit_daily 记「攻方 × 守方账号 × 北京日」已计战功的次数（每日前 3 次计分，day 同 arenaDayIndex），随换季清空。
-- 只加列、只建表，有默认值，不动存量数据。
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS pvp_merit bigint NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS pvp_merit_at timestamptz;
CREATE TABLE IF NOT EXISTS pvp_merit_daily (
  attacker_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  defender_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  day integer NOT NULL,
  count integer NOT NULL DEFAULT 0,
  PRIMARY KEY (attacker_id, defender_id, day)
);
`;

/**
 * 幂等地创建表结构；并发调用由咨询锁串行化。要求 PostgreSQL 13+（gen_random_uuid）。
 * AISLG-367：脚本拆成单条语句逐条提交，避免一个隐式事务同时占住 accounts、cities 等多表锁，
 * 与运行中的出征（持 cities 行锁、读 accounts）构成死锁环。拆条后旧请求最多短暂等单条 DDL。
 * 偶发 40P01（例如与其他带多表锁的维护事务并发）仍按幂等脚本短暂退避重试。
 */

/**
 * 一次性数据迁移放在单事务里跑（v87 AISLG-217 起）：取消条目与返还必须原子，中途失败整体回滚，
 * 下次启动重试即可（迁移本身幂等）。
 */
async function migrateDataOnce(client: pg.PoolClient): Promise<void> {
  await client.query('BEGIN');
  try {
    // v87（AISLG-217）：酒馆 / 书院只在主城——存量数据取最高等级合并到主城、分城两项删除、
    // 分城在建 / 排队的两项取消并全额返还（幂等，跑过一次后无操作）
    await migrateMainOnlyBuildings(client);
    // v89（AISLG-221）：礼金列（accounts.gift）；列不存在时才建并给当前赛季账号补发 1000（同一事务，幂等）
    await migrateGiftColumn(client);
    // v108（AISLG-251）：元宝列（accounts.ingot）与 user_items.paid_count（含 CHECK）；只加列、不回填，幂等
    await migrateIngotColumns(client);
    // v126（AISLG-291）：幕僚令生效记录列 accounts.agent_slot_until（可空，只加列）
    await migrateAgentSlotColumn(client);
    // v168（AISLG-349）：通商令生效截止列 accounts.trade_permit_until（可空，只加列）
    await migrateTradePermitColumn(client);
    // v111（AISLG-259）：存量名城回填任期（7 天，按全局时间缩放）——只补 famous_expires_at IS NULL 的行，
    // 上线不会立刻掉城；已经占着多座的账号各自保留到各自到期（只靠名额校验拦新的）
    await client.query(
      `UPDATE cities SET famous_expires_at = now() + make_interval(secs => $1), famous_warn_stage = 0
       WHERE famous_name IS NOT NULL AND famous_expires_at IS NULL`,
      [famousTenureMs() / 1000],
    );
    // v92（AISLG-224）：迷雾上线前已结束的行军不再重放探索——一次性把 fog_recorded_at 补齐（settings 标记防重复）
    const fogBackfill = await client.query(`SELECT 1 FROM settings WHERE key = 'fog_backfill_v92'`);
    if (!fogBackfill.rowCount) {
      await client.query(`UPDATE marches SET fog_recorded_at = now() WHERE resolved_at IS NOT NULL AND fog_recorded_at IS NULL`);
      await client.query(`INSERT INTO settings (key, value) VALUES ('fog_backfill_v92', '{"done": true}'::jsonb)`);
    }
    // v148（AISLG-325）：探索榜同探索度改为按先达到时刻排序——给存量 fog_explored 回填 reached_at（仅 NULL 行，幂等）：
    // 优先取最后一次真正新增区块的 exploration_report 事件时刻，无事件（如开局即 100% 或只有城池视野）回落 updated_at。
    await client.query(
      `UPDATE fog_explored fe
       SET reached_at = COALESCE(
         (SELECT max(e.created_at) FROM events e WHERE e.account_id = fe.account_id AND e.type = 'exploration_report'),
         fe.updated_at
       )
       WHERE fe.reached_at IS NULL`,
    );
    // v121（AISLG-273）：老巢整体调弱——本季现存老巢的两个战力锚点按新公式重算并直接覆盖（唯一一次允许下调），
    // 当前营残血按新旧满编比例换算；已灭亡的老巢不动。settings 标记防重复，幂等。
    await migrateFactionLairAnchors(client);
    // v112（AISLG-260）：公告只留给人工发布——一次性撤回历史上游戏自动发的事件公告（剧本战场报名 / 开战提醒、
    // 赤壁风向预告）。只动 category='event' 且标题以「剧本战场「」或「赤壁战场：」开头的（软删除，记录保留）；
    // 势力启用与赛季预告是历史 system 公告，保持原样。用 settings 标记防重复（跑过一次不再动新发的公告，幂等）。
    const announcementWithdraw = await client.query(`SELECT 1 FROM settings WHERE key = 'announcements_auto_withdrawn_v111'`);
    if (!announcementWithdraw.rowCount) {
      await client.query(
        `UPDATE announcements SET status = 'withdrawn'
         WHERE status = 'published' AND category = 'event'
           AND (title_zh LIKE '剧本战场「%' OR title_zh LIKE '赤壁战场：%')`,
      );
      await client.query(`INSERT INTO settings (key, value) VALUES ('announcements_auto_withdrawn_v111', '{"done": true}'::jsonb)`);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

export async function ensureSchema(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(`SELECT pg_advisory_lock(${SCHEMA_LOCK_ID})`);
    const statements = splitSqlStatements(
      SCHEMA_SQL + ALLIANCE_SCHEMA_SQL + CHAT_SCHEMA_SQL + ARENA_SCHEMA_SQL + HERO_SCHEMA_SQL + STAR_TOWER_SCHEMA_SQL + ANNOUNCEMENT_SCHEMA_SQL + SEASON_SCHEMA_SQL + BATTLEFIELD_SCHEMA_SQL + NOBILITY_SCHEMA_SQL + MARKET_SCHEMA_SQL + STRATAGEM_SCHEMA_SQL + ITEMS_SCHEMA_SQL + ARTISAN_ORDER_SCHEMA_SQL + HARVEST_ORDER_SCHEMA_SQL + MOVE_CITY_SCHEMA_SQL + FOG_SCHEMA_SQL + FACILITY_SCHEMA_SQL + FACTION_SCHEMA_SQL + TOPUP_SCHEMA_SQL + THEME_PURCHASE_SCHEMA_SQL + REDEEM_SCHEMA_SQL + FIXED_CITIES_SCHEMA_SQL + CITY_TRANSFER_SCHEMA_SQL + ALLIANCE_RALLY_SCHEMA_SQL + ALLIANCE_HELP_SCHEMA_SQL,
    );
    for (let attempt = 1; ; attempt += 1) {
      try {
        for (const statement of statements) {
          await client.query(statement);
        }
        // 赛季（AISLG-134）：seasons 为空时播种第 1 季（幂等，咨询锁内执行）
        await seedFirstSeason(client);
        // 数据迁移（幂等，咨询锁内、独立事务）
        await migrateDataOnce(client);
        return;
      } catch (err) {
        // 对方可能正在跑十几秒的建图事务（世界锁内），退避总长要盖过它：500ms × (1+…+7) ≈ 14s
        if ((err as { code?: string }).code !== '40P01' || attempt >= 8) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
  } finally {
    try {
      await client.query(`SELECT pg_advisory_unlock(${SCHEMA_LOCK_ID})`);
    } catch {
      // 连接已异常时放弃解锁；会话结束会自动释放咨询锁
    }
    client.release();
  }
}
