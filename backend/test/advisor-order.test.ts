// 幕僚令（AISLG-291，v126）：配置与续期纯规则；USE_ITEM 的校验、顺延、28 天上限、不叠加；买道具；
// 额外名额接入 Agent 连接上限（第 3 条连得上、第 4 条顶最早的）；到期后周期检查踢最早的（4004）且未超额时不查库；迁移幂等。
// DB 部分需要 TEST_DATABASE_URL（临时集群，测试在其中新建独立库），否则跳过。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { migrateAgentSlotColumn } from '../common/src/advisor-schema';
import {
  ADVISOR_ORDER_DURATION_MS,
  ADVISOR_ORDER_MAX_REMAIN_MS,
  advisorOrderNextUntil,
  itemDef,
} from '../common/src/items';
import { grantItem, loadItems } from '../common/src/items-db';
import { loadAgentSlotUntil } from '../common/src/advisor-order-db';
import { loadIngot } from '../common/src/ingot-db';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { setTimeScaleCache } from '../common/src/time-scale';
import { insertAccountWithCity } from '../api/src/auth';
import { generateAgentToken, hashAgentToken } from '../api/src/agent-token';
import {
  AGENT_REPLACED_CLOSE_CODE,
  agentConnLimitFor,
  extraAgentConnSlots,
  kickExpiredExtraAgents,
  setAgentConnLimitCache,
} from '../api/src/agent-conn-limit';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const DAY = 24 * 3600_000;

test('幕僚令配置：礼金 200 / 元宝 200 / 堆叠 99；时长 7 天、剩余上限 28 天', () => {
  const def = itemDef('advisor_order');
  assert.ok(def);
  assert.deepEqual([def.name, def.shopPrice, def.ingotPrice, def.stackMax], ['幕僚令', 200, 200, 99]);
  assert.equal(ADVISOR_ORDER_DURATION_MS, 7 * DAY);
  assert.equal(ADVISOR_ORDER_MAX_REMAIN_MS, 28 * DAY);
});

test('续期纯规则：未生效 / 已过期从 now 起 7 天；生效中顺延 7 天；顺延后剩余 > 28 天返回 null', () => {
  const now = new Date('2026-12-04T00:00:00Z');
  assert.equal(advisorOrderNextUntil(null, now)?.getTime(), now.getTime() + 7 * DAY);
  assert.equal(advisorOrderNextUntil(new Date(now.getTime() - 1000), now)?.getTime(), now.getTime() + 7 * DAY, '已过期按未生效');
  assert.equal(advisorOrderNextUntil(new Date(now.getTime() + 3 * DAY), now)?.getTime(), now.getTime() + 10 * DAY);
  assert.equal(advisorOrderNextUntil(new Date(now.getTime() + 21 * DAY), now)?.getTime(), now.getTime() + 28 * DAY, '恰好 28 天允许');
  assert.equal(advisorOrderNextUntil(new Date(now.getTime() + 21 * DAY + 1000), now), null, '超过 28 天拒绝');
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('幕僚令（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;
  let seq = 0;
  const tag = `advisor-${Date.now()}`;

  before(async () => {
    setTimeScaleCache(1);
    db = await createTempDatabase(dbUrl as string, 'advisor');
    pool = new pg.Pool({ connectionString: db.url, max: 6 });
    await ensureSchema(pool);
    setAgentConnLimitCache(null);
  });

  after(async () => {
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

  async function callAs(accountId: string, op: number, data?: Record<string, unknown>, role: 'player' | 'agent' = 'player'): Promise<ResponseFrame> {
    const sent: ResponseFrame[] = [];
    const socket = { readyState: 1, OPEN: 1, send: (raw: string) => sent.push(JSON.parse(raw)), close: () => undefined } as never;
    const registry = new ConnectionRegistry();
    const conn: ConnInfo = { socket, ip: null, host: null, accountId, username: null, role, sessionId: null, connectedAt: new Date() };
    registry.add(conn);
    const ctx: HandlerContext = { pool, registry, passwordDisabledHosts: new Set() };
    await handleMessage(ctx, conn, JSON.stringify({ op, seq: 1, data }));
    const frame = sent.find((f) => f.op === op);
    assert.ok(frame, `op ${op} 没有响应`);
    return frame;
  }

  const use = (id: string, data: Record<string, unknown> = { itemId: 'advisor_order' }, role: 'player' | 'agent' = 'player') =>
    callAs(id, Op.USE_ITEM, data, role);

  test('迁移幂等：重复执行不报错，新列可空', async () => {
    const client = await pool.connect();
    try {
      await migrateAgentSlotColumn(client);
      await migrateAgentSlotColumn(client);
    } finally {
      client.release();
    }
    const col = await pool.query(
      `SELECT is_nullable FROM information_schema.columns WHERE table_name = 'accounts' AND column_name = 'agent_slot_until'`,
    );
    assert.equal(col.rows[0]?.is_nullable, 'YES');
  });

  test('礼金 200 / 元宝 200 能买；礼金不足报 INSUFFICIENT_GIFT，元宝不足报 INSUFFICIENT_INGOT', async () => {
    const id = await newAccount();
    const gift = await callAs(id, Op.BUY_ITEM, { itemId: 'advisor_order', count: 2, expectedPrice: 200 });
    assert.equal(gift.ok, true, JSON.stringify(gift));
    assert.equal((gift.data as { gift: number }).gift, 1000 - 400);
    const broke = await callAs(id, Op.BUY_ITEM, { itemId: 'advisor_order', count: 4, expectedPrice: 200 });
    assert.equal(broke.error?.code, 'INSUFFICIENT_GIFT');
    const noIngot = await callAs(id, Op.BUY_ITEM, { itemId: 'advisor_order', count: 1, expectedPrice: 200, currency: 'ingot' });
    assert.equal(noIngot.error?.code, 'INSUFFICIENT_INGOT');
    await pool.query(`UPDATE accounts SET ingot = 500 WHERE id = $1`, [id]);
    const paid = await callAs(id, Op.BUY_ITEM, { itemId: 'advisor_order', count: 1, expectedPrice: 200, currency: 'ingot' });
    assert.equal(paid.ok, true, JSON.stringify(paid));
    assert.equal(await loadIngot(pool, id), 300);
    assert.equal((await loadItems(pool, id)).advisor_order, 3);
  });

  test('USE_ITEM 参数：缺 itemId → INVALID_PARAMS；其他道具 / 未知 id → ITEM_NOT_USABLE；没有 → INSUFFICIENT_ITEM；都不改数据', async () => {
    const id = await newAccount();
    assert.equal((await use(id, {})).error?.code, 'INVALID_PARAMS');
    assert.equal((await use(id, { itemId: 7 })).error?.code, 'INVALID_PARAMS');
    assert.equal((await use(id, { itemId: 'city_order' })).error?.code, 'ITEM_NOT_USABLE');
    assert.equal((await use(id, { itemId: 'nope' })).error?.code, 'ITEM_NOT_USABLE');
    assert.equal((await use(id)).error?.code, 'INSUFFICIENT_ITEM');
    assert.equal(await loadAgentSlotUntil(pool, id), null);
  });

  test('使用：消耗 1 张，从现在起 7 天，上限 +1；再用顺延 7 天、名额仍 +1；Agent 也能用', async () => {
    const id = await newAccount();
    await give(id, 3);
    assert.equal(await extraAgentConnSlots(pool, id), 0);
    setAgentConnLimitCache(null);
    const first = await use(id);
    assert.equal(first.ok, true, JSON.stringify(first));
    const d1 = first.data as { count: number; agentSlotUntil: string; extended: boolean; agentConnLimit: number };
    assert.equal(d1.count, 2);
    assert.equal(d1.extended, false);
    assert.equal(d1.agentConnLimit, 3);
    const until1 = new Date(d1.agentSlotUntil).getTime();
    assert.ok(Math.abs(until1 - (Date.now() + 7 * DAY)) < 60_000);
    assert.equal(await extraAgentConnSlots(pool, id), 1);
    assert.equal(await agentConnLimitFor(pool, id), 3);

    const second = await use(id, { itemId: 'advisor_order' }, 'agent');
    assert.equal(second.ok, true, JSON.stringify(second));
    const d2 = second.data as { count: number; agentSlotUntil: string; extended: boolean };
    assert.equal(d2.extended, true);
    assert.equal(new Date(d2.agentSlotUntil).getTime(), until1 + 7 * DAY);
    assert.equal(await agentConnLimitFor(pool, id), 3, '不叠加');
    assert.equal((await loadItems(pool, id)).advisor_order, 1);

    // 事件流：每次消耗写 item_used
    const used = await pool.query(`SELECT count(*)::int AS n FROM events WHERE account_id = $1 AND type = 'item_used'`, [id]);
    assert.equal(used.rows[0].n, 2);

    // GET_ITEMS / GET_STATE 带 agentSlotUntil
    const items = await callAs(id, Op.GET_ITEMS, {});
    assert.equal((items.data as { agentSlotUntil: string }).agentSlotUntil, d2.agentSlotUntil);
    const state = await callAs(id, Op.GET_STATE, {});
    assert.equal((state.data as { agentSlotUntil: string }).agentSlotUntil, d2.agentSlotUntil);
  });

  test('剩余超过 28 天拒绝：4 张用满 28 天，第 5 张 ADVISOR_ORDER_MAX_DURATION，不消耗不改动', async () => {
    const id = await newAccount();
    await give(id, 5);
    for (let i = 0; i < 4; i += 1) {
      const ok = await use(id);
      assert.equal(ok.ok, true, `第 ${i + 1} 张：${JSON.stringify(ok)}`);
    }
    const before = await loadAgentSlotUntil(pool, id);
    const denied = await use(id);
    assert.equal(denied.ok, false);
    assert.equal(denied.error?.code, 'ADVISOR_ORDER_MAX_DURATION');
    const info = denied.data as { maxDays: number; remainSeconds: number; agentSlotUntil: string };
    assert.equal(info.maxDays, 28);
    assert.ok(info.remainSeconds > 27 * 86400);
    assert.equal((await loadItems(pool, id)).advisor_order, 1, '被拒不消耗');
    assert.equal((await loadAgentSlotUntil(pool, id))?.getTime(), before?.getTime());
  });

  test('已过期后再用：从现在重新起算 7 天', async () => {
    const id = await newAccount();
    await give(id, 1);
    await pool.query(`UPDATE accounts SET agent_slot_until = now() - interval '1 day' WHERE id = $1`, [id]);
    assert.equal(await extraAgentConnSlots(pool, id), 0, '过期后没有额外名额');
    const res = await use(id);
    assert.equal(res.ok, true);
    assert.equal((res.data as { extended: boolean }).extended, false);
  });

  test('成功后推送 items_changed（带 agentSlotUntil）给其他连接，发起连接不收', async () => {
    const id = await newAccount();
    await give(id, 1);
    const registry = new ConnectionRegistry();
    const sentA: ResponseFrame[] = [];
    const sentB: ResponseFrame[] = [];
    const mk = (sink: ResponseFrame[]): ConnInfo => ({
      socket: { readyState: 1, OPEN: 1, send: (raw: string) => sink.push(JSON.parse(raw)), close: () => undefined } as never,
      ip: null, host: null, accountId: id, username: null, role: 'player', sessionId: null, connectedAt: new Date(),
    });
    const a = mk(sentA);
    const b = mk(sentB);
    registry.bind(a, id);
    registry.bind(b, id);
    const ctx: HandlerContext = { pool, registry, passwordDisabledHosts: new Set() };
    await handleMessage(ctx, a, JSON.stringify({ op: Op.USE_ITEM, seq: 3, data: { itemId: 'advisor_order' } }));
    assert.equal(sentA.filter((f) => f.op === Op.PUSH_ACCOUNT_STATE).length, 0);
    const push = sentB.find((f) => f.op === Op.PUSH_ACCOUNT_STATE) as unknown as { data: { reason: string; agentSlotUntil: string; items: Record<string, number> } };
    assert.ok(push);
    assert.equal(push.data.reason, 'items_changed');
    assert.ok(push.data.agentSlotUntil);
    assert.equal(push.data.items.advisor_order, 0);
  });

  const closedCode = (a: { rec: { closed: { code: number } | null } }): number | null => a.rec.closed?.code ?? null;

  async function agentLogin(ctx: HandlerContext, token: string): Promise<{ conn: ConnInfo; rec: { closed: { code: number } | null } }> {
    const rec = { closed: null as { code: number } | null };
    const conn: ConnInfo = {
      socket: { readyState: 1, OPEN: 1, send: () => undefined, close: (code: number) => { rec.closed = { code }; } } as never,
      ip: null, host: null, accountId: null, username: null, role: null, sessionId: null, connectedAt: new Date(),
    };
    ctx.registry.add(conn);
    await handleMessage(ctx, conn, JSON.stringify({ op: Op.LOGIN, seq: 1, data: { token, asAgent: true } }));
    return { conn, rec };
  }

  test('连接上限：生效中第 3 个 Agent 连得上，第 4 个顶掉最早的；到期后周期检查关掉最早的（4004），之后只留 2 条', async () => {
    const id = await newAccount();
    const token = generateAgentToken();
    await pool.query(`UPDATE agent_tokens SET token_hash = $2, token = $3 WHERE account_id = $1`, [id, hashAgentToken(token), token]);
    setAgentConnLimitCache(null);
    await give(id, 1);
    assert.equal((await use(id)).ok, true);

    const ctx: HandlerContext = { pool, registry: new ConnectionRegistry(), passwordDisabledHosts: new Set() };
    const agents = [];
    for (let i = 0; i < 3; i += 1) {
      agents.push(await agentLogin(ctx, token));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(agents.every((a) => closedCode(a) === null), '3 条都在线');
    const fourth = await agentLogin(ctx, token);
    assert.equal(closedCode(agents[0]!), AGENT_REPLACED_CLOSE_CODE, '第 4 条顶掉最早的');
    assert.equal(closedCode(agents[1]!), null);
    // 被顶掉的连接走关闭流程（从注册表移除）
    ctx.registry.remove(agents[0]!.conn);
    assert.equal(await kickExpiredExtraAgents(pool, ctx.registry), 0, '生效中不踢');

    // 到期
    await pool.query(`UPDATE accounts SET agent_slot_until = now() - interval '1 second' WHERE id = $1`, [id]);
    assert.equal(await kickExpiredExtraAgents(pool, ctx.registry), 1);
    assert.equal(closedCode(agents[1]!), AGENT_REPLACED_CLOSE_CODE, '最早的剩余连接被关');
    assert.equal(closedCode(agents[2]!), null);
    assert.equal(closedCode(fourth), null);
    assert.equal(await kickExpiredExtraAgents(pool, ctx.registry), 0, '已顶替的不重复计');
  });

  test('周期检查：在线 Agent 数没超过基础上限时不查数据库', async () => {
    const registry = new ConnectionRegistry();
    const mk = (accountId: string): ConnInfo => ({
      socket: { readyState: 1, OPEN: 1, send: () => undefined, close: () => undefined } as never,
      ip: null, host: null, accountId, username: null, role: 'agent', sessionId: null, connectedAt: new Date(),
    });
    registry.bind(mk('a'), 'a');
    registry.bind(mk('a'), 'a');
    registry.bind(mk('b'), 'b');
    setAgentConnLimitCache(2);
    let queries = 0;
    const fakePool = { query: async () => { queries += 1; return { rows: [], rowCount: 0 }; } } as unknown as pg.Pool;
    assert.equal(await kickExpiredExtraAgents(fakePool, registry), 0);
    assert.equal(queries, 0, '不超基础上限不碰库');
    setAgentConnLimitCache(null);
  });
});
