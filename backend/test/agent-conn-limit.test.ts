// Agent 连接上限（v124，AISLG-288）：每账号默认最多 3 条 Agent 连接（AISLG-292 起；原 2 条），超额踢登录最早的（4004），网页连接不计数；
// 同账号 10 分钟内踢满 6 次后冷却 10 分钟，期间 Agent 已满时新的 Agent 登录返回 AGENT_CONN_LIMIT。
// 网页连接（v125，AISLG-289）：每账号只留 1 条，新的顶掉旧的（4005）；Agent 令牌自报 asAgent=false 同样算网页。
// 纯逻辑用例总是跑；走真实 LOGIN 的用例需要 TEST_DATABASE_URL（在其所指服务器上另建一次性数据库），否则跳过。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { EventType, Op, type ResponseFrame } from '../common/src/protocol';
import { getCurrentSeason } from '../common/src/season-db';
import { setTimeScaleCache } from '../common/src/time-scale';
import {
  AGENT_KICK_COOLDOWN_MS,
  AGENT_KICK_STORM_COUNT,
  AGENT_KICK_WINDOW_MS,
  AGENT_REPLACED_CLOSE_CODE,
  AgentKickGuard,
  agentConnLimitFor,
  baseAgentConnLimit,
  DEFAULT_AGENT_CONN_MAX,
  pickAgentsToReplace,
  pickPlayersToReplace,
  PLAYER_REPLACED_CLOSE_CODE,
  setAgentConnLimitCache,
} from '../api/src/agent-conn-limit';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { handleConnectionClosed, handleMessage, type HandlerContext } from '../api/src/handlers';
import { generateAgentToken, hashAgentToken } from '../api/src/agent-token';
import { issueSessionToken } from '../api/src/auth';
import { createTempDatabase, type TempDatabase } from './season-test-db';

interface FakeConn extends ConnInfo {
  frames: ResponseFrame[];
  closed: { code: number; reason: string } | null;
}

function fakeConn(): FakeConn {
  const conn = {
    ip: null, host: null, accountId: null, username: null, role: null, sessionId: null, connectedAt: new Date(),
    frames: [] as ResponseFrame[],
    closed: null as { code: number; reason: string } | null,
  } as FakeConn;
  conn.socket = {
    readyState: 1,
    OPEN: 1,
    send: (raw: string) => conn.frames.push(JSON.parse(raw) as ResponseFrame),
    close: (code: number, reason: string) => {
      conn.closed = { code, reason };
    },
  } as never;
  return conn;
}

function agentAt(loggedInAt: number, role: 'agent' | 'player' = 'agent'): ConnInfo {
  return { ...fakeConn(), role, loggedInAt };
}

describe('Agent 连接上限：纯逻辑', () => {
  test('未超上限不踢；超额踢登录最早的，网页与已顶替的不计', () => {
    const a = agentAt(1);
    const b = agentAt(2);
    const web = agentAt(0, 'player');
    assert.deepEqual(pickAgentsToReplace([web, a, b], b, 2), []);
    const c = agentAt(3);
    assert.deepEqual(pickAgentsToReplace([c, web, b, a], c, 2), [a]);
    a.replaced = true;
    assert.deepEqual(pickAgentsToReplace([web, a, b, c], c, 2), [], '已顶替、等待关闭的不再计入');
    a.replaced = false;
    assert.deepEqual(pickAgentsToReplace([web, a, b, c], c, 3), [], '上限调成 3 时 3 条不超额');
  });

  test('网页只留 1 条：新网页顶掉其余网页，Agent 与已顶替的不动', () => {
    const oldWeb = agentAt(1, 'player');
    const gone = agentAt(2, 'player');
    gone.replaced = true;
    const agent = agentAt(3);
    const fresh = agentAt(4, 'player');
    assert.deepEqual(pickPlayersToReplace([oldWeb, gone, agent, fresh], fresh), [oldWeb]);
    assert.deepEqual(pickPlayersToReplace([agent, fresh], fresh), [], '只有自己时不踢');
  });

  test('防互踢：窗口内第 6 次踢人后冷却，冷却结束恢复；窗口外的旧记录不累计', () => {
    const guard = new AgentKickGuard();
    const t0 = 1_000_000;
    for (let i = 0; i < AGENT_KICK_STORM_COUNT - 1; i += 1) {
      guard.recordKick('acc', t0 + i);
    }
    assert.equal(guard.inCooldown('acc', t0 + 10), false);
    guard.recordKick('acc', t0 + 10);
    assert.equal(guard.inCooldown('acc', t0 + 11), true);
    assert.equal(guard.inCooldown('other', t0 + 11), false, '按账号独立');
    assert.equal(guard.inCooldown('acc', t0 + 10 + AGENT_KICK_COOLDOWN_MS), false);

    const slow = new AgentKickGuard();
    for (let i = 0; i < AGENT_KICK_STORM_COUNT * 2; i += 1) {
      slow.recordKick('acc', t0 + i * (AGENT_KICK_WINDOW_MS / 4));
    }
    assert.equal(slow.inCooldown('acc', t0 + AGENT_KICK_STORM_COUNT * 2 * (AGENT_KICK_WINDOW_MS / 4)), false, '每 2.5 分钟一次不算互踢');
  });
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('Agent 连接上限：真实 LOGIN（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let tmp: TempDatabase | undefined;
  let pool: pg.Pool;
  let seasonId: number;
  let seq = 0;

  before(async () => {
    tmp = await createTempDatabase(dbUrl as string, 'agent_conn_limit');
    pool = new pg.Pool({ connectionString: tmp.url, max: 4 });
    await ensureSchema(pool);
    setTimeScaleCache(1);
    const season = await getCurrentSeason(pool);
    assert.ok(season, '播种后应有进行中的赛季');
    seasonId = season.id;
  });

  after(async () => {
    await pool?.end();
    await tmp?.drop();
  });

  async function setLimitSetting(value: unknown): Promise<void> {
    if (value === null) {
      await pool.query(`DELETE FROM settings WHERE key = 'agent_conn_limit'`);
    } else {
      await pool.query(
        `INSERT INTO settings (key, value) VALUES ('agent_conn_limit', $1::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [JSON.stringify({ max: value })],
      );
    }
    setAgentConnLimitCache(null);
  }

  async function makeAccount(): Promise<{ accountId: string; token: string }> {
    const res = await pool.query(
      `INSERT INTO accounts (username, password_hash, season_id) VALUES ($1, 'x', $2) RETURNING id`,
      [`agent-limit-${(seq += 1)}-${Date.now()}`, seasonId],
    );
    const accountId = res.rows[0].id as string;
    const token = generateAgentToken();
    await pool.query(`INSERT INTO agent_tokens (account_id, token_hash, token) VALUES ($1, $2, $3)`, [
      accountId,
      hashAgentToken(token),
      token,
    ]);
    return { accountId, token };
  }

  async function login(ctx: HandlerContext, data: Record<string, unknown>): Promise<{ conn: FakeConn; frame: ResponseFrame }> {
    const conn = fakeConn();
    ctx.registry.add(conn);
    await handleMessage(ctx, conn, JSON.stringify({ op: Op.LOGIN, seq: 1, data }));
    const frame = conn.frames.find((f) => f.op === Op.LOGIN);
    assert.ok(frame, '应收到 LOGIN 应答');
    return { conn, frame };
  }

  /** 模拟 socket 'close'：被服务端关掉的连接走正常断线流程 */
  async function closeIfKicked(ctx: HandlerContext, conns: FakeConn[]): Promise<void> {
    for (const conn of conns) {
      if (conn.closed && conn.accountId) {
        await handleConnectionClosed(ctx, conn);
      }
    }
  }

  test('基础上限读 settings：无记录 / 不合法用默认 3，合法值生效；没有幕僚令时额外名额为 0', async () => {
    assert.equal(DEFAULT_AGENT_CONN_MAX, 3);
    const { accountId } = await makeAccount();
    await setLimitSetting(null);
    assert.equal(await baseAgentConnLimit(pool), DEFAULT_AGENT_CONN_MAX);
    await setLimitSetting(0);
    assert.equal(await baseAgentConnLimit(pool), DEFAULT_AGENT_CONN_MAX, '0 不合法，按默认');
    await setLimitSetting('5');
    assert.equal(await baseAgentConnLimit(pool), DEFAULT_AGENT_CONN_MAX, '字符串不合法，按默认');
    await setLimitSetting(5);
    assert.equal(await baseAgentConnLimit(pool), 5);
    assert.equal(await agentConnLimitFor(pool, accountId), 5, '实际上限 = 基础 + 额外（没有幕僚令，额外为 0）');
    await setLimitSetting(null);
  });

  test('默认上限 3：3 个 Agent 都在线，第 4 个顶掉最早的', async () => {
    await setLimitSetting(null);
    const { token } = await makeAccount();
    const ctx: HandlerContext = { pool, registry: new ConnectionRegistry(), passwordDisabledHosts: new Set() };
    const conns: FakeConn[] = [];
    for (let i = 0; i < 4; i += 1) {
      const next = await login(ctx, { token, asAgent: true });
      assert.ok(next.frame.ok);
      conns.push(next.conn);
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (i < 3) {
        assert.ok(conns.every((conn) => conn.closed === null), `第 ${i + 1} 个不应顶替任何人`);
      }
    }
    assert.equal(conns[0]?.closed?.code, AGENT_REPLACED_CLOSE_CODE);
    assert.ok(conns.slice(1).every((conn) => conn.closed === null));
    await setLimitSetting(null);
  });

  test('上限调成 2：第 3 个 Agent 顶掉最早的（4004）；网页连接不计数、不被踢，记 agent_disconnected', async () => {
    await setLimitSetting(2);
    const { accountId, token } = await makeAccount();
    const ctx: HandlerContext = { pool, registry: new ConnectionRegistry(), passwordDisabledHosts: new Set() };
    const session = await issueSessionToken(pool, accountId);
    const web = await login(ctx, { token: session.token, asAgent: false });
    assert.ok(web.frame.ok);
    const a = await login(ctx, { token, asAgent: true });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const b = await login(ctx, { token, asAgent: true });
    assert.ok(a.frame.ok && b.frame.ok);
    assert.equal(a.conn.closed, null, '2 个 Agent 不超额');

    await new Promise((resolve) => setTimeout(resolve, 5));
    const c = await login(ctx, { token, asAgent: true });
    assert.ok(c.frame.ok, '第 3 个 Agent 登录成功');
    assert.deepEqual(a.conn.closed, { code: AGENT_REPLACED_CLOSE_CODE, reason: 'agent replaced' });
    assert.equal(b.conn.closed, null);
    assert.equal(c.conn.closed, null);
    assert.equal(web.conn.closed, null, '网页连接不受影响');

    const before = await pool.query(`SELECT count(*)::int AS n FROM events WHERE account_id = $1 AND type = $2`, [
      accountId,
      EventType.AGENT_DISCONNECTED,
    ]);
    await closeIfKicked(ctx, [a.conn]);
    const afterRows = await pool.query(`SELECT count(*)::int AS n FROM events WHERE account_id = $1 AND type = $2`, [
      accountId,
      EventType.AGENT_DISCONNECTED,
    ]);
    assert.equal(afterRows.rows[0].n, before.rows[0].n + 1, '被顶替按正常断线记 agent_disconnected');
    assert.equal(ctx.registry.agentConnections(accountId).length, 2);
    assert.equal(ctx.registry.connectionsOf(accountId).length, 3);
    await setLimitSetting(null);
  });

  test('互踢满 6 次后冷却：Agent 已满时新登录返回 AGENT_CONN_LIMIT，不踢人', async () => {
    await setLimitSetting(2);
    const { accountId, token } = await makeAccount();
    const ctx: HandlerContext = { pool, registry: new ConnectionRegistry(), passwordDisabledHosts: new Set() };
    const all: FakeConn[] = [];
    for (let i = 0; i < 2 + AGENT_KICK_STORM_COUNT; i += 1) {
      const next = await login(ctx, { token, asAgent: true });
      assert.ok(next.frame.ok, `第 ${i + 1} 次登录应成功`);
      all.push(next.conn);
      await closeIfKicked(ctx, all);
    }
    assert.equal(all.filter((conn) => conn.closed?.code === AGENT_REPLACED_CLOSE_CODE).length, AGENT_KICK_STORM_COUNT);

    const rejected = await login(ctx, { token, asAgent: true });
    assert.equal(rejected.frame.ok, false);
    assert.equal(rejected.frame.error?.code, 'AGENT_CONN_LIMIT');
    assert.equal(rejected.conn.accountId, null, '被拒的连接不绑定');
    const online = ctx.registry.agentConnections(accountId);
    assert.equal(online.length, 2, '已在线的 2 条保持不变');
    assert.ok(online.every((conn) => (conn as FakeConn).closed === null));

    // 冷却期内网页照常登录
    const session = await issueSessionToken(pool, accountId);
    const web = await login(ctx, { token: session.token, asAgent: false });
    assert.ok(web.frame.ok);
    await setLimitSetting(null);
  });

  test('网页每账号只留 1 条：第 2 次网页登录顶掉第 1 条（4005），Agent 不受影响', async () => {
    const { accountId, token } = await makeAccount();
    const ctx: HandlerContext = { pool, registry: new ConnectionRegistry(), passwordDisabledHosts: new Set() };
    const agent = await login(ctx, { token, asAgent: true });
    const session = await issueSessionToken(pool, accountId);
    const first = await login(ctx, { token: session.token, asAgent: false });
    const second = await login(ctx, { token: session.token, asAgent: false });
    assert.ok(agent.frame.ok && first.frame.ok && second.frame.ok);
    assert.deepEqual(first.conn.closed, { code: PLAYER_REPLACED_CLOSE_CODE, reason: 'player replaced' });
    assert.equal(second.conn.closed, null);
    assert.equal(agent.conn.closed, null, '网页登录不影响 Agent');
    await closeIfKicked(ctx, [first.conn]);
    assert.equal(ctx.registry.connectionsOf(accountId).length, 2);

    const agent2 = await login(ctx, { token, asAgent: true });
    assert.ok(agent2.frame.ok);
    assert.equal(second.conn.closed, null, 'Agent 登录不影响网页');
  });

  test('Agent 令牌自报 asAgent=false：按网页计，顶掉已有网页，账号最多 1 条网页连接', async () => {
    const { accountId, token } = await makeAccount();
    const ctx: HandlerContext = { pool, registry: new ConnectionRegistry(), passwordDisabledHosts: new Set() };
    const session = await issueSessionToken(pool, accountId);
    const web = await login(ctx, { token: session.token, asAgent: false });
    const fakes: FakeConn[] = [];
    for (let i = 0; i < 3; i += 1) {
      const fake = await login(ctx, { token, asAgent: false });
      assert.ok(fake.frame.ok);
      fakes.push(fake.conn);
      await closeIfKicked(ctx, [web.conn, ...fakes]);
    }
    assert.equal(web.conn.closed?.code, PLAYER_REPLACED_CLOSE_CODE, '玩家自己的网页被顶掉');
    const players = ctx.registry.connectionsOf(accountId).filter((conn) => conn.role === 'player');
    assert.equal(players.length, 1, '同一时刻只剩 1 条网页连接');
  });
});
