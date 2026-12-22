// 幕僚令（AISLG-291 v126；AISLG-292 v127；AISLG-344 v163 改版）：配置与规则纯函数（每张 +1 条、封顶 10 条、有效期固定对齐本赛季结束时间、新赛季清空）；
// USE_ITEM 的校验、满额拒绝不扣道具、无进行中赛季 / 赛季已结束拒绝不扣道具；买道具（100 / 100）；额外名额接入 Agent 连接上限；
// 换季重置清空已生效幕僚令（保留元宝购买的未用道具）；到期后周期检查踢最早的（4004）且未超额时不查库；迁移幂等并把 291 的旧数据转成 1 条。
// DB 部分需要 TEST_DATABASE_URL（临时集群，测试在其中新建独立库），否则跳过。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { ensureWorld } from '../common/src/world-db';
import { seedArenaNpcs } from '../common/src/arena-db';
import { migrateAgentSlotColumn } from '../common/src/advisor-schema';
import {
  advisorOrderNext,
  effectiveExtraSlots,
  AGENT_CONN_TOTAL_MAX,
  itemDef,
} from '../common/src/items';
import { grantItem, grantPaidItem, loadItems, loadPaidCounts } from '../common/src/items-db';
import { loadAgentSlot } from '../common/src/advisor-order-db';
import { loadIngot } from '../common/src/ingot-db';
import { getCurrentSeason } from '../common/src/season-db';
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
import { runSeasonReset } from '../worker/src/season-reset';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const DAY = 24 * 3600_000;

test('幕僚令配置：礼金 100 / 元宝 100 / 堆叠 99；总数封顶 10；默认基础上限 3；说明含本赛季有效与新赛季清空', () => {
  const def = itemDef('advisor_order');
  assert.ok(def);
  assert.deepEqual([def.name, def.shopPrice, def.ingotPrice, def.stackMax], ['幕僚令', 100, 100, 99]);
  assert.equal(def.desc.includes('本赛季有效'), true);
  assert.equal(def.desc.includes('新赛季清空'), true);
  assert.equal(def.desc.includes('7 天'), false);
  assert.equal(def.desc.includes('28 天'), false);
  assert.equal(def.descEn.includes('current season only'), true);
  assert.equal(AGENT_CONN_TOTAL_MAX, 10);
  assert.equal(DEFAULT_AGENT_CONN_MAX, 3);
});

/** 模拟时钟：t0 为第 0 天，seasonEnd 为第 28 天；use(day) 在第 day 天用一张；返回 null 表示被拒 */
const T0 = new Date('2026-12-04T00:00:00Z').getTime();
const at = (day: number): Date => new Date(T0 + day * DAY);
const dayOf = (d: Date): number => (d.getTime() - T0) / DAY;
function simulate(base: number, uses: number[], seasonEndDay: number | null = 28): Array<{ count: number; until: number } | null> {
  const seasonEnd = seasonEndDay === null ? null : at(seasonEndDay);
  let state: { count: number; until: Date | null } = { count: 0, until: null };
  const out: Array<{ count: number; until: number } | null> = [];
  for (const day of uses) {
    const next = advisorOrderNext(state.count, state.until, at(day), base, seasonEnd);
    out.push(next ? { count: next.count, until: dayOf(next.until) } : null);
    if (next) {
      state = next;
    }
  }
  return out;
}

test('规则：首次与连续使用都对齐本赛季结束时间；无赛季或赛季已结束拒绝', () => {
  assert.deepEqual(simulate(3, [0]), [{ count: 1, until: 28 }]);
  assert.deepEqual(simulate(3, [0, 5, 20]), [
    { count: 1, until: 28 },
    { count: 2, until: 28 },
    { count: 3, until: 28 },
  ]);
  assert.deepEqual(simulate(3, [27]), [{ count: 1, until: 28 }], '赛季末仍对齐到本赛季结束时间');
  assert.deepEqual(simulate(3, [28]), [null], '赛季已结束：拒绝');
  assert.deepEqual(simulate(3, [29]), [null], '超过赛季结束时间：拒绝');
  assert.deepEqual(simulate(3, [0], null), [null], '无进行中赛季：拒绝');
});

test('规则：总数封顶 10 条，满额拒绝；过期后从头算；旧版短于赛季末的到期时间使用新一张后对齐到本赛季末', () => {
  const eight = simulate(3, [0, 0, 0, 0, 0, 0, 0, 0], 28);
  assert.deepEqual(
    eight.slice(0, 7).map((x) => [x?.count, x?.until]),
    [[1, 28], [2, 28], [3, 28], [4, 28], [5, 28], [6, 28], [7, 28]],
  );
  assert.equal(3 + eight[6]!.count, AGENT_CONN_TOTAL_MAX);
  assert.equal(eight[7], null, '满额：拒绝');
  // 基础上限被调大：总数仍封顶 10
  assert.deepEqual(simulate(8, [0, 0, 0], 28).map((x) => x?.count ?? null), [1, 2, null]);
  assert.equal(advisorOrderNext(0, null, at(0), 10, at(28)), null, '基础上限已 10：拒绝');
  // 已过期后重新使用：从 1 开始，对齐赛季结束
  assert.deepEqual(advisorOrderNext(7, at(-1), at(0), 3, at(28)), { count: 1, until: at(28) });
  // 存量未到期但早于本赛季末：叠 1 条并对齐到赛季结束
  assert.deepEqual(advisorOrderNext(3, at(5), at(0), 3, at(28)), { count: 4, until: at(28) });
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
    await ensureWorld(pool);
    await seedArenaNpcs(pool);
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

  test('没有幕僚令时上限 3（settings 无记录）；使用后对齐本赛季结束时间；连用 3 张上限 6 且到期不变；Agent 也能用', async () => {
    const id = await newAccount();
    await give(id, 3);
    await pool.query(`DELETE FROM settings WHERE key = 'agent_conn_limit'`);
    setAgentConnLimitCache(null);
    const season = await getCurrentSeason(pool);
    assert.ok(season);
    assert.equal(await extraAgentConnSlots(pool, id), 0);
    assert.equal(await agentConnLimitFor(pool, id), 3);
    const first = await use(id);
    assert.equal(first.ok, true, JSON.stringify(first));
    const d1 = first.data as { count: number; agentSlotUntil: string; agentSlotCount: number; extended: boolean; agentConnLimit: number };
    assert.equal(d1.count, 2);
    assert.equal(d1.extended, false);
    assert.equal(d1.agentSlotCount, 1);
    assert.equal(d1.agentConnLimit, 4);
    assert.equal(new Date(d1.agentSlotUntil).getTime(), season.endAt.getTime(), '到期对齐本赛季结束时间');
    assert.equal(await agentConnLimitFor(pool, id), 4);

    const second = await use(id, { itemId: 'advisor_order' }, 'agent');
    assert.equal(second.ok, true, JSON.stringify(second));
    const third = await use(id);
    assert.equal(third.ok, true);
    const d3 = third.data as { count: number; agentSlotUntil: string; agentSlotCount: number; extended: boolean; agentConnLimit: number };
    assert.equal(d3.extended, true);
    assert.equal(d3.agentSlotCount, 3);
    assert.equal(d3.agentConnLimit, 6);
    assert.equal(new Date(d3.agentSlotUntil).getTime(), season.endAt.getTime(), '连续使用仍对齐本赛季结束时间');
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

  test('叠满 10 条拒绝且不消耗道具；无进行中赛季 / 本赛季已结束同样拒绝且不消耗道具', async () => {
    const id = await newAccount();
    await give(id, 9);
    const season = await getCurrentSeason(pool);
    assert.ok(season);
    let last: ResponseFrame | undefined;
    for (let i = 1; i <= 7; i += 1) {
      last = await use(id);
      assert.equal(last.ok, true, `第 ${i} 张：${JSON.stringify(last)}`);
      const d = last.data as { agentSlotCount: number; agentConnLimit: number; agentSlotUntil: string };
      assert.equal(d.agentSlotCount, i);
      assert.equal(new Date(d.agentSlotUntil).getTime(), season.endAt.getTime());
    }
    assert.equal((last?.data as { agentConnLimit: number }).agentConnLimit, 10);
    const before = await loadAgentSlot(pool, id);
    assert.equal(before.count, 7);

    const denied = await use(id);
    assert.equal(denied.ok, false);
    assert.equal(denied.error?.code, 'ADVISOR_ORDER_MAX_DURATION');
    const info = denied.data as { reason: string; seasonEndsAt: string; remainSeconds: number; agentSlotCount: number; agentConnLimit: number };
    assert.equal(info.reason, 'slot_full');
    assert.equal(info.seasonEndsAt, season.endAt.toISOString());
    assert.equal(info.agentSlotCount, 7);
    assert.equal(info.agentConnLimit, 10);
    assert.ok(info.remainSeconds > 0);
    assert.equal((await loadItems(pool, id)).advisor_order, 2, '被拒不消耗');
    const after = await loadAgentSlot(pool, id);
    assert.deepEqual([after.count, after.until?.getTime()], [before.count, before.until?.getTime()]);

    // 赛季已结束：新账号使用也被拒且不消耗
    const other = await newAccount();
    await give(other, 1);
    const origEndAt = season.endAt;
    await pool.query(`UPDATE seasons SET end_at = now() - interval '1 minute' WHERE id = $1`, [season.id]);
    try {
      const ended = await use(other);
      assert.equal(ended.ok, false);
      assert.equal(ended.error?.code, 'ADVISOR_ORDER_MAX_DURATION');
      assert.equal((ended.data as { reason: string }).reason, 'season_ended');
      assert.equal((await loadItems(pool, other)).advisor_order, 1, '赛季已结束被拒不消耗');
      assert.equal((await loadAgentSlot(pool, other)).until, null);

      // 无活跃赛季：同样拒绝且不消耗
      await pool.query(`UPDATE seasons SET status = 'ended' WHERE id = $1`, [season.id]);
      const noSeason = await use(other);
      assert.equal(noSeason.ok, false);
      assert.equal(noSeason.error?.code, 'ADVISOR_ORDER_MAX_DURATION');
      assert.equal((noSeason.data as { reason: string; seasonEndsAt: string | null }).reason, 'season_ended');
      assert.equal((noSeason.data as { seasonEndsAt: string | null }).seasonEndsAt, null);
      assert.equal((await loadItems(pool, other)).advisor_order, 1, '无活跃赛季被拒不消耗');
    } finally {
      await pool.query(`UPDATE seasons SET status = 'active', end_at = $2 WHERE id = $1`, [season.id, origEndAt]);
    }
  });

  test('已过期后再用：额外条数从 1 重新起算，到期对齐本赛季结束时间', async () => {
    const id = await newAccount();
    await give(id, 1);
    const season = await getCurrentSeason(pool);
    assert.ok(season);
    await pool.query(`UPDATE accounts SET agent_slot_until = now() - interval '1 day', agent_slot_count = 5 WHERE id = $1`, [id]);
    assert.equal(await extraAgentConnSlots(pool, id), 0, '过期后没有额外名额');
    const res = await use(id);
    assert.equal(res.ok, true);
    const d = res.data as { extended: boolean; agentSlotCount: number; agentSlotUntil: string };
    assert.equal(d.extended, false);
    assert.equal(d.agentSlotCount, 1);
    assert.equal(new Date(d.agentSlotUntil).getTime(), season.endAt.getTime());
  });

  test('存量未到期且早于赛季末的账号再用一张：条数 +1 且到期对齐本赛季结束时间', async () => {
    const id = await newAccount();
    await give(id, 1);
    const season = await getCurrentSeason(pool);
    assert.ok(season);
    await pool.query(`UPDATE accounts SET agent_slot_until = now() + interval '2 days', agent_slot_count = 2 WHERE id = $1`, [id]);
    const res = await use(id);
    assert.equal(res.ok, true);
    const d = res.data as { extended: boolean; agentSlotCount: number; agentSlotUntil: string };
    assert.equal(d.extended, true);
    assert.equal(d.agentSlotCount, 3);
    assert.equal(new Date(d.agentSlotUntil).getTime(), season.endAt.getTime());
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

  test('换季重置清空已生效幕僚令，背包未用的元宝幕僚令保留、礼金幕僚令清空', async () => {
    const id = await newAccount();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await grantItem(client, id, 'advisor_order', 2, 'test-free');
      await grantPaidItem(client, id, 'advisor_order', 3, 'test-paid');
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    assert.equal((await use(id)).ok, true);
    assert.equal((await loadAgentSlot(pool, id)).count, 1);
    // 模拟存量账号旧到期时间晚于本赛季末，换季仍必须清空
    await pool.query(`UPDATE accounts SET agent_slot_until = now() + interval '40 days', agent_slot_count = 5 WHERE id = $1`, [id]);

    await pool.query(`UPDATE seasons SET end_at = now() - interval '1 minute' WHERE status = 'active'`);
    const outcome = await runSeasonReset(pool);
    assert.equal(outcome.status, 'reset');

    const row = (await pool.query(`SELECT agent_slot_count, agent_slot_until FROM accounts WHERE id = $1`, [id])).rows[0];
    assert.equal(row.agent_slot_count, 0, '换季清空已生效幕僚令条数');
    assert.equal(row.agent_slot_until, null, '换季清空已生效幕僚令到期时间');
    assert.equal(await extraAgentConnSlots(pool, id), 0);
    assert.equal(await agentConnLimitFor(pool, id), DEFAULT_AGENT_CONN_MAX);
    // 背包中：使用 1 张先扣免费的 2 -> 1，元宝 3 保留；换季后免费作废，只剩 3
    assert.equal((await loadItems(pool, id)).advisor_order, 3);
    assert.equal((await loadPaidCounts(pool, id)).advisor_order, 3);
  });
});
