// 通商令（AISLG-349，v168）：纯规则、无 DB Mock 闭环（使用成功 / 生效中拒用不扣 / 无赛季拒用不扣 / 数量不足 / 推送）
// 以及真实 PostgreSQL 集成用例（需 TEST_DATABASE_URL：优先扣免费、GET_MARKET 额度与挂单上限生效、换季清空 trade_permit_until 保留元宝购买未用道具）。

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { ensureWorld } from '../common/src/world-db';
import { seedArenaNpcs } from '../common/src/arena-db';
import { isTradePermitActive, itemDef, tradePermitNext } from '../common/src/items';
import { grantItem, grantPaidItem, loadItems, loadPaidCounts } from '../common/src/items-db';
import {
  TRADE_PERMIT_DAILY_BONUS,
  TRADE_PERMIT_ORDER_BONUS,
  marketDailyLimit,
  marketMaxOpenOrders,
} from '../common/src/market';
import { loadMarketLimits } from '../common/src/market-db';
import { getCurrentSeason } from '../common/src/season-db';
import { loadTradePermitUntil } from '../common/src/trade-permit-db';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { setTimeScaleCache } from '../common/src/time-scale';
import { insertAccountWithCity } from '../api/src/auth';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { runSeasonReset } from '../worker/src/season-reset';
import { createTempDatabase, type TempDatabase } from './season-test-db';

test('通商令配置与纯规则：150/150/99、本赛季有效不可叠加、上限加成正确', () => {
  const def = itemDef('trade_permit');
  assert.ok(def);
  assert.deepEqual([def.name, def.nameEn, def.shopPrice, def.ingotPrice, def.stackMax], ['通商令', 'Trade Permit', 150, 150, 99]);
  assert.equal(def.desc.includes('本赛季有效'), true);
  assert.equal(def.desc.includes('不可叠加'), true);
  assert.equal(def.desc.includes('新赛季清空'), true);
  assert.equal(def.descEn.includes('current season only'), true);
  assert.equal(def.descEn.includes('non-stackable'), true);

  const now = new Date('2026-12-25T00:00:00.000Z');
  const futureSeason = new Date('2027-01-20T00:00:00.000Z');
  const past = new Date('2026-12-24T00:00:00.000Z');

  assert.equal(isTradePermitActive(null, now), false);
  assert.equal(isTradePermitActive(past, now), false);
  assert.equal(isTradePermitActive(now, now), false);
  assert.equal(isTradePermitActive(futureSeason, now), true);

  assert.deepEqual(tradePermitNext(null, now, futureSeason), { ok: true, until: futureSeason });
  assert.deepEqual(tradePermitNext(past, now, futureSeason), { ok: true, until: futureSeason });
  assert.deepEqual(tradePermitNext(futureSeason, now, futureSeason), { ok: false, reason: 'already_active' });
  assert.deepEqual(tradePermitNext(null, now, null), { ok: false, reason: 'season_ended' });
  assert.deepEqual(tradePermitNext(null, now, now), { ok: false, reason: 'season_ended' });
  assert.deepEqual(tradePermitNext(null, now, past), { ok: false, reason: 'season_ended' });

  setTimeScaleCache(1);
  assert.equal(marketDailyLimit(5, false), 15_000);
  assert.equal(marketDailyLimit(5, true), 15_000 + TRADE_PERMIT_DAILY_BONUS);
  assert.equal(marketMaxOpenOrders(false), 5);
  assert.equal(marketMaxOpenOrders(true), 5 + TRADE_PERMIT_ORDER_BONUS);
  setTimeScaleCache(10);
  assert.equal(marketDailyLimit(5, true), 150_000 + TRADE_PERMIT_DAILY_BONUS * 10);
  setTimeScaleCache(1);
});

function makeMockHarness(init?: {
  count?: number;
  paidCount?: number;
  permitUntil?: Date | null;
  seasonEndAt?: Date | null;
  seasonStatus?: 'active' | 'ended';
}) {
  const now = new Date('2026-12-25T00:00:00.000Z');
  const state = {
    count: init?.count ?? 2,
    paidCount: init?.paidCount ?? 1,
    permitUntil: init?.permitUntil ?? null,
    seasonEndAt: init?.seasonEndAt === undefined ? new Date('2027-01-20T00:00:00.000Z') : init.seasonEndAt,
    seasonStatus: init?.seasonStatus ?? 'active',
    now,
  };
  let txSnapshot: { count: number; paidCount: number; permitUntil: Date | null } | null = null;
  const sentA: ResponseFrame[] = [];
  const sentB: ResponseFrame[] = [];
  const socketA = { readyState: 1, OPEN: 1, send: (raw: string) => sentA.push(JSON.parse(raw)), close: () => undefined } as never;
  const socketB = { readyState: 1, OPEN: 1, send: (raw: string) => sentB.push(JSON.parse(raw)), close: () => undefined } as never;
  const registry = new ConnectionRegistry();
  const connA: ConnInfo = {
    socket: socketA,
    ip: null,
    host: null,
    accountId: '11111111-1111-4111-8111-111111111111',
    username: null,
    role: 'player',
    sessionId: null,
    connectedAt: new Date(),
  };
  const connB: ConnInfo = {
    socket: socketB,
    ip: null,
    host: null,
    accountId: '11111111-1111-4111-8111-111111111111',
    username: null,
    role: 'agent',
    sessionId: null,
    connectedAt: new Date(),
  };
  registry.add(connA);
  registry.add(connB);
  registry.bind(connA, connA.accountId as string);
  registry.bind(connB, connB.accountId as string);

  const query = async (text: string, params?: unknown[]) => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN') {
      txSnapshot = { count: state.count, paidCount: state.paidCount, permitUntil: state.permitUntil };
      return { rowCount: 0, rows: [] };
    }
    if (sql === 'COMMIT') {
      txSnapshot = null;
      return { rowCount: 0, rows: [] };
    }
    if (sql === 'ROLLBACK') {
      if (txSnapshot) {
        state.count = txSnapshot.count;
        state.paidCount = txSnapshot.paidCount;
        state.permitUntil = txSnapshot.permitUntil;
        txSnapshot = null;
      }
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('UPDATE user_items SET count = count - $3')) {
      const n = Number(params?.[2] ?? 1);
      if (state.count < n) {
        return { rowCount: 0, rows: [] };
      }
      const free = state.count - state.paidCount;
      const paidUsed = Math.max(0, n - free);
      state.count -= n;
      state.paidCount -= paidUsed;
      return { rowCount: 1, rows: [{ count: state.count, paid_count: state.paidCount }] };
    }
    if (sql.includes('INSERT INTO events')) {
      return {
        rowCount: 1,
        rows: [{
          id: 1,
          account_id: connA.accountId,
          city_id: null,
          type: params?.[2] ?? 'item_used',
          initiator: null,
          detail: {},
          created_at: state.now,
        }],
      };
    }
    if (sql.includes('SELECT count FROM user_items')) {
      return { rowCount: 1, rows: [{ count: state.count }] };
    }
    if (sql.includes('SELECT trade_permit_until, now() AS now FROM accounts')) {
      return { rowCount: 1, rows: [{ trade_permit_until: state.permitUntil, now: state.now }] };
    }
    if (sql.includes('SELECT trade_permit_until FROM accounts WHERE id = $1 AND trade_permit_until > now()')) {
      const active = state.permitUntil && state.permitUntil.getTime() > state.now.getTime();
      return active ? { rowCount: 1, rows: [{ trade_permit_until: state.permitUntil }] } : { rowCount: 0, rows: [] };
    }
    if (sql.includes('UPDATE accounts SET trade_permit_until = $2')) {
      state.permitUntil = params?.[1] as Date;
      return { rowCount: 1, rows: [] };
    }
    if (sql.includes('FROM seasons WHERE status =')) {
      if (!state.seasonEndAt || state.seasonStatus !== 'active') {
        return { rowCount: 0, rows: [] };
      }
      return {
        rowCount: 1,
        rows: [{
          id: 1,
          name: 'S1',
          status: 'active',
          start_at: new Date('2026-12-20T00:00:00.000Z'),
          end_at: state.seasonEndAt,
          seed: 1,
          time_scale: 1,
          ended_at: null,
        }],
      };
    }
    if (sql.includes('SELECT item_id, count FROM user_items')) {
      return { rowCount: 1, rows: [{ item_id: 'trade_permit', count: state.count }] };
    }
    if (sql.includes('SELECT item_id, paid_count FROM user_items')) {
      return { rowCount: 1, rows: [{ item_id: 'trade_permit', paid_count: state.paidCount }] };
    }
    if (sql.includes('SELECT gift FROM accounts')) {
      return { rowCount: 1, rows: [{ gift: 300 }] };
    }
    if (sql.includes('SELECT ingot FROM accounts')) {
      return { rowCount: 1, rows: [{ ingot: 500 }] };
    }
    return { rowCount: 0, rows: [] };
  };

  const pool = {
    query,
    connect: async () => ({ query, release: () => undefined }),
  } as unknown as HandlerContext['pool'];
  const ctx: HandlerContext = { pool, registry, passwordDisabledHosts: new Set() };

  const usePermit = async () => {
    sentA.length = 0;
    sentB.length = 0;
    await handleMessage(ctx, connA, JSON.stringify({ op: Op.USE_ITEM, seq: 1, data: { itemId: 'trade_permit' } }));
    return { res: sentA[0], pushes: sentB };
  };
  return { state, usePermit };
}

test('USE_ITEM(trade_permit) Mock 闭环：成功推送、生效中拒用不扣、无活跃赛季拒用不扣、库存不足拒用', async () => {
  // 成功使用（优先扣免费，paidCount 保持 1，推送带 tradePermitUntil）
  {
    const endAt = new Date('2027-01-20T00:00:00.000Z');
    const h = makeMockHarness({ count: 2, paidCount: 1, seasonEndAt: endAt });
    const { res, pushes } = await h.usePermit();
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, {
      itemId: 'trade_permit',
      count: 1,
      paidCount: 1,
      tradePermitUntil: endAt.toISOString(),
    });
    const push = pushes.find((f) => f.op === Op.PUSH_ACCOUNT_STATE) as unknown as { data: { reason: string; tradePermitUntil: string } };
    assert.ok(push);
    assert.equal(push.data.reason, 'items_changed');
    assert.equal(push.data.tradePermitUntil, endAt.toISOString());
  }
  // 生效中重复使用 → TRADE_PERMIT_ACTIVE，且回滚不扣道具
  {
    const endAt = new Date('2027-01-20T00:00:00.000Z');
    const h = makeMockHarness({ count: 2, paidCount: 1, permitUntil: endAt, seasonEndAt: endAt });
    const { res, pushes } = await h.usePermit();
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'TRADE_PERMIT_ACTIVE');
    assert.equal(h.state.count, 2);
    assert.equal(h.state.paidCount, 1);
    assert.equal(pushes.length, 0);
  }
  // 无活跃赛季 → TRADE_PERMIT_NO_SEASON，不扣道具
  {
    const h = makeMockHarness({ count: 1, paidCount: 0, seasonEndAt: null });
    const { res } = await h.usePermit();
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'TRADE_PERMIT_NO_SEASON');
    assert.equal(h.state.count, 1);
  }
  // 赛季已结束 → TRADE_PERMIT_NO_SEASON，不扣道具
  {
    const h = makeMockHarness({ count: 1, paidCount: 0, seasonEndAt: new Date('2026-12-24T00:00:00.000Z') });
    const { res } = await h.usePermit();
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'TRADE_PERMIT_NO_SEASON');
    assert.equal(h.state.count, 1);
  }
  // 数量不足 → INSUFFICIENT_ITEM
  {
    const h = makeMockHarness({ count: 0, paidCount: 0 });
    const { res } = await h.usePermit();
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'INSUFFICIENT_ITEM');
  }
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('通商令 DB 集成（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;

  before(async () => {
    db = await createTempDatabase(dbUrl as string, 'trade-permit');
    pool = new pg.Pool({ connectionString: db.url, max: 6 });
    await ensureSchema(pool);
    await ensureWorld(pool);
    await seedArenaNpcs(pool);
    setTimeScaleCache(1);
  });

  after(async () => {
    await pool.end();
    await db.drop();
    setTimeScaleCache(1);
  });

  async function newAccount(name: string): Promise<{ accountId: string; cityId: string }> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const created = await insertAccountWithCity(client, { username: name, passwordHash: 'x', signupIp: null });
      await grantItem(client, created.id, 'trade_permit', 1, 'test');
      await grantPaidItem(client, created.id, 'trade_permit', 1, 'test');
      const cityRes = await client.query(`SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1`, [created.id]);
      await client.query('COMMIT');
      return { accountId: created.id, cityId: cityRes.rows[0].id as string };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async function sendOp(accountId: string, op: number, data?: Record<string, unknown>): Promise<ResponseFrame> {
    const sent: ResponseFrame[] = [];
    const socket = { readyState: 1, OPEN: 1, send: (raw: string) => sent.push(JSON.parse(raw)), close: () => undefined } as never;
    const registry = new ConnectionRegistry();
    const conn: ConnInfo = {
      socket,
      ip: null,
      host: null,
      accountId,
      username: null,
      role: 'player',
      sessionId: null,
      connectedAt: new Date(),
    };
    registry.add(conn);
    registry.bind(conn, accountId);
    const ctx: HandlerContext = { pool, registry, passwordDisabledHosts: new Set() };
    await handleMessage(ctx, conn, JSON.stringify({ op, seq: 1, data }));
    const frame = sent.find((f) => f.op === op);
    assert.ok(frame);
    return frame;
  }

  test('使用、重复使用被拒、GET_MARKET 额度/挂单上限、换季重置清空但保留元宝未用道具', async () => {
    const { accountId, cityId } = await newAccount(`tp-${Date.now()}`);
    await pool.query(
      `INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', 6)
       ON CONFLICT (city_id, kind) DO UPDATE SET level = 6`,
      [cityId],
    );

    // 生效前 GET_MARKET
    const beforeLimits = await loadMarketLimits(pool, accountId);
    assert.equal(beforeLimits.tradePermitUntil, null);
    assert.equal(beforeLimits.dailyLimit, 18_000);
    assert.equal(beforeLimits.maxOpenOrders, 5);

    // 首次使用成功：优先扣礼金购买，paidCount 保持 1
    const season = await getCurrentSeason(pool);
    assert.ok(season);
    const use1 = await sendOp(accountId, Op.USE_ITEM, { itemId: 'trade_permit' });
    assert.equal(use1.ok, true);
    assert.equal(use1.data?.count, 1);
    assert.equal(use1.data?.paidCount, 1);
    assert.equal(new Date(String(use1.data?.tradePermitUntil)).getTime(), season.endAt.getTime());

    // 生效中重复使用：被拒且不扣道具
    const use2 = await sendOp(accountId, Op.USE_ITEM, { itemId: 'trade_permit' });
    assert.equal(use2.ok, false);
    assert.equal(use2.error?.code, 'TRADE_PERMIT_ACTIVE');
    assert.equal((await loadItems(pool, accountId)).trade_permit, 1);
    assert.equal((await loadPaidCounts(pool, accountId)).trade_permit, 1);

    // GET_MARKET / GET_ITEMS / GET_STATE 均同步下发 tradePermitUntil 且上限生效
    const afterMarket = await sendOp(accountId, Op.GET_MARKET, {});
    assert.equal(afterMarket.ok, true);
    const afterLimits = (afterMarket.data as { limits: { dailyLimit: number; dailyRemaining: number; maxOpenOrders: number; tradePermitUntil: string | null } }).limits;
    assert.equal(afterLimits.dailyLimit, 18_000 + TRADE_PERMIT_DAILY_BONUS);
    assert.equal(afterLimits.dailyRemaining, 18_000 + TRADE_PERMIT_DAILY_BONUS);
    assert.equal(afterLimits.maxOpenOrders, 10);
    assert.equal(afterLimits.tradePermitUntil, season.endAt.toISOString());

    const getItems = await sendOp(accountId, Op.GET_ITEMS, {});
    assert.equal(getItems.ok, true);
    assert.equal(getItems.data?.tradePermitUntil, season.endAt.toISOString());

    const getState = await sendOp(accountId, Op.GET_STATE, {});
    assert.equal(getState.ok, true);
    assert.equal(getState.data?.tradePermitUntil, season.endAt.toISOString());

    // 换季重置：trade_permit_until 清空为 NULL，背包元宝购买的 1 张保留
    await pool.query(`UPDATE seasons SET end_at = now() - interval '1 minute' WHERE status = 'active'`);
    const outcome = await runSeasonReset(pool);
    assert.equal(outcome.status, 'reset');
    assert.equal(await loadTradePermitUntil(pool, accountId), null);
    assert.equal((await loadItems(pool, accountId)).trade_permit, 1);
    assert.equal((await loadPaidCounts(pool, accountId)).trade_permit, 1);
  });
});
