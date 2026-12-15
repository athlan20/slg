// 幕僚令提升 Agent 请求额度（AISLG-318，v143）：生效中的幕僚令张数（最多计 3 张）决定 Agent 的
// 每分钟限速额度——GET_STATE / GET_WORLD_MAP 各 +200、GET_TILE +600、合计 +1000；与本账号在线的
// Agent 连接数无关，使用成功立即生效、到期当刻回到基础额度。降额后历史用量超过新上限时照常拒绝，
// retryAfterMs 等到队列降到新上限以下所需的那一笔过期。DB 部分需要 TEST_DATABASE_URL。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { ADVISOR_QUOTA_MAX, advisorQuotaOrders, itemDef } from '../common/src/items';
import { grantItem } from '../common/src/items-db';
import { Op, type ResponseFrame } from '../common/src/protocol';
import {
  AGENT_QUOTA_BASE,
  AGENT_QUOTA_PER_ORDER,
  agentRateLimitQuota,
  RATE_LIMIT_QUOTAS,
  RATE_LIMIT_WINDOW_MS,
} from '../common/src/rate-limit-config';
import { setTimeScaleCache } from '../common/src/time-scale';
import {
  agentQuotaOrders,
  clearAgentQuotaCache,
  rememberAgentSlot,
  sweepAgentQuotaCache,
} from '../api/src/agent-quota';
import { RateLimiter } from '../api/src/rate-limit';
import { setMaintenanceCacheForTest } from '../api/src/maintenance-gate';
import { DEFAULT_AGENT_CONN_MAX, extraAgentConnSlots, setAgentConnLimitCache } from '../api/src/agent-conn-limit';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { insertAccountWithCity } from '../api/src/auth';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const STATE = 10;
const MAP = 30;
const TILE = 31;
const OTHER = 99;

test('配额表：0～4 张；第 4 张起不再加额度；本需求的基础额度 200/200/600/2000', () => {
  assert.equal(ADVISOR_QUOTA_MAX, 3);
  assert.deepEqual(AGENT_QUOTA_BASE, { perOp: { [STATE]: 200, [MAP]: 200, [TILE]: 600 }, total: 2000 });
  assert.deepEqual(AGENT_QUOTA_PER_ORDER, { perOp: { [STATE]: 200, [MAP]: 200, [TILE]: 600 }, total: 1000 });
  const table = [0, 1, 2, 3, 4].map((n) => {
    const q = agentRateLimitQuota(n);
    return [q.perOp[STATE], q.perOp[MAP], q.perOp[TILE], q.total];
  });
  assert.deepEqual(table, [
    [200, 200, 600, 2000],
    [400, 400, 1200, 3000],
    [600, 600, 1800, 4000],
    [800, 800, 2400, 5000],
    [800, 800, 2400, 5000],
  ]);
  // 非法输入按 0 张处理；负数 / 小数 / 超上限都截断
  assert.deepEqual(agentRateLimitQuota(-2), RATE_LIMIT_QUOTAS.agent);
  assert.deepEqual(agentRateLimitQuota(Number.NaN), RATE_LIMIT_QUOTAS.agent);
  assert.deepEqual(agentRateLimitQuota(1.9), agentRateLimitQuota(1));
  assert.deepEqual(agentRateLimitQuota(9), agentRateLimitQuota(3));
  // 网页额度不受幕僚令影响
  assert.equal(RATE_LIMIT_QUOTAS.player.total, 1200);
  assert.deepEqual(RATE_LIMIT_QUOTAS.player.perOp, { [STATE]: 120, [MAP]: 240, [TILE]: 240 });
});

test('生效判定：只看未过期的幕僚令，最多计 3 张，与连接数无关', () => {
  const now = new Date('2026-12-04T00:00:00Z');
  const until = new Date(now.getTime() + 3_600_000);
  assert.equal(advisorQuotaOrders(1, until, now), 1);
  assert.equal(advisorQuotaOrders(5, until, now), 3);
  assert.equal(advisorQuotaOrders(5, null, now), 0);
  assert.equal(advisorQuotaOrders(5, now, now), 0, '到期当刻算 0 张');
  assert.equal(advisorQuotaOrders(2, new Date(now.getTime() - 1), now), 0);
  assert.equal(advisorQuotaOrders(-1, until, now), 0);
  assert.equal(itemDef('advisor_order')?.desc.includes('请求额度'), true, '道具说明同步');
});

test('限速器按传入配额判定：3 张时可放行 800 次 GET_STATE，第 801 次被拒', () => {
  const rl = new RateLimiter(() => 0);
  const quota = agentRateLimitQuota(3);
  for (let i = 0; i < 800; i += 1) {
    assert.equal(rl.check('bonus3', 'agent', STATE, 1, false, quota).allowed, true);
  }
  const denied = rl.check('bonus3', 'agent', STATE, 1, false, quota);
  assert.equal(denied.allowed, false);
  assert.equal(denied.rateLimit.op?.limit, 800);
  assert.equal(denied.rateLimit.op?.remaining, 0);
  assert.equal(denied.rateLimit.total.limit, 5000);
});

test('降额：历史用量高于新上限时拒绝，retryAfterMs 等到队列降到新上限以下的那一笔过期', () => {
  const t = { now: 0 };
  const rl = new RateLimiter(() => t.now);
  const bonus3 = agentRateLimitQuota(3);
  // 5000 次其他协议请求，每 10ms 一笔（首笔 t=0、末笔 t=49990），恰好在 3 张额度的总量上限上
  for (let i = 0; i < 5000; i += 1) {
    rl.check('downgrade', 'agent', OTHER, 1, false, bonus3);
    t.now += 10;
  }
  t.now -= 10; // 末笔后不回拨时钟，保持末笔时刻
  const base = agentRateLimitQuota(0);
  const denied = rl.check('downgrade', 'agent', OTHER, 1, false, base);
  assert.equal(denied.allowed, false);
  assert.equal(denied.rateLimit.limitedBy, 'total');
  assert.equal(denied.rateLimit.total.limit, 2000, '快照显示当前（降额后）上限');
  assert.equal(denied.rateLimit.total.remaining, 0);
  // 要等第 3001 笔（t=30000）过期：30000 + 60000 - 49990 = 40010 → 向上取整 40100
  assert.equal(denied.retryAfterMs, 40_100);
  t.now += denied.retryAfterMs;
  const recovered = rl.check('downgrade', 'agent', OTHER, 1, false, base);
  assert.equal(recovered.allowed, true);
  assert.equal(recovered.rateLimit.total.remaining, 9);
});

test('降额：单项共用队列同样逐笔释放（1 张 → 0 张的 GET_WORLD_MAP）', () => {
  const t = { now: 0 };
  const rl = new RateLimiter(() => t.now);
  const bonus1 = agentRateLimitQuota(1);
  for (let i = 0; i < 400; i += 1) {
    assert.equal(rl.check('op-downgrade', 'agent', MAP, 1, false, bonus1).allowed, true);
    t.now += 10;
  }
  t.now -= 10;
  const base = agentRateLimitQuota(0);
  const denied = rl.check('op-downgrade', 'agent', MAP, 1, false, base);
  assert.equal(denied.allowed, false);
  assert.equal(denied.rateLimit.limitedBy, 'op');
  assert.equal(denied.rateLimit.op?.limit, 200);
  // 第 201 笔（t=2000）过期：2000 + 60000 - 3990 = 58010 → 58100
  assert.equal(denied.retryAfterMs, 58_100);
  t.now += denied.retryAfterMs;
  assert.equal(rl.check('op-downgrade', 'agent', MAP, 1, false, base).allowed, true);
});

test('额度变化不清空窗口：加成增加后保留已用记录', () => {
  const rl = new RateLimiter(() => 0);
  const base = agentRateLimitQuota(0);
  for (let i = 0; i < 1999; i += 1) {
    rl.check('grow', 'agent', OTHER, 1, false, base);
  }
  const bonus1 = agentRateLimitQuota(1);
  const grown = rl.check('grow', 'agent', OTHER, 1, false, bonus1);
  assert.equal(grown.allowed, true);
  assert.equal(grown.rateLimit.total.limit, 3000);
  assert.equal(grown.rateLimit.total.remaining, 1000, '已用的 2000 笔不因加成变化清零');
  assert.equal(RATE_LIMIT_WINDOW_MS, 60_000);
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('幕僚令额度（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;
  let seq = 0;
  const tag = `advisor-quota-${Date.now()}`;

  before(async () => {
    setTimeScaleCache(1);
    db = await createTempDatabase(dbUrl as string, 'advisorquota');
    pool = new pg.Pool({ connectionString: db.url, max: 6 });
    await ensureSchema(pool);
    setAgentConnLimitCache(null);
    clearAgentQuotaCache();
    setMaintenanceCacheForTest(true);
  });

  after(async () => {
    clearAgentQuotaCache();
    setMaintenanceCacheForTest(false);
    await pool?.end();
    await db?.drop();
  });

  async function newAccount(): Promise<string> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const created = await insertAccountWithCity(client, { username: `${tag}-${(seq += 1)}`, passwordHash: 'x', signupIp: null });
      await client.query('COMMIT');
      return created.id;
    } finally {
      client.release();
    }
  }

  async function give(accountId: string, n: number): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await grantItem(client, accountId, 'advisor_order', n, 'test');
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  }

  function makeConn(accountId: string): { ctx: HandlerContext; conn: ConnInfo; sent: ResponseFrame[] } {
    const sent: ResponseFrame[] = [];
    const socket = { readyState: 1, OPEN: 1, send: (raw: string) => sent.push(JSON.parse(raw)), close: () => undefined } as never;
    const registry = new ConnectionRegistry();
    const conn: ConnInfo = { socket, ip: null, host: null, accountId, username: null, role: 'agent', sessionId: null, connectedAt: new Date() };
    registry.add(conn);
    return { ctx: { pool, registry, passwordDisabledHosts: new Set() }, conn, sent };
  }

  /** 发一条请求并取回该 op 的响应（维护态短路业务逻辑，只验证限速判定） */
  async function callAs(accountId: string, op: number, data?: Record<string, unknown>): Promise<ResponseFrame> {
    const { ctx, conn, sent } = makeConn(accountId);
    await handleMessage(ctx, conn, JSON.stringify({ op, seq: 1, data }));
    const frame = sent.find((f) => f.op === op);
    assert.ok(frame, `op ${op} 没有响应`);
    return frame;
  }

  /** 使用幕僚令：USE_ITEM 不是维护态豁免协议，先短暂关掉维护态（其余请求都靠维护态短路业务） */
  async function useOrder(accountId: string): Promise<ResponseFrame> {
    setMaintenanceCacheForTest(false);
    try {
      return await callAs(accountId, Op.USE_ITEM, { itemId: 'advisor_order' });
    } finally {
      setMaintenanceCacheForTest(true);
    }
  }

  test('0/1/2/3/4 张：使用成功立即生效，额度 200→800，合计 2000→5000，第 4 张只加连接名额', async () => {
    setMaintenanceCacheForTest(true);
    const id = await newAccount();
    await give(id, 5);
    // 未使用：基础额度（首次读取走一次数据库）
    const base = await callAs(id, Op.GET_STATE);
    assert.deepEqual([base.rateLimit?.op?.limit, base.rateLimit?.total.limit], [200, 2000]);
    assert.equal(agentQuotaOrders(pool, id), 0);
    const expected = [
      { slots: 1, state: 400, total: 3000 },
      { slots: 2, state: 600, total: 4000 },
      { slots: 3, state: 800, total: 5000 },
      { slots: 4, state: 800, total: 5000 },
    ];
    for (const step of expected) {
      const used = await useOrder(id);
      assert.equal(used.ok, true, JSON.stringify(used));
      assert.equal((used.data as { agentSlotCount: number }).agentSlotCount, step.slots);
      assert.equal((used.data as { agentConnLimit: number }).agentConnLimit, DEFAULT_AGENT_CONN_MAX + step.slots);
      // 下一次请求就按新额度判定（不查库）
      const frame = await callAs(id, Op.GET_STATE);
      assert.equal(frame.rateLimit?.op?.limit, step.state);
      assert.equal(frame.rateLimit?.total.limit, step.total);
      assert.equal(await extraAgentConnSlots(pool, id), Math.min(step.slots, 10 - DEFAULT_AGENT_CONN_MAX));
    }
    // 第 4 张起额度不变，但连接名额仍然 +1
    assert.equal(agentQuotaOrders(pool, id), 3);
  });

  test('到期当刻回到基础额度（缓存里的到期时刻直接生效，不必等重读库）', async () => {
    const id = await newAccount();
    await give(id, 1);
    assert.equal((await useOrder(id)).ok, true);
    assert.equal(agentQuotaOrders(pool, id), 1);
    // 模拟到期：把缓存里的到期时刻改成 80ms 后（库里的行仍在生效，验证额度是按时刻算的）
    rememberAgentSlot(id, 1, new Date(Date.now() + 80));
    for (let i = 0; i < 300; i += 1) {
      const frame = await callAs(id, Op.GET_STATE);
      assert.equal(frame.error?.code, 'MAINTENANCE');
      assert.equal(frame.rateLimit?.op?.limit, 400);
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
    const denied = await callAs(id, Op.GET_STATE);
    assert.equal(denied.error?.code, 'RATE_LIMITED', '降额后历史用量 300 > 200 被拒');
    assert.equal(denied.rateLimit?.op?.limit, 200);
    assert.equal(denied.rateLimit?.limitedBy, 'op');
    assert.equal(denied.rateLimit?.op?.remaining, 0);
    const retry = Number(denied.data?.retryAfterMs);
    assert.ok(retry > 0 && retry <= 60_000, `retryAfterMs=${retry}`);
    const row = (await pool.query(`SELECT agent_slot_count AS c FROM accounts WHERE id = $1`, [id])).rows[0] as { c: number };
    assert.equal(row.c, 1, '库里仍记录 1 张，额度按到期时刻算');
  });

  test('同账号所有 Agent 连接共享额度，重连不清空窗口；不同账号隔离', async () => {
    const id = await newAccount();
    const other = await newAccount();
    await give(id, 1);
    assert.equal((await useOrder(id)).ok, true);
    const first = makeConn(id);
    const second = makeConn(id);
    const remaining: number[] = [];
    for (const { ctx, conn } of [first, second, first]) {
      const sent = { frames: [] as ResponseFrame[] };
      (conn.socket as unknown as { send: (raw: string) => void }).send = (raw: string) => sent.frames.push(JSON.parse(raw));
      await handleMessage(ctx, conn, JSON.stringify({ op: Op.GET_WORLD_MAP, seq: 1 }));
      const frame = sent.frames.find((f) => f.op === Op.GET_WORLD_MAP);
      remaining.push(frame?.rateLimit?.op?.remaining ?? -1);
    }
    assert.deepEqual(remaining, [399, 398, 397], '两条连接、重连都合并到同一账号队列');
    const bare = await callAs(other, Op.GET_WORLD_MAP);
    assert.deepEqual([bare.rateLimit?.op?.limit, bare.rateLimit?.total.limit], [200, 2000]);
    assert.equal(bare.rateLimit?.op?.remaining, 199);
  });

  test('不逐请求查库：缓存预热后连续请求不产生任何查询', async () => {
    const id = await newAccount();
    await give(id, 1);
    assert.equal((await useOrder(id)).ok, true, '用一张：缓存写入 + 一次事务');
    let queries = 0;
    const counting = {
      query: (...args: unknown[]) => {
        queries += 1;
        return (pool.query as unknown as (...a: unknown[]) => unknown)(...args);
      },
      connect: () => pool.connect(),
    } as unknown as pg.Pool;
    const { ctx, conn } = makeConn(id);
    ctx.pool = counting;
    for (let i = 0; i < 5; i += 1) {
      await handleMessage(ctx, conn, JSON.stringify({ op: Op.GET_STATE, seq: i + 1 }));
    }
    assert.equal(queries, 0);
  });

  test('额度缓存回收：空闲条目被清掉，下一次请求重新按库里的状态判定', async () => {
    const id = await newAccount();
    await give(id, 1);
    assert.equal((await useOrder(id)).ok, true);
    clearAgentQuotaCache();
    assert.equal(agentQuotaOrders(pool, id), 0, '未命中先按基础额度');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(agentQuotaOrders(pool, id), 1, '后台读到库里的 1 张');
    assert.equal(sweepAgentQuotaCache(Date.now() + 20 * 60_000), 1, '空闲 10 分钟后回收');
    assert.equal(agentQuotaOrders(pool, id), 0, '回收后再按基础额度并重新后台读取');
  });
});