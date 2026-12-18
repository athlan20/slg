// 幕僚令（AISLG-291，v126；AISLG-292，v127 改版）：配置与规则纯函数（每张 +1 条、统一延期 7 天、封顶 10 条 / 28 天）；
// USE_ITEM 的校验、满额拒绝不扣道具；买道具（100 / 100）；额外名额接入 Agent 连接上限；
// 到期后周期检查踢最早的（4004）且未超额时不查库；迁移幂等并把 291 的旧数据转成 1 条。
// DB 部分需要 TEST_DATABASE_URL（临时集群，测试在其中新建独立库），否则跳过。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { migrateAgentSlotColumn } from '../common/src/advisor-schema';
import {
  ADVISOR_ORDER_DURATION_MS,
  ADVISOR_ORDER_MAX_REMAIN_MS,
  advisorOrderNext,
  effectiveExtraSlots,
  AGENT_CONN_TOTAL_MAX,
  itemDef,
} from '../common/src/items';
import { grantItem, loadItems } from '../common/src/items-db';
import { loadAgentSlot } from '../common/src/advisor-order-db';
import { loadIngot } from '../common/src/ingot-db';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { setTimeScaleCache } from '../common/src/time-scale';
import { insertAccountWithCity } from '../api/src/auth';
import { generateAgentToken, hashAgentToken } from '../api/src/agent-token';
import {
  AGENT_REPLACED_CLOSE_CODE,
  agentConnLimitFor,
  DEFAULT_AGENT_CONN_MAX,
  extraAgentConnSlots,
  kickExpiredExtraAgents,
  setAgentConnLimitCache,
} from '../api/src/agent-conn-limit';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const DAY = 24 * 3600_000;

test('幕僚令配置：礼金 100 / 元宝 100 / 堆叠 99；时长 7 天、到期上限 28 天、总数封顶 10；默认基础上限 3', () => {
  const def = itemDef('advisor_order');
  assert.ok(def);
  assert.deepEqual([def.name, def.shopPrice, def.ingotPrice, def.stackMax], ['幕僚令', 100, 100, 99]);
  assert.equal(ADVISOR_ORDER_DURATION_MS, 7 * DAY);
  assert.equal(ADVISOR_ORDER_MAX_REMAIN_MS, 28 * DAY);
  assert.equal(AGENT_CONN_TOTAL_MAX, 10);
  assert.equal(DEFAULT_AGENT_CONN_MAX, 3);
});

/** 模拟时钟：t0 为第 0 天，use(day) 在第 day 天用一张；返回 null 表示被拒 */
const T0 = new Date('2026-12-04T00:00:00Z').getTime();
const at = (day: number): Date => new Date(T0 + day * DAY);
const dayOf = (d: Date): number => (d.getTime() - T0) / DAY;
function simulate(base: number, uses: number[]): Array<{ count: number; until: number } | null> {
  let state: { count: number; until: Date | null } = { count: 0, until: null };
  const out: Array<{ count: number; until: number } | null> = [];
  for (const day of uses) {
    const next = advisorOrderNext(state.count, state.until, at(day), base);
    out.push(next ? { count: next.count, until: dayOf(next.until) } : null);
    if (next) {
      state = next;
    }
  }
  return out;
}

test('规则：首次使用 1 条、7 天后到期（上限 4）；连用 3 张 3 条、21 天后到期（上限 6）', () => {
  assert.deepEqual(simulate(3, [0]), [{ count: 1, until: 7 }]);
  assert.deepEqual(simulate(3, [0, 0, 0]), [{ count: 1, until: 7 }, { count: 2, until: 14 }, { count: 3, until: 21 }]);
});

test('规则：第 1/3/5 天各用 → 第 22 天到期；第 20 天再用 → 额外 4 条（上限 7）、第 29 天到期；过期后第 25 天再用 → 额外 1 条（上限 4）、第 32 天到期', () => {
  const live = simulate(3, [1, 3, 5, 20]);
  assert.deepEqual(live, [{ count: 1, until: 8 }, { count: 2, until: 15 }, { count: 3, until: 22 }, { count: 4, until: 29 }]);
  assert.equal(3 + live[3]!.count, 7);
  const expired = simulate(3, [1, 3, 5, 25]);
  assert.deepEqual(expired[2], { count: 3, until: 22 });
  assert.deepEqual(expired[3], { count: 1, until: 32 }, '过期后从头算');
  assert.equal(3 + expired[3]!.count, 4);
});

test('规则：到期时间最多使用时刻起 28 天；用到第 7 张上限 10 条；之后再用只延期；满额且已到 28 天拒绝', () => {
  const seven = simulate(3, [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(seven.slice(0, 4).map((x) => x?.until), [7, 14, 21, 28]);
  assert.deepEqual(seven[4], { count: 5, until: 28 }, '到期已到 28 天上限，条数仍 +1');
  assert.deepEqual(seven[6], { count: 7, until: 28 });
  assert.equal(3 + seven[6]!.count, AGENT_CONN_TOTAL_MAX);
  assert.equal(seven[7], null, '满额且已到 28 天：拒绝');
  // 满额后过了 10 天再用：只延期（到 now+28 天），不拒绝
  const later = simulate(3, [0, 0, 0, 0, 0, 0, 0, 10]);
  assert.deepEqual(later[7], { count: 7, until: 35 });
  // 基础上限被调大：总数仍封顶 10
  assert.deepEqual(simulate(8, [0, 0, 0]).map((x) => x?.count ?? null), [1, 2, 2], '条数封顶 2，到期时刻仍延期');
  assert.equal(advisorOrderNext(0, null, at(0), 10)?.count, 0, '基础上限已 10：条数不增，但过期状态下到期时刻会变化');
});

test('规则：额外名额只在未过期时生效，且不超过 10 − 基础上限', () => {
  const now = at(0);
  assert.equal(effectiveExtraSlots(3, at(1), now, 3), 3);
  assert.equal(effectiveExtraSlots(3, at(-1), now, 3), 0, '已过期');
  assert.equal(effectiveExtraSlots(3, null, now, 3), 0);
  assert.equal(effectiveExtraSlots(7, at(1), now, 8), 2, '基础上限调大后总数仍封顶 10');
  assert.equal(effectiveExtraSlots(7, at(1), now, 12), 0);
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

  test('执政令双币购买、并发满层回滚、独立到期，幕僚令额度不变', async () => {
    const id = await newAccount();
    const itemId = 'governance_order';
    await pool.query('UPDATE accounts SET ingot=100 WHERE id=$1', [id]);
    for (const [currency, count] of [['gift', 3], ['ingot', 1]] as const) {
      const buy = await callAs(id, Op.BUY_ITEM, { itemId, currency, count, expectedPrice: 100 });
      assert.equal(buy.ok, true, JSON.stringify(buy));
    }
    assert.equal(await loadIngot(pool, id), 0);
    const results = await Promise.all(Array.from({ length: 4 }, () => use(id, { itemId }, 'agent')));
    assert.equal(results.filter(r => r.ok).length, 3, JSON.stringify(results));
    assert.equal(results.find(r => !r.ok)?.error?.code, 'GOVERNANCE_ORDER_LIMIT');
    const bag = (await callAs(id, Op.GET_ITEMS)).data as { governanceUntil: string[]; paidCounts: Record<string, number> };
    assert.equal(bag.governanceUntil.length, 3);
    assert.equal(bag.paidCounts[itemId], 1);
    assert.equal((await loadItems(pool, id))[itemId], 1);
    assert.equal(await extraAgentConnSlots(pool, id, 3), 0);
    const terms = await pool.query('SELECT starts_at,expires_at FROM governance_orders WHERE account_id=$1', [id]);
    for (const t of terms.rows) assert.equal(t.expires_at - t.starts_at, 7 * DAY);
    await pool.query(`UPDATE governance_orders SET starts_at=now()-interval '8 days', expires_at=now()-interval '1 day'
      WHERE id=(SELECT id FROM governance_orders WHERE account_id=$1 LIMIT 1)`, [id]);
    const state = await callAs(id, Op.GET_STATE, {});
    assert.equal((state.data as { governanceUntil: string[] }).governanceUntil.length, 2);
    const last = await use(id, { itemId });
    assert.equal(last.ok, true);
    assert.equal((last.data as { governanceUntil: string[] }).governanceUntil.length, 3);
    assert.equal((await loadItems(pool, id))[itemId], 0);
  });

  test('迁移幂等：重复执行不报错；新列 until 可空、count 非空默认 0；把 291 时期仍生效的账号转成 1 条', async () => {
    const live = await newAccount();
    const expired = await newAccount();
    const fresh = await newAccount();
    const multi = await newAccount();
    // 旧数据：只有 until（count 为默认 0）
    await pool.query(`UPDATE accounts SET agent_slot_until = now() + interval '3 days' WHERE id = $1`, [live]);
    await pool.query(`UPDATE accounts SET agent_slot_until = now() - interval '1 day' WHERE id = $1`, [expired]);
    await pool.query(`UPDATE accounts SET agent_slot_until = now() + interval '5 days', agent_slot_count = 4 WHERE id = $1`, [multi]);
    const untilBefore = (await pool.query(`SELECT agent_slot_until FROM accounts WHERE id = $1`, [live])).rows[0].agent_slot_until as Date;
    for (let i = 0; i < 2; i += 1) {
      const client = await pool.connect();
      try {
        await migrateAgentSlotColumn(client);
      } finally {
        client.release();
      }
    }
    const row = async (id: string) =>
      (await pool.query(`SELECT agent_slot_count AS c, agent_slot_until AS u FROM accounts WHERE id = $1`, [id])).rows[0] as { c: number; u: Date | null };
    const liveRow = await row(live);
    assert.equal(liveRow.c, 1, '旧的生效中记录转成 1 条');
    assert.equal(liveRow.u?.getTime(), untilBefore.getTime(), '到期时间不变');
    assert.equal((await row(expired)).c, 0, '已过期的不转');
    assert.equal((await row(fresh)).c, 0);
    assert.equal((await row(fresh)).u, null);
    assert.equal((await row(multi)).c, 4, '重复迁移不改已有多条的账号');
    assert.equal(await extraAgentConnSlots(pool, live, 3), 1);
    const cols = await pool.query(
      `SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'accounts' AND column_name IN ('agent_slot_until','agent_slot_count')`,
    );
    const nullable = Object.fromEntries(cols.rows.map((c) => [c.column_name, c.is_nullable]));
    assert.deepEqual(nullable, { agent_slot_until: 'YES', agent_slot_count: 'NO' });
  });

  test('礼金 100 / 元宝 100 能买；礼金不足报 INSUFFICIENT_GIFT，元宝不足报 INSUFFICIENT_INGOT', async () => {
    const id = await newAccount();
    const gift = await callAs(id, Op.BUY_ITEM, { itemId: 'advisor_order', count: 2, expectedPrice: 100 });
    assert.equal(gift.ok, true, JSON.stringify(gift));
    assert.equal((gift.data as { gift: number }).gift, 1000 - 200);
    const stale = await callAs(id, Op.BUY_ITEM, { itemId: 'advisor_order', count: 1, expectedPrice: 200 });
    assert.equal(stale.error?.code, 'ITEM_PRICE_CHANGED', '旧价 200 已失效');
    const broke = await callAs(id, Op.BUY_ITEM, { itemId: 'advisor_order', count: 9, expectedPrice: 100 });
    assert.equal(broke.error?.code, 'INSUFFICIENT_GIFT');
    const noIngot = await callAs(id, Op.BUY_ITEM, { itemId: 'advisor_order', count: 1, expectedPrice: 100, currency: 'ingot' });
    assert.equal(noIngot.error?.code, 'INSUFFICIENT_INGOT');
    await pool.query(`UPDATE accounts SET ingot = 500 WHERE id = $1`, [id]);
    const paid = await callAs(id, Op.BUY_ITEM, { itemId: 'advisor_order', count: 1, expectedPrice: 100, currency: 'ingot' });
    assert.equal(paid.ok, true, JSON.stringify(paid));
    assert.equal(await loadIngot(pool, id), 400);
    assert.equal((await loadItems(pool, id)).advisor_order, 3);
  });

  test('USE_ITEM 参数：缺 itemId → INVALID_PARAMS；其他道具 / 未知 id → ITEM_NOT_USABLE；没有 → INSUFFICIENT_ITEM；都不改数据', async () => {
    const id = await newAccount();
    assert.equal((await use(id, {})).error?.code, 'INVALID_PARAMS');
    assert.equal((await use(id, { itemId: 7 })).error?.code, 'INVALID_PARAMS');
    assert.equal((await use(id, { itemId: 'city_order' })).error?.code, 'ITEM_NOT_USABLE');
    assert.equal((await use(id, { itemId: 'nope' })).error?.code, 'ITEM_NOT_USABLE');
    assert.equal((await use(id)).error?.code, 'INSUFFICIENT_ITEM');
    assert.equal((await loadAgentSlot(pool, id)).until, null);
  });

  test('没有幕僚令时上限 3（settings 无记录）；首次使用上限 4、7 天后到期；连用 3 张上限 6、21 天后到期；Agent 也能用', async () => {
    const id = await newAccount();
    await give(id, 3);
    await pool.query(`DELETE FROM settings WHERE key = 'agent_conn_limit'`);
    setAgentConnLimitCache(null);
    assert.equal(await extraAgentConnSlots(pool, id), 0);
    assert.equal(await agentConnLimitFor(pool, id), 3);
    const first = await use(id);
    assert.equal(first.ok, true, JSON.stringify(first));
    const d1 = first.data as { count: number; agentSlotUntil: string; agentSlotCount: number; extended: boolean; agentConnLimit: number };
    assert.equal(d1.count, 2);
    assert.equal(d1.extended, false);
    assert.equal(d1.agentSlotCount, 1);
    assert.equal(d1.agentConnLimit, 4);
    const until1 = new Date(d1.agentSlotUntil).getTime();
    assert.ok(Math.abs(until1 - (Date.now() + 7 * DAY)) < 60_000);
    assert.equal(await agentConnLimitFor(pool, id), 4);

    const second = await use(id, { itemId: 'advisor_order' }, 'agent');
    assert.equal(second.ok, true, JSON.stringify(second));
    const third = await use(id);
    assert.equal(third.ok, true);
    const d3 = third.data as { count: number; agentSlotUntil: string; agentSlotCount: number; extended: boolean; agentConnLimit: number };
    assert.equal(d3.extended, true);
    assert.equal(d3.agentSlotCount, 3);
    assert.equal(d3.agentConnLimit, 6);
    assert.equal(new Date(d3.agentSlotUntil).getTime(), until1 + 14 * DAY, '到期时刻 = 首次 + 3×7 天 − 7 天（首次 7 天后）');
    assert.ok(Math.abs(new Date(d3.agentSlotUntil).getTime() - (Date.now() + 21 * DAY)) < 60_000, '21 天后到期');
    assert.equal(await agentConnLimitFor(pool, id), 6);
    assert.equal((await loadItems(pool, id)).advisor_order, 0);

    const used = await pool.query(`SELECT count(*)::int AS n FROM events WHERE account_id = $1 AND type = 'item_used'`, [id]);
    assert.equal(used.rows[0].n, 3);

    // GET_ITEMS / GET_STATE 带 agentSlotUntil / agentSlotCount / agentConnLimit
    for (const op of [Op.GET_ITEMS, Op.GET_STATE]) {
      const frame = await callAs(id, op, {});
      const data = frame.data as { agentSlotUntil: string; agentSlotCount: number; agentConnLimit: number };
      assert.deepEqual([data.agentSlotUntil, data.agentSlotCount, data.agentConnLimit], [d3.agentSlotUntil, 3, 6]);
    }
  });

  test('第 1/3/5 天各用 → 第 22 天到期；第 20 天再用 → 7 条、第 29 天；过期后再用从头算 4 条（数据库，平移时间模拟）', async () => {
    const id = await newAccount();
    await give(id, 6);
    // 把 until 往回挪 n 天等价于时钟向前走 n 天
    const advance = (days: number) =>
      pool.query(`UPDATE accounts SET agent_slot_until = agent_slot_until - make_interval(days => $2) WHERE id = $1`, [id, days]);
    const remainDays = async (): Promise<number> => {
      const u = (await loadAgentSlot(pool, id)).until;
      return u ? Math.round(((u.getTime() - Date.now()) / DAY) * 10) / 10 : 0;
    };
    await use(id); // 第 1 天
    await advance(2);
    await use(id); // 第 3 天
    await advance(2);
    const third = await use(id); // 第 5 天
    assert.equal((third.data as { agentSlotCount: number }).agentSlotCount, 3);
    assert.equal(await remainDays(), 22 - 5, '第 22 天到期（此刻是第 5 天）');
    await advance(15); // 第 20 天
    const fourth = await use(id);
    const d4 = fourth.data as { agentSlotCount: number; agentConnLimit: number };
    assert.equal(d4.agentSlotCount, 4);
    assert.equal(d4.agentConnLimit, 7);
    assert.equal(await remainDays(), 29 - 20, '第 29 天到期');
    // 过期后（第 25 天：until = 第 29 天，再前进到 30 天以后）
    await advance(10);
    assert.equal(await agentConnLimitFor(pool, id), 3, '过期后上限回到 3');
    const again = await use(id);
    const d5 = again.data as { agentSlotCount: number; agentConnLimit: number; extended: boolean };
    assert.equal(d5.extended, false);
    assert.equal(d5.agentSlotCount, 1, '过期后从头算');
    assert.equal(d5.agentConnLimit, 4);
    assert.ok(Math.abs((await remainDays()) - 7) < 0.1);
  });

  test('继续使用：第 4 张起到期时间卡在 28 天；第 7 张上限 10 条；满额满期拒绝且不扣道具、不改数据；事务回滚', async () => {
    const id = await newAccount();
    await give(id, 9);
    let last: ResponseFrame | undefined;
    for (let i = 1; i <= 7; i += 1) {
      last = await use(id);
      assert.equal(last.ok, true, `第 ${i} 张：${JSON.stringify(last)}`);
      const d = last.data as { agentSlotCount: number; agentConnLimit: number; agentSlotUntil: string };
      assert.equal(d.agentSlotCount, i);
      assert.ok(new Date(d.agentSlotUntil).getTime() - Date.now() <= 28 * DAY + 60_000, `第 ${i} 张到期时间不超过 28 天`);
    }
    assert.equal((last?.data as { agentConnLimit: number }).agentConnLimit, 10);
    const before = await loadAgentSlot(pool, id);
    assert.equal(before.count, 7);
    assert.ok(Math.abs((before.until as Date).getTime() - (Date.now() + 28 * DAY)) < 60_000);

    const denied = await use(id);
    assert.equal(denied.ok, false);
    assert.equal(denied.error?.code, 'ADVISOR_ORDER_MAX_DURATION');
    const info = denied.data as { maxDays: number; remainSeconds: number; agentSlotCount: number };
    assert.equal(info.maxDays, 28);
    assert.equal(info.agentSlotCount, 7);
    assert.ok(info.remainSeconds > 27 * 86400);
    assert.equal((await loadItems(pool, id)).advisor_order, 2, '被拒不消耗');
    const after = await loadAgentSlot(pool, id);
    assert.deepEqual([after.count, after.until?.getTime()], [before.count, before.until?.getTime()]);

    // 过了 10 天再用：条数已满、只延期 7 天（18 → 25 天后），照常使用
    await pool.query(`UPDATE accounts SET agent_slot_until = agent_slot_until - interval '10 days' WHERE id = $1`, [id]);
    const extend = await use(id);
    assert.equal(extend.ok, true, JSON.stringify(extend));
    assert.equal((extend.data as { agentSlotCount: number }).agentSlotCount, 7);
    assert.ok(Math.abs((await loadAgentSlot(pool, id)).until!.getTime() - (Date.now() + 25 * DAY)) < 60_000);
    assert.equal((await loadItems(pool, id)).advisor_order, 1);
  });

  test('已过期后再用：额外条数从 1 重新起算，到期从现在起 7 天', async () => {
    const id = await newAccount();
    await give(id, 1);
    await pool.query(`UPDATE accounts SET agent_slot_until = now() - interval '1 day', agent_slot_count = 5 WHERE id = $1`, [id]);
    assert.equal(await extraAgentConnSlots(pool, id), 0, '过期后没有额外名额');
    const res = await use(id);
    assert.equal(res.ok, true);
    const d = res.data as { extended: boolean; agentSlotCount: number };
    assert.equal(d.extended, false);
    assert.equal(d.agentSlotCount, 1);
  });

  test('成功后推送 items_changed（带 agentSlotUntil / agentSlotCount / agentConnLimit）给其他连接，发起连接不收', async () => {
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
    const push = sentB.find((f) => f.op === Op.PUSH_ACCOUNT_STATE) as unknown as { data: { reason: string; agentSlotUntil: string; agentSlotCount: number; agentConnLimit: number; items: Record<string, number> } };
    assert.ok(push);
    assert.equal(push.data.reason, 'items_changed');
    assert.ok(push.data.agentSlotUntil);
    assert.equal(push.data.agentSlotCount, 1);
    assert.equal(push.data.agentConnLimit, 4);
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

  test('连接上限：默认 3 条 + 幕僚令 1 条：第 4 个 Agent 连得上，第 5 个顶掉最早的；到期后周期检查关掉最早的（4004），回到 3 条', async () => {
    const id = await newAccount();
    const token = generateAgentToken();
    await pool.query(`UPDATE agent_tokens SET token_hash = $2, token = $3 WHERE account_id = $1`, [id, hashAgentToken(token), token]);
    await pool.query(`DELETE FROM settings WHERE key = 'agent_conn_limit'`);
    setAgentConnLimitCache(null);
    await give(id, 1);
    assert.equal((await use(id)).ok, true);

    const ctx: HandlerContext = { pool, registry: new ConnectionRegistry(), passwordDisabledHosts: new Set() };
    const agents = [];
    for (let i = 0; i < 4; i += 1) {
      agents.push(await agentLogin(ctx, token));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(agents.every((a) => closedCode(a) === null), '4 条都在线');
    const fifth = await agentLogin(ctx, token);
    assert.equal(closedCode(agents[0]!), AGENT_REPLACED_CLOSE_CODE, '第 5 条顶掉最早的');
    assert.equal(closedCode(agents[1]!), null);
    // 被顶掉的连接走关闭流程（从注册表移除）
    ctx.registry.remove(agents[0]!.conn);
    assert.equal(await kickExpiredExtraAgents(pool, ctx.registry), 0, '生效中不踢');

    // 到期
    await pool.query(`UPDATE accounts SET agent_slot_until = now() - interval '1 second' WHERE id = $1`, [id]);
    assert.equal(await kickExpiredExtraAgents(pool, ctx.registry), 1);
    assert.equal(closedCode(agents[1]!), AGENT_REPLACED_CLOSE_CODE, '最早的剩余连接被关');
    assert.equal(closedCode(agents[2]!), null);
    assert.equal(closedCode(agents[3]!), null);
    assert.equal(closedCode(fifth), null);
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
