// 能工巧匠令（AISLG-363，v170）测试：
// 纯规则（价格 / 类型 / 30 分钟扣减与顺延 / 每日额度视图）、购买礼金与元宝、每日任务免费领取与周期去重、
// 目标校验（主城 / 分城、新建与低等级官府可用；城墙、排队、已完成 / 已取消 / 已到期拒绝且不扣）、
// 50→20 分钟与连升 10+40→完成+20 分钟顺延、不传给其它建筑、立即完成后的产量 / 等级 / 队列更新、
// 与取消及自然完工的并发不重复、混合来源优先扣免费、换季保留元宝购买、10 张每日上限跨目标并发不超限及次日恢复。
// 需要真实 PostgreSQL：设置 TEST_DATABASE_URL（临时集群，测试新建独立临时库），否则跳过 DB 部分。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { ensureWorld } from '../common/src/world-db';
import { seedArenaNpcs } from '../common/src/arena-db';
import { itemDef } from '../common/src/items';
import { grantItem, grantPaidItem, loadItems, loadPaidCounts } from '../common/src/items-db';
import { loadGift } from '../common/src/gift-db';
import { grantIngot, loadIngot } from '../common/src/ingot-db';
import { loadArtisanOrderDaily } from '../common/src/artisan-order-db';
import {
  ARTISAN_ORDER_DAILY_LIMIT,
  ARTISAN_ORDER_REDUCE_MS,
  artisanOrderDailyView,
  isArtisanOrderKind,
  planArtisanAcceleration,
} from '../common/src/artisan-order';
import { upgradeSeconds } from '../common/src/rules';
import { claimDaily, DAILY_TASKS, loadQuestState, QuestError } from '../common/src/quest';
import { enterCurrentSeason } from '../common/src/season-db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { insertAccountWithCity } from '../api/src/auth';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { handleCancelBuild } from '../api/src/handlers-city';
import { processDueBuilds } from '../worker/src/queue-tick';
import { runSeasonReset } from '../worker/src/season-reset';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const RES_KEYS = ['gold', 'wood', 'food', 'stone', 'iron'] as const;

test('能工巧匠令纯规则：10 礼金 / 10 元宝 / 堆叠 99、可用类型、30 分钟扣减与顺延、每日 10 张', () => {
  const def = itemDef('artisan_order');
  assert.ok(def);
  assert.deepEqual([def.name, def.nameEn, def.shopPrice, def.ingotPrice, def.stackMax], ['能工巧匠令', 'Artisan Order', 10, 10, 99]);
  assert.equal(def.desc.includes('30 分钟'), true);
  assert.equal(def.descEn.includes('30 minutes'), true);
  assert.equal(ARTISAN_ORDER_DAILY_LIMIT, 10);
  assert.equal(ARTISAN_ORDER_REDUCE_MS, 30 * 60_000);
  for (const kind of ['farm', 'lumber_mill', 'quarry', 'iron_mine', 'government']) {
    assert.equal(isArtisanOrderKind(kind), true, kind);
  }
  for (const kind of ['wall', 'barracks', 'house', 'academy', 'tavern']) {
    assert.equal(isArtisanOrderKind(kind), false, kind);
  }
  const fifty = planArtisanAcceleration(50 * 60_000);
  assert.deepEqual([fifty.remainingAfterMs, fifty.completes, fifty.spilloverMs], [20 * 60_000, false, 0]);
  const ten = planArtisanAcceleration(10 * 60_000);
  assert.deepEqual([ten.remainingAfterMs, ten.completes, ten.spilloverMs], [0, true, 20 * 60_000]);
  const view = artisanOrderDailyView(3, new Date('2026-12-27T00:00:00Z'));
  assert.deepEqual([view.used, view.limit, view.remaining], [3, 10, 7]);
  assert.ok(Number.isFinite(Date.parse(view.resetAt)));
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('能工巧匠令 DB 集成（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;
  const tag = `artisan-${Date.now()}`;
  let seq = 0;

  async function newAccount(name: string): Promise<{ accountId: string; cityId: string }> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const created = await insertAccountWithCity(client, { username: `${tag}-${name}`, passwordHash: 'x', signupIp: null });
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

  async function newBranchCity(accountId: string, name: string): Promise<string> {
    seq += 1;
    const res = await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron, x, y)
       VALUES ($1, $2, 2000, 2000, 2000, 2000, 2000, $3, $4) RETURNING id`,
      [accountId, name, 500 + seq, 500 + seq],
    );
    return res.rows[0].id as string;
  }

  async function inTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async function give(accountId: string, n: number): Promise<void> {
    await inTx((client) => grantItem(client, accountId, 'artisan_order', n, 'test'));
  }

  async function insertBuild(
    accountId: string,
    cityId: string,
    kind: string,
    status: string,
    level: number,
    toLevel: number | null,
    dueSecs: number | null,
  ): Promise<string> {
    const res = await pool.query(
      `INSERT INTO builds (account_id, city_id, kind, status, level, to_level, initiator, cost, started_at, due_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'player', '{}'::jsonb, now() - interval '1 minute',
               CASE WHEN $7::int IS NULL THEN NULL ELSE now() + ($7::int || ' seconds')::interval END)
       RETURNING id`,
      [accountId, cityId, kind, status, level, toLevel, dueSecs],
    );
    return res.rows[0].id as string;
  }

  async function buildRow(buildId: string): Promise<{ status: string; level: number; due_at: Date | null; completed_at: Date | null }> {
    return (await pool.query(`SELECT status, level, due_at, completed_at FROM builds WHERE id = $1`, [buildId])).rows[0];
  }

  async function useItem(accountId: string, data: Record<string, unknown>, role: 'player' | 'agent' = 'player'): Promise<ResponseFrame> {
    const sent: ResponseFrame[] = [];
    const socket = { readyState: 1, OPEN: 1, send: (raw: string) => sent.push(JSON.parse(raw)), close: () => undefined } as never;
    const registry = new ConnectionRegistry();
    const conn: ConnInfo = {
      socket, ip: null, host: null, accountId, username: null, role, sessionId: null, connectedAt: new Date(),
    };
    registry.add(conn);
    const ctx: HandlerContext = { pool, registry, passwordDisabledHosts: new Set() };
    await handleMessage(ctx, conn, JSON.stringify({ op: Op.USE_ITEM, seq: 1, data }));
    const frame = sent.find((f) => f.op === Op.USE_ITEM);
    assert.ok(frame, 'USE_ITEM 没有响应');
    return frame;
  }

  async function callAs(accountId: string, op: number, data?: Record<string, unknown>): Promise<ResponseFrame> {
    const sent: ResponseFrame[] = [];
    const socket = { readyState: 1, OPEN: 1, send: (raw: string) => sent.push(JSON.parse(raw)), close: () => undefined } as never;
    const registry = new ConnectionRegistry();
    const conn: ConnInfo = {
      socket, ip: null, host: null, accountId, username: null, role: 'player', sessionId: null, connectedAt: new Date(),
    };
    registry.add(conn);
    const ctx: HandlerContext = { pool, registry, passwordDisabledHosts: new Set() };
    await handleMessage(ctx, conn, JSON.stringify({ op, seq: 1, data }));
    const frame = sent.find((f) => f.op === op);
    assert.ok(frame, `op ${op} 没有响应`);
    return frame;
  }

  async function buy(accountId: string, data: Record<string, unknown>): Promise<ResponseFrame> {
    return callAs(accountId, Op.BUY_ITEM, data);
  }

  before(async () => {
    setTimeScaleCache(1);
    db = await createTempDatabase(dbUrl as string, 'artisan_order');
    pool = new pg.Pool({ connectionString: db.url, max: 16 });
    await ensureSchema(pool);
    await ensureWorld(pool);
    await seedArenaNpcs(pool);
  });

  after(async () => {
    setTimeScaleCache(1);
    await pool?.end();
    await db?.drop();
  });

  test('购买：礼金 / 元宝分别按 10 扣款、可一次买超过 10 张；余额不足或改价不误扣', async () => {
    const { accountId } = await newAccount('buy');
    const giftRes = await buy(accountId, { itemId: 'artisan_order', count: 11, expectedPrice: 10, currency: 'gift' });
    assert.equal(giftRes.ok, true, JSON.stringify(giftRes));
    assert.equal(giftRes.data?.bought, 11);
    assert.equal(giftRes.data?.count, 11);
    assert.equal(giftRes.data?.paidCount, 0);
    assert.equal(giftRes.data?.cost, 110);
    assert.equal(await loadGift(pool, accountId), 1000 - 110);

    await inTx((client) => grantIngot(client, accountId, 500, 'test'));
    const ingotRes = await buy(accountId, { itemId: 'artisan_order', count: 12, expectedPrice: 10, currency: 'ingot' });
    assert.equal(ingotRes.ok, true, JSON.stringify(ingotRes));
    assert.equal(ingotRes.data?.bought, 12);
    assert.equal(ingotRes.data?.count, 23);
    assert.equal(ingotRes.data?.paidCount, 12);
    assert.equal(ingotRes.data?.cost, 120);
    assert.equal(await loadIngot(pool, accountId), 380);

    // 改价（临时修改元宝单价）→ ITEM_PRICE_CHANGED，不扣元宝不加道具
    const def = itemDef('artisan_order');
    assert.ok(def);
    const oldIngot = def.ingotPrice;
    def.ingotPrice = 20;
    try {
      const changed = await buy(accountId, { itemId: 'artisan_order', count: 1, expectedPrice: 10, currency: 'ingot' });
      assert.equal(changed.error?.code, 'ITEM_PRICE_CHANGED');
      assert.equal(await loadIngot(pool, accountId), 380);
      assert.equal((await loadItems(pool, accountId)).artisan_order, 23);
    } finally {
      def.ingotPrice = oldIngot;
    }

    // 余额不足：礼金清空后买入被拒且道具不变
    const poor = await newAccount('poor');
    await pool.query(`UPDATE accounts SET gift = 5 WHERE id = $1`, [poor.accountId]);
    const short = await buy(poor.accountId, { itemId: 'artisan_order', count: 1, expectedPrice: 10, currency: 'gift' });
    assert.equal(short.error?.code, 'INSUFFICIENT_GIFT');
    assert.equal(await loadGift(pool, poor.accountId), 5);
    assert.equal((await loadItems(pool, poor.accountId)).artisan_order, 0);
  });

  test('GET_ITEMS / GET_STATE 下发 artisanOrderDaily 与目录条目；每日任务免费领 1 张且不可重复领取', async () => {
    const { accountId } = await newAccount('quest');
    const items = await callAs(accountId, Op.GET_ITEMS, {});
    assert.equal(items.ok, true);
    const data = items.data as { catalog: Array<{ id: string; shopPrice: number; ingotPrice: number }>; artisanOrderDaily: { used: number; limit: number; remaining: number } };
    assert.deepEqual(data.catalog.find((c) => c.id === 'artisan_order')?.shopPrice, 10);
    assert.deepEqual(data.catalog.find((c) => c.id === 'artisan_order')?.ingotPrice, 10);
    assert.equal(data.artisanOrderDaily.remaining, 10);
    const state = await callAs(accountId, Op.GET_STATE, undefined);
    assert.deepEqual((state.data as { artisanOrderDaily: unknown }).artisanOrderDaily, data.artisanOrderDaily);

    const login = DAILY_TASKS.find((t) => t.id === 'login');
    assert.deepEqual(login?.itemRewards, [{ itemId: 'artisan_order', count: 1 }]);
    const q0 = await loadQuestState(pool, accountId);
    assert.deepEqual(q0.daily.find((t) => t.id === 'login')?.itemRewards, [{ itemId: 'artisan_order', count: 1 }]);
    const claimed = await claimDaily(pool, accountId, 'login');
    assert.equal(claimed.grantedItems.length, 1);
    assert.equal(claimed.grantedItems[0].granted, 1);
    const bag = await loadItems(pool, accountId);
    assert.equal(bag.artisan_order, 1);
    assert.equal((await loadPaidCounts(pool, accountId)).artisan_order, 0, '任务奖励属于免费库存');
    await assert.rejects(claimDaily(pool, accountId, 'login'), (e: unknown) => e instanceof QuestError && e.message === 'ALREADY');

    // 周期可领：把今日领取记录改成昨天，模拟次日再次领取
    await pool.query(`UPDATE quest_claims SET day = day - 1 WHERE account_id = $1 AND quest_id = 'login'`, [accountId]);
    const nextDay = await claimDaily(pool, accountId, 'login');
    assert.equal(nextDay.grantedItems[0].granted, 1);
    assert.equal((await loadItems(pool, accountId)).artisan_order, 2);
  });

  test('目标校验：新建与低等级官府可用；城墙 / 仅排队 / 已完成 / 已取消 / 已到期拒绝且不扣次数与道具', async () => {
    const { accountId, cityId } = await newAccount('target');
    await give(accountId, 5);
    // 新建农田：可用
    const okBuild = await insertBuild(accountId, cityId, 'farm', 'building', 1, null, 3600);
    const ok = await useItem(accountId, { itemId: 'artisan_order', buildId: okBuild, cityId });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal((await loadItems(pool, accountId)).artisan_order, 4);
    assert.equal((await loadArtisanOrderDaily(pool, accountId)).used, 1);

    // 低等级官府（3→4）升级：可用
    await pool.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', 3)
                      ON CONFLICT (city_id, kind) DO UPDATE SET level = 3`, [cityId]);
    const govBuild = await insertBuild(accountId, cityId, 'government', 'building', 4, null, 1800);
    const gov = await useItem(accountId, { itemId: 'artisan_order', buildId: govBuild });
    assert.equal(gov.ok, true, JSON.stringify(gov));
    const govLevel = (await pool.query(`SELECT level FROM city_buildings WHERE city_id = $1 AND kind = 'government'`, [cityId])).rows[0].level;
    assert.equal(Number(govLevel), 4);
    assert.equal((await loadArtisanOrderDaily(pool, accountId)).used, 2);

    // 分城可用
    const branchId = await newBranchCity(accountId, '分城');
    const branchBuild = await insertBuild(accountId, branchId, 'lumber_mill', 'building', 1, null, 3600);
    const branch = await useItem(accountId, { itemId: 'artisan_order', buildId: branchBuild });
    assert.equal(branch.ok, true, JSON.stringify(branch));

    // 以下全部拒绝且不扣道具 / 不占次数 / 不改到期
    const beforeCount = (await loadItems(pool, accountId)).artisan_order;
    const beforeDaily = (await loadArtisanOrderDaily(pool, accountId)).used;
    const cases: Array<{ buildId: string; code: string }> = [];
    cases.push({ buildId: await insertBuild(accountId, cityId, 'wall', 'building', 1, null, 1800), code: 'ARTISAN_ORDER_TARGET_INVALID' });
    cases.push({ buildId: await insertBuild(accountId, cityId, 'quarry', 'queued', 1, null, null), code: 'ARTISAN_ORDER_TARGET_NOT_ACTIVE' });
    cases.push({ buildId: await insertBuild(accountId, cityId, 'iron_mine', 'completed', 1, null, null), code: 'ARTISAN_ORDER_TARGET_NOT_ACTIVE' });
    cases.push({ buildId: await insertBuild(accountId, cityId, 'farm', 'cancelled', 1, null, null), code: 'ARTISAN_ORDER_TARGET_NOT_ACTIVE' });
    cases.push({ buildId: await insertBuild(accountId, cityId, 'farm', 'building', 1, null, -1), code: 'ARTISAN_ORDER_TARGET_NOT_ACTIVE' });
    for (const c of cases) {
      const r = await useItem(accountId, { itemId: 'artisan_order', buildId: c.buildId });
      assert.equal(r.ok, false, c.code);
      assert.equal(r.error?.code, c.code);
      assert.equal((await loadItems(pool, accountId)).artisan_order, beforeCount, '失败不扣道具');
      assert.equal((await loadArtisanOrderDaily(pool, accountId)).used, beforeDaily, '失败不占次数');
    }
    // 不属于本账号 / cityId 不匹配
    const other = await newAccount('other');
    const alienBuild = await insertBuild(other.accountId, other.cityId, 'farm', 'building', 1, null, 1800);
    assert.equal((await useItem(accountId, { itemId: 'artisan_order', buildId: alienBuild })).error?.code, 'ARTISAN_ORDER_TARGET_INVALID');
    assert.equal((await useItem(accountId, { itemId: 'artisan_order', buildId: branchBuild, cityId })).error?.code, 'ARTISAN_ORDER_TARGET_INVALID');
  });

  test('剩余 50 分钟 → 20 分钟；连续升级当前 10 分钟 / 下一级 40 分钟 → 当前完成、下一级剩余 20 分钟', async () => {
    const { accountId, cityId } = await newAccount('time');
    await give(accountId, 4);
    // 1) 50 → 20 分钟
    const farm = await insertBuild(accountId, cityId, 'farm', 'building', 1, null, 50 * 60);
    const r1 = await useItem(accountId, { itemId: 'artisan_order', buildId: farm });
    assert.equal(r1.ok, true, JSON.stringify(r1));
    const data1 = r1.data as { build: { dueAt: string; status: string }; completedLevels: number[]; artisanOrderDaily: { used: number; remaining: number } };
    assert.equal(data1.build.status, 'building');
    assert.deepEqual(data1.completedLevels, []);
    const remain1 = Date.parse(data1.build.dueAt) - Date.now();
    assert.ok(Math.abs(remain1 - 20 * 60_000) < 5000, `应剩 20 分钟，实际 ${remain1}ms`);
    assert.equal(data1.artisanOrderDaily.used, 1);
    assert.equal(data1.artisanOrderDaily.remaining, 9);

    // 2) 连升：当前级 10 分钟、下一级 40 分钟（BUILD_SECONDS=480s → upgradeSeconds(5)=40min）
    const saved = process.env.BUILD_SECONDS;
    process.env.BUILD_SECONDS = '480';
    try {
      const chainCity = await newBranchCity(accountId, '连升城');
      await pool.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'farm', 4)`, [chainCity]);
      assert.equal(upgradeSeconds(5), 2400, '下一级 40 分钟');
      const chain = await insertBuild(accountId, chainCity, 'farm', 'building', 5, 6, 10 * 60);
      const r2 = await useItem(accountId, { itemId: 'artisan_order', buildId: chain });
      assert.equal(r2.ok, true, JSON.stringify(r2));
      const data2 = r2.data as { build: { status: string; level: number; toLevel: number; dueAt: string }; completedLevels: number[] };
      assert.deepEqual(data2.completedLevels, [5]);
      assert.equal(data2.build.status, 'building');
      assert.equal(data2.build.level, 6);
      assert.equal(data2.build.toLevel, 6);
      const remain2 = Date.parse(data2.build.dueAt) - Date.now();
      assert.ok(Math.abs(remain2 - 20 * 60_000) < 5000, `下一级应剩 20 分钟，实际 ${remain2}ms`);
      const lv = (await pool.query(`SELECT level FROM city_buildings WHERE city_id = $1 AND kind = 'farm'`, [chainCity])).rows[0].level;
      assert.equal(Number(lv), 5, '当前级已完成写入 5 级');
    } finally {
      if (saved === undefined) delete process.env.BUILD_SECONDS;
      else process.env.BUILD_SECONDS = saved;
    }
  });

  test('立即完成：建筑等级 / 事件 / 产量立即更新，排队下一条按正常时长激活（剩余不传给其它建筑）', async () => {
    const { accountId, cityId } = await newAccount('complete');
    await give(accountId, 2);
    const beforeRes = (await pool.query(`SELECT gold, wood, food, stone, iron FROM cities WHERE id = $1`, [cityId])).rows[0];
    const farm = await insertBuild(accountId, cityId, 'farm', 'building', 1, null, 10 * 60);
    const next = await insertBuild(accountId, cityId, 'lumber_mill', 'queued', 1, null, null);
    const r = await useItem(accountId, { itemId: 'artisan_order', buildId: farm });
    assert.equal(r.ok, true, JSON.stringify(r));
    const data = r.data as { build: { status: string; completedAt: string }; completedLevels: number[]; activatedBuilds: Array<{ id: string; dueAt: string; status: string }> };
    assert.equal(data.build.status, 'completed');
    assert.deepEqual(data.completedLevels, [1]);
    assert.ok(data.build.completedAt);
    assert.equal(data.activatedBuilds.length, 1);
    assert.equal(data.activatedBuilds[0].id, next);
    assert.equal(data.activatedBuilds[0].status, 'building');
    const nextRemain = Date.parse(data.activatedBuilds[0].dueAt) - Date.now();
    // 正常新建时长 = 60 秒（timeScale=1），不应被剩余 20 分钟顺延掉
    assert.ok(nextRemain > 40_000 && nextRemain <= 62_000, `排队的下一条按正常时长激活，实际 ${nextRemain}ms`);
    const farmLevel = (await pool.query(`SELECT level FROM city_buildings WHERE city_id = $1 AND kind = 'farm'`, [cityId])).rows[0].level;
    assert.equal(Number(farmLevel), 1);
    const afterRes = (await pool.query(`SELECT gold, wood, food, stone, iron FROM cities WHERE id = $1`, [cityId])).rows[0];
    // 完成前按旧速率（无农田）结算产量；农田效果立即生效（下一步查询按新速率），不比较具体值只确认没有负增长
    for (const key of RES_KEYS) assert.ok(Number(afterRes[key]) >= Number(beforeRes[key]), key);
    const events = await pool.query(`SELECT type, detail FROM events WHERE account_id = $1 AND type IN ('build_completed','build_started') ORDER BY id`, [accountId]);
    assert.deepEqual(events.rows.map((row) => row.type), ['build_completed', 'build_started']);
    const cityState = await callAs(accountId, Op.GET_STATE, { cityId, cityOnly: true });
    const city = cityState.data?.city as { levels: { farm: number }; queue: Array<{ id: string }> };
    assert.equal(city.levels.farm, 1);
    assert.equal(city.queue.some((item) => item.id === farm), false);
    assert.equal(city.queue.some((item) => item.id === next), true);
  });

  test('并发上限：同账号并发使用 15 次只成功 10 次、不超限；第 11 张拒绝不扣；次日恢复', async () => {
    const { accountId, cityId } = await newAccount('limit');
    await give(accountId, 20);
    const builds: string[] = [];
    for (let i = 0; i < 15; i += 1) {
      const branch = await newBranchCity(accountId, `城${i}`);
      builds.push(await insertBuild(accountId, branch, 'farm', 'building', 1, null, 2 * 3600));
    }
    const results = await Promise.all(builds.map((buildId, idx) => useItem(accountId, { itemId: 'artisan_order', buildId }, idx === 0 ? 'agent' : 'player')));
    const ok = results.filter((r) => r.ok).length;
    assert.equal(ok, 10, '并发下最多成功 10 次');
    assert.equal(results.filter((r) => !r.ok && r.error?.code === 'ARTISAN_ORDER_DAILY_LIMIT').length, 5);
    const bag = await loadItems(pool, accountId);
    assert.equal(bag.artisan_order, 10, '失败的 5 次不扣道具');
    const daily = await loadArtisanOrderDaily(pool, accountId);
    assert.deepEqual([daily.used, daily.remaining], [10, 0]);

    // 第 11 张（仍有库存）被拒，不扣道具
    const extra = await insertBuild(accountId, cityId, 'farm', 'building', 1, null, 3600);
    const eleventh = await useItem(accountId, { itemId: 'artisan_order', buildId: extra });
    assert.equal(eleventh.error?.code, 'ARTISAN_ORDER_DAILY_LIMIT');
    assert.equal((await loadItems(pool, accountId)).artisan_order, 10);

    // 次日恢复：把当日额度行改成前一天，视图归零且可继续使用
    await pool.query(`UPDATE artisan_order_daily_uses SET day = day - 1 WHERE account_id = $1`, [accountId]);
    const refreshed = await loadArtisanOrderDaily(pool, accountId);
    assert.deepEqual([refreshed.used, refreshed.remaining], [0, 10]);
    const nextDay = await useItem(accountId, { itemId: 'artisan_order', buildId: extra });
    assert.equal(nextDay.ok, true, JSON.stringify(nextDay));
  });

  test('混合来源库存优先扣免费，任务奖励 / 礼金购买换季清除、元宝购买跨季保留', async () => {
    const { accountId, cityId } = await newAccount('season');
    await inTx(async (client) => {
      await grantItem(client, accountId, 'artisan_order', 2, 'daily_quest');
      await grantPaidItem(client, accountId, 'artisan_order', 3, 'buy');
    });
    assert.equal((await loadItems(pool, accountId)).artisan_order, 5);
    assert.equal((await loadPaidCounts(pool, accountId)).artisan_order, 3);
    // 用 2 次应只扣免费部分
    for (let i = 0; i < 2; i += 1) {
      const build = await insertBuild(accountId, cityId, 'farm', 'building', 1, null, 3600);
      assert.equal((await useItem(accountId, { itemId: 'artisan_order', buildId: build })).ok, true);
    }
    assert.equal((await loadItems(pool, accountId)).artisan_order, 3);
    assert.equal((await loadPaidCounts(pool, accountId)).artisan_order, 3, '免费部分先用完，元宝购买 3 张保留');
    // 再买 1 张礼金、1 张元宝，换季后只剩元宝购买 4 张
    await buy(accountId, { itemId: 'artisan_order', count: 1, expectedPrice: 10, currency: 'gift' });
    await inTx((client) => grantIngot(client, accountId, 100, 'test'));
    await buy(accountId, { itemId: 'artisan_order', count: 1, expectedPrice: 10, currency: 'ingot' });
    assert.equal((await loadItems(pool, accountId)).artisan_order, 5);
    assert.equal((await loadPaidCounts(pool, accountId)).artisan_order, 4);
    await pool.query(`UPDATE seasons SET end_at = now() - interval '1 minute' WHERE status = 'active'`);
    const outcome = await runSeasonReset(pool);
    assert.equal(outcome.status, 'reset');
    assert.equal((await loadItems(pool, accountId)).artisan_order, 4, '换季只保留元宝购买的 4 张');
    assert.equal((await loadPaidCounts(pool, accountId)).artisan_order, 4);
    const dailyRows = await pool.query(`SELECT count(*)::int AS n FROM artisan_order_daily_uses WHERE account_id = $1`, [accountId]);
    assert.equal(dailyRows.rows[0].n, 0, '换季清空每日额度');
    const joined = await enterCurrentSeason(pool, accountId);
    assert.equal(joined.joined, true);
  });

  test('与自然完工 / 取消并发：先完成或先取消后，另一方拒绝且不重复升级 / 不误扣道具', async () => {
    // 1) 自然完工先发生：Worker 完成后再用能工巧匠令 → 目标已完工拒绝、不扣
    const a = await newAccount('race-due');
    await give(a.accountId, 2);
    const dueBuild = await insertBuild(a.accountId, a.cityId, 'farm', 'building', 1, null, -1);
    await processDueBuilds(pool);
    const afterDue = await buildRow(dueBuild);
    assert.equal(afterDue.status, 'completed');
    const late = await useItem(a.accountId, { itemId: 'artisan_order', buildId: dueBuild });
    assert.equal(late.error?.code, 'ARTISAN_ORDER_TARGET_NOT_ACTIVE');
    assert.equal((await loadItems(pool, a.accountId)).artisan_order, 2);
    const completedEvents = await pool.query(`SELECT count(*)::int AS n FROM events WHERE account_id = $1 AND type = 'build_completed'`, [a.accountId]);
    assert.equal(completedEvents.rows[0].n, 1, '只完成一次');

    // 2) 取消先发生：取消后再用 → 拒绝不扣
    const b = await newAccount('race-cancel');
    await give(b.accountId, 2);
    await pool.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'lumber_mill', 1)`, [b.cityId]);
    const cancelBuild = await insertBuild(b.accountId, b.cityId, 'lumber_mill', 'building', 2, null, 1800);
    const sent: ResponseFrame[] = [];
    const registry = new ConnectionRegistry();
    const socket = { readyState: 1, OPEN: 1, send: (raw: string) => sent.push(JSON.parse(raw)), close: () => undefined } as never;
    const conn: ConnInfo = { socket, ip: null, host: null, accountId: b.accountId, username: null, role: 'player', sessionId: null, connectedAt: new Date() };
    const ctx = { pool, registry, passwordDisabledHosts: new Set() } as HandlerContext;
    await handleCancelBuild(ctx, conn, Op.CANCEL_BUILD, 1, cancelBuild);
    const cancelled = await useItem(b.accountId, { itemId: 'artisan_order', buildId: cancelBuild });
    assert.equal(cancelled.error?.code, 'ARTISAN_ORDER_TARGET_NOT_ACTIVE');
    assert.equal((await loadItems(pool, b.accountId)).artisan_order, 2);

    // 3) 加速与取消并发：只有一方生效（加速完成则取消被拒；取消先行则加速被拒且不扣道具），不会重复升级 / 返还
    for (let i = 0; i < 4; i += 1) {
      const c = await newAccount(`race-cancel-${i}`);
      await give(c.accountId, 2);
      const finish = await insertBuild(c.accountId, c.cityId, 'farm', 'building', 1, null, 600);
      const sentC: ResponseFrame[] = [];
      const connC: ConnInfo = {
        socket: { readyState: 1, OPEN: 1, send: (raw: string) => sentC.push(JSON.parse(raw)), close: () => undefined } as never,
        ip: null, host: null, accountId: c.accountId, username: null, role: 'player', sessionId: null, connectedAt: new Date(),
      };
      const [, useFrame] = await Promise.all([
        handleCancelBuild(ctx, connC, Op.CANCEL_BUILD, 2, finish),
        useItem(c.accountId, { itemId: 'artisan_order', buildId: finish }),
      ]);
      const cancelFailed = sentC.find((f) => f.op === Op.CANCEL_BUILD)?.error?.code === 'BUILD_NOT_CANCELLABLE';
      assert.equal(useFrame.ok, cancelFailed, '加速成功与取消成功互斥');
      assert.equal((await loadItems(pool, c.accountId)).artisan_order, useFrame.ok ? 1 : 2, '仅成功加速才扣道具');
      const lv = (await pool.query(`SELECT level FROM city_buildings WHERE city_id = $1 AND kind = 'farm'`, [c.cityId])).rows[0]?.level;
      assert.equal(Number(lv ?? 0), useFrame.ok ? 1 : 0, '建筑等级最多升一次');
      const ev = await pool.query(`SELECT count(*)::int AS n FROM events WHERE account_id = $1 AND type = 'build_completed'`, [c.accountId]);
      assert.equal(ev.rows[0].n, useFrame.ok ? 1 : 0, '完成事件不重复');
    }
  });
});
