// 丰收令（AISLG-364，v171）数据库全链路测试：购买 / 使用 / 每日限额与并发 / 周任务 / 换季 / Worker / 易主。
// 需要 TEST_DATABASE_URL（临时集群，测试在其中新建独立库），否则跳过。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { ensureWorld } from '../common/src/world-db';
import { seedArenaNpcs } from '../common/src/arena-db';
import { consumeItem, grantItem, grantPaidItem, loadItems, loadPaidCounts } from '../common/src/items-db';
import {
  activeCityHarvestUntil,
  activeHarvestTileKeys,
  activeTileHarvestUntil,
  harvestGameDayRange,
  type HarvestEffectRow,
} from '../common/src/harvest-order';
import { setTimeScaleCache } from '../common/src/time-scale';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { insertAccountWithCity } from '../api/src/auth';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { loadHarvestOrderState } from '../common/src/harvest-order-db';
import { runSeasonReset } from '../worker/src/season-reset';
import { processDueHarvestOrders } from '../worker/src/harvest-tick';
import { enterCurrentSeason } from '../common/src/season-db';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;

describe('丰收令 DB 全链路（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;
  let seq = 0;
  const tag = `harvest-${Date.now()}`;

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

  async function newAccount(name: string): Promise<{ accountId: string; cityId: string }> {
    return inTx(async (client) => {
      const created = await insertAccountWithCity(client, { username: `${tag}-${name}-${(seq += 1)}`, passwordHash: 'x', signupIp: null });
      const cityRes = await client.query(`SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1`, [created.id]);
      return { accountId: created.id, cityId: cityRes.rows[0].id as string };
    });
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

  async function give(accountId: string, n: number, paid = false): Promise<number> {
    return inTx((client) =>
      paid
        ? grantPaidItem(client, accountId, 'harvest_order', n, 'test')
        : grantItem(client, accountId, 'harvest_order', n, 'test'),
    );
  }

  async function ownTile(cityId: string): Promise<{ x: number; y: number }> {
    return inTx(async (client) => {
      const res = await client.query(
        `SELECT x, y FROM world_tiles WHERE kind = 'wilderness' AND owner_city_id IS NULL LIMIT 1`,
      );
      const tile = res.rows[0] as { x: number; y: number };
      await client.query(`UPDATE world_tiles SET owner_city_id = $1 WHERE x = $2 AND y = $3`, [cityId, tile.x, tile.y]);
      await client.query(
        `INSERT INTO tile_army (x, y, troop, count) VALUES ($1, $2, 'militia', 50)
         ON CONFLICT (x, y, troop) DO UPDATE SET count = 50`,
        [tile.x, tile.y],
      );
      return tile;
    });
  }

  before(async () => {
    setTimeScaleCache(1);
    db = await createTempDatabase(dbUrl as string, 'harvest');
    pool = new pg.Pool({ connectionString: db.url, max: 12 });
    await ensureSchema(pool);
    await ensureWorld(pool);
    await seedArenaNpcs(pool);
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test('商城购买：礼金 / 元宝分别购买、扣款入包、超每日 10 张可囤积、价格变化 / 余额不足不误扣', async () => {
    const { accountId } = await newAccount('buy');
    await pool.query(`UPDATE accounts SET ingot = 120 WHERE id = $1`, [accountId]);
    const giftBefore = (await pool.query(`SELECT gift FROM accounts WHERE id = $1`, [accountId])).rows[0].gift as number;
    // 礼金买 12 张（超过每日使用上限 10，可囤积）
    const giftBuy = await callAs(accountId, Op.BUY_ITEM, { itemId: 'harvest_order', count: 12, expectedPrice: 50 });
    assert.equal(giftBuy.ok, true, JSON.stringify(giftBuy));
    assert.equal((giftBuy.data as { count: number }).count, 12);
    assert.equal((await pool.query(`SELECT gift FROM accounts WHERE id = $1`, [accountId])).rows[0].gift, giftBefore - 600);
    // 元宝买 2 张
    const ingotBuy = await callAs(accountId, Op.BUY_ITEM, { itemId: 'harvest_order', count: 2, expectedPrice: 50, currency: 'ingot' });
    assert.equal(ingotBuy.ok, true, JSON.stringify(ingotBuy));
    assert.equal((ingotBuy.data as { paidCount: number }).paidCount, 2);
    assert.equal((await pool.query(`SELECT ingot FROM accounts WHERE id = $1`, [accountId])).rows[0].ingot, 20);
    // 价格变化
    const priceBad = await callAs(accountId, Op.BUY_ITEM, { itemId: 'harvest_order', count: 1, expectedPrice: 49 });
    assert.equal(priceBad.error?.code, 'ITEM_PRICE_CHANGED');
    assert.equal((await loadItems(pool, accountId)).harvest_order, 14, '失败不扣款不加道具');
    // 元宝不足
    const ingotShort = await callAs(accountId, Op.BUY_ITEM, { itemId: 'harvest_order', count: 1, expectedPrice: 50, currency: 'ingot' });
    assert.equal(ingotShort.error?.code, 'INSUFFICIENT_INGOT');
    assert.equal((await loadItems(pool, accountId)).harvest_order, 14);
    // 礼金不足
    const giftShort = await callAs(accountId, Op.BUY_ITEM, { itemId: 'harvest_order', count: 10, expectedPrice: 50 });
    assert.equal(giftShort.error?.code, 'INSUFFICIENT_GIFT');
    assert.equal((await loadItems(pool, accountId)).harvest_order, 14);
  });

  test('单城丰收令：20 级官府 12 小时额外产金 24,000；GET_STATE / GET_ITEMS 可见生效对象与到期时间', async () => {
    const { accountId, cityId } = await newAccount('city');
    await give(accountId, 2);
    await pool.query(`DELETE FROM city_buildings WHERE city_id = $1`, [cityId]);
    await pool.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', 20)`, [cityId]);
    // 让城池生产从零开始，并准备 12h 的丰收令区间（用真实的 USE_ITEM 校验路径）
    const use = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId });
    assert.equal(use.ok, true, JSON.stringify(use));
    const data = use.data as { harvestOrderUntil: string; harvestOrderExtended: boolean; harvestOrder: { dailyUsed: number; dailyRemaining: number; active: unknown[] } };
    assert.equal(data.harvestOrderExtended, false);
    assert.equal(data.harvestOrder.dailyUsed, 1);
    assert.equal(data.harvestOrder.dailyRemaining, 9);
    assert.equal(data.harvestOrder.active.length, 1);
    // 调整为：从 12 小时前开始，持续到现在之后，结算整 12 小时
    await pool.query(
      `UPDATE harvest_orders SET starts_at = now() - interval '12 hours', ends_at = now() + interval '1 hour'
       WHERE account_id = $1 AND target_type = 'city'`,
      [accountId],
    );
    await pool.query(
      `UPDATE cities SET gold = 0, wood = 0, food = 0, stone = 0, iron = 0,
              gold_rem = 0, wood_rem = 0, food_rem = 0, stone_rem = 0, iron_rem = 0,
              settled_at = now() - interval '12 hours'
       WHERE id = $1`,
      [cityId],
    );
    const state = await callAs(accountId, Op.GET_STATE, {});
    assert.equal(state.ok, true, JSON.stringify(state));
    const city = (state.data as { city: { resources: { gold: number; food: number }; harvestOrderUntil: string | null }; harvestOrder: { dailyUsed: number; active: unknown[] } });
    assert.equal(city.city.resources.gold, 48_000, '20 级官府 12h：正常 24,000，丰收令翻倍到 48,000');
    assert.equal(city.city.resources.food, 1_200, '基础产粮 100/h 不翻倍');
    assert.ok(city.city.harvestOrderUntil, '城 view 返回丰收令到期时间');
    assert.equal(city.harvestOrder.dailyUsed, 1);
    assert.equal(city.harvestOrder.active.length, 1);
    const items = await callAs(accountId, Op.GET_ITEMS, {});
    const harvestState = (items.data as { harvestOrder: { active: Array<{ targetType: string; cityId: string }>; targets: { cities: Array<{ cityId: string }> } } }).harvestOrder;
    assert.equal(harvestState.active[0].targetType, 'city');
    assert.equal(harvestState.active[0].cityId, cityId);
    assert.ok(harvestState.targets.cities.some((c) => c.cityId === cityId));
  });

  test('同目标连用两张延长到 24 小时；不同目标（城 + 野地）可同时生效；野地只影响目标地块', async () => {
    const { accountId, cityId } = await newAccount('extend');
    await give(accountId, 3);
    const t1 = await ownTile(cityId);
    const first = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId });
    assert.equal(first.ok, true);
    const until1 = Date.parse((first.data as { harvestOrderUntil: string }).harvestOrderUntil);
    const second = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId });
    assert.equal(second.ok, true);
    const d2 = second.data as { harvestOrderUntil: string; harvestOrderExtended: boolean };
    assert.equal(d2.harvestOrderExtended, true);
    const until2 = Date.parse(d2.harvestOrderUntil);
    assert.ok(Math.abs(until2 - until1 - 12 * 3_600_000) < 1000, '同目标再延长 12 小时');
    assert.ok(until2 - Date.now() > 23 * 3_600_000, '两张后约 24 小时');
    // 野地目标同时生效
    const tileUse = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order', x: t1.x, y: t1.y });
    assert.equal(tileUse.ok, true, JSON.stringify(tileUse));
    const state = await callAs(accountId, Op.GET_STATE, {});
    const data = state.data as {
      city: { harvestOrderUntil: string | null; territory: Array<{ x: number; y: number; harvestOrderUntil: string | null }> };
      harvestOrder: { dailyUsed: number; active: Array<{ targetType: string }> };
    };
    assert.equal(data.harvestOrder.dailyUsed, 3);
    assert.equal(data.harvestOrder.active.length, 2);
    assert.ok(data.city.harvestOrderUntil);
    const territory = data.city.territory.find((tile) => tile.x === t1.x && tile.y === t1.y);
    assert.ok(territory?.harvestOrderUntil);
    // 未选中的地块没有丰收令
    assert.equal(data.city.territory.filter((tile) => tile.harvestOrderUntil).length, 1);
  });

  test('GET_CITIES_STATE 同样按丰收令分段结算，展示翻倍后的产量与到期时间', async () => {
    const { accountId, cityId } = await newAccount('batch');
    await give(accountId, 1);
    await pool.query(`DELETE FROM city_buildings WHERE city_id = $1`, [cityId]);
    await pool.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', 3)`, [cityId]);
    const use = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId });
    assert.equal(use.ok, true, JSON.stringify(use));
    await pool.query(
      `UPDATE harvest_orders SET starts_at = now() - interval '12 hours', ends_at = now() + interval '1 hour'
       WHERE account_id = $1 AND target_type = 'city'`,
      [accountId],
    );
    await pool.query(
      `UPDATE cities SET gold = 0, wood = 0, food = 0, stone = 0, iron = 0,
              gold_rem = 0, wood_rem = 0, food_rem = 0, stone_rem = 0, iron_rem = 0,
              settled_at = now() - interval '12 hours'
       WHERE id = $1`,
      [cityId],
    );
    const res = await callAs(accountId, Op.GET_CITIES_STATE, { cityIds: [cityId] });
    assert.equal(res.ok, true, JSON.stringify(res));
    const city = (res.data as { cities: Array<{ resources: { gold: number }; production: { gold: number }; harvestOrderUntil?: string | null }> }).cities[0];
    assert.equal(city.resources.gold, 7200, '官府 3 级 12h：正常 3600，丰收令 7200');
    assert.equal(city.production.gold, 600, '展示产量同样是翻倍后的 600/h');
    assert.ok(city.harvestOrderUntil, 'GET_CITIES_STATE 返回单城丰收令到期时间');
  });

  test('目标失去立即终止且新占领者不继承（城池易主 / 野地易主触发器）', async () => {
    const a = await newAccount('owner-a');
    const b = await newAccount('owner-b');
    await give(a.accountId, 2);
    const tile = await ownTile(a.cityId);
    const cityUse = await callAs(a.accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId: a.cityId });
    assert.equal(cityUse.ok, true);
    const tileUse = await callAs(a.accountId, Op.USE_ITEM, { itemId: 'harvest_order', x: tile.x, y: tile.y });
    assert.equal(tileUse.ok, true);
    // 城池易主：把 branch 城转给 b（触发 account_id 变化）；这里直接把 a 的城改账号不可行（主城），造一个 b 账户的城替换 owner 测试野地
    // 野地易主给 b 的城：触发器把原目标 ends_at 截为当前时刻
    await pool.query(`UPDATE world_tiles SET owner_city_id = $1 WHERE x = $2 AND y = $3`, [b.cityId, tile.x, tile.y]);
    const activeA = await loadHarvestOrderState(pool, a.accountId);
    assert.equal(activeA.active.some((row) => row.targetType === 'tile'), false, '野地失去后原主人的生效对象立即消失');
    const stateB = await callAs(b.accountId, Op.GET_STATE, {});
    const bData = stateB.data as { city: { territory: Array<{ x: number; y: number; harvestOrderUntil: string | null }> } };
    const bTile = bData.city.territory.find((t) => t.x === tile.x && t.y === tile.y);
    assert.equal(bTile?.harvestOrderUntil ?? null, null, '新占领者不继承野地丰收令');
    // 城池目标：给 a 再使用一次城池令，然后把 a 的城池账号改为 b（模拟分城易主），原效果立即终止
    const cityId2 = (
      await inTx(async (client) => {
        const res = await client.query(
          `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron, population, x, y)
           VALUES ($1, '分城', 0, 0, 0, 0, 0, 50, 21, 21) RETURNING id`,
          [a.accountId],
        );
        return res.rows[0].id as string;
      })
    );
    await give(a.accountId, 1);
    const branchUse = await callAs(a.accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId: cityId2 });
    assert.equal(branchUse.ok, true);
    await pool.query(`UPDATE cities SET account_id = $1 WHERE id = $2`, [b.accountId, cityId2]);
    const activeAAfter = await loadHarvestOrderState(pool, a.accountId);
    assert.equal(
      activeAAfter.active.some((row) => row.targetType === 'city' && row.cityId === cityId2),
      false,
      '城池易主后原主人的单城丰收令立即终止',
    );
    const stateB2 = await callAs(b.accountId, Op.GET_STATE, { cityId: cityId2 });
    const bCity = (stateB2.data as { city: { harvestOrderUntil: string | null } }).city;
    assert.equal(bCity.harvestOrderUntil ?? null, null, '新城主不继承单城丰收令');
  });

  test('每日限额 10 张：第 11 张拒绝且不扣道具；并发不超限；次日恢复；其它道具额度独立', async () => {
    const { accountId, cityId } = await newAccount('limit');
    await give(accountId, 15);
    for (let i = 0; i < 10; i += 1) {
      const res = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId });
      assert.equal(res.ok, true, `第 ${i + 1} 张应成功: ${JSON.stringify(res)}`);
    }
    assert.equal((await loadItems(pool, accountId)).harvest_order, 5);
    const eleventh = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId });
    assert.equal(eleventh.ok, false);
    assert.equal(eleventh.error?.code, 'HARVEST_ORDER_DAILY_LIMIT');
    assert.equal((await loadItems(pool, accountId)).harvest_order, 5, '被拒时不扣道具');
    // 另一种道具（迁城令）消耗不影响丰收令计数 / 额度：直接 consume 写入 ITEM_USED
    await inTx(async (client) => {
      await grantItem(client, accountId, 'city_order', 10, 'test');
      for (let i = 0; i < 10; i += 1) {
        await consumeItem(client, accountId, 'city_order', 1, 'test');
      }
    });
    // 次日：把今日的 item_used 事件挪到前天，额度恢复
    await pool.query(
      `UPDATE events SET created_at = created_at - interval '2 days'
       WHERE account_id = $1 AND type = 'item_used'`,
      [accountId],
    );
    const nextDay = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId });
    assert.equal(nextDay.ok, true, `次日应恢复额度: ${JSON.stringify(nextDay)}`);
    // 并发：12 个请求抢 12 张，只有 10 个成功，最终库存剩余 2
    const conc = await newAccount('concurrent');
    await give(conc.accountId, 12);
    const frames = await Promise.all(
      Array.from({ length: 12 }, () => callAs(conc.accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId: conc.cityId })),
    );
    const okCount = frames.filter((f) => f.ok).length;
    const limitCount = frames.filter((f) => !f.ok && f.error?.code === 'HARVEST_ORDER_DAILY_LIMIT').length;
    assert.equal(okCount, 10, '并发成功恰好 10 次');
    assert.equal(limitCount, 2, '其余 2 次被每日上限拒绝');
    assert.equal((await loadItems(pool, conc.accountId)).harvest_order, 2, '仅成功消耗 10 张');
  });

  test('目标非法 / 参数非法 / 道具不足均不误扣；混合来源优先扣免费；换季只保留元宝购买库存', async () => {
    const { accountId, cityId } = await newAccount('consume');
    await give(accountId, 1, false);
    await give(accountId, 1, true);
    let items = await loadItems(pool, accountId);
    let paid = await loadPaidCounts(pool, accountId);
    assert.equal(items.harvest_order, 2);
    assert.equal(paid.harvest_order, 1);
    const res = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId });
    assert.equal(res.ok, true);
    items = await loadItems(pool, accountId);
    paid = await loadPaidCounts(pool, accountId);
    assert.equal(items.harvest_order, 1, '消耗 1 张');
    assert.equal(paid.harvest_order, 1, '优先扣免费部分，元宝购买的仍保留');
    // 非法目标 / 两者都给 / 都不给
    const none = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order' });
    assert.equal(none.error?.code, 'INVALID_PARAMS');
    const both = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId, x: 1, y: 1 });
    assert.equal(both.error?.code, 'INVALID_PARAMS');
    const foreign = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order', x: 999999, y: 999999 });
    assert.equal(foreign.error?.code, 'INVALID_PARAMS');
    const notOwned = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId: '11111111-1111-4111-8111-111111111111' });
    assert.equal(notOwned.error?.code, 'HARVEST_ORDER_TARGET_INVALID');
    assert.equal((await loadItems(pool, accountId)).harvest_order, 1, '非法目标不扣道具');
    // 再买 1 张元宝、1 张免费，然后换季：元宝购买的 2 张保留，免费 2 张清空
    await give(accountId, 1, false);
    await give(accountId, 1, true);
    await pool.query(`UPDATE seasons SET end_at = now() - interval '1 minute' WHERE status = 'active'`);
    const reset = await runSeasonReset(pool);
    assert.equal(reset.status, 'reset');
    items = await loadItems(pool, accountId);
    paid = await loadPaidCounts(pool, accountId);
    assert.equal(items.harvest_order, 2, '换季只保留元宝购买的 2 张');
    assert.equal(paid.harvest_order, 2);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM harvest_orders`)).rows[0].n, 0, '换季清空生效记录');
    await enterCurrentSeason(pool, accountId);
  });

  test('每周任务：免费领 1 张丰收令，当周不可重复领取，下一周可再领', async () => {
    const { accountId } = await newAccount('weekly');
    const before = await callAs(accountId, Op.GET_QUESTS, {});
    const weekly = (before.data as { weekly: Array<{ id: string; claimed: boolean; items: Array<{ itemId: string; count: number }> }> }).weekly;
    assert.ok(weekly.some((q) => q.id === 'w_harvest' && q.claimed === false && q.items[0].itemId === 'harvest_order' && q.items[0].count === 1));
    const claim = await callAs(accountId, Op.CLAIM_QUEST, { kind: 'weekly', id: 'w_harvest' });
    assert.equal(claim.ok, true, JSON.stringify(claim));
    const granted = (claim.data as { grantedItems: Array<{ itemId: string; count: number }>; items: Record<string, number> }).grantedItems;
    assert.deepEqual(granted, [{ itemId: 'harvest_order', count: 1 }]);
    assert.equal((claim.data as { items: Record<string, number> }).items.harvest_order, 1);
    assert.equal((await loadItems(pool, accountId)).harvest_order, 1);
    const again = await callAs(accountId, Op.CLAIM_QUEST, { kind: 'weekly', id: 'w_harvest' });
    assert.equal(again.ok, false);
    assert.equal(again.error?.code, 'INVALID_PARAMS');
    assert.equal((await loadItems(pool, accountId)).harvest_order, 1, '不可重复领取');
    // 伪造为上周已领 → 新的一周可再领
    await pool.query(
      `UPDATE quest_claims_once SET quest_id = 'w_harvest:2000-01-03' WHERE account_id = $1 AND quest_id LIKE 'w_harvest:%'`,
      [accountId],
    );
    const nextWeek = await callAs(accountId, Op.CLAIM_QUEST, { kind: 'weekly', id: 'w_harvest' });
    assert.equal(nextWeek.ok, true, JSON.stringify(nextWeek));
    assert.equal((await loadItems(pool, accountId)).harvest_order, 2);
  });

  test('Worker 到期结算：到期记录结算并置 finalized_at；不提前 / 不多发', async () => {
    const { accountId, cityId } = await newAccount('worker');
    await give(accountId, 1);
    const use = await callAs(accountId, Op.USE_ITEM, { itemId: 'harvest_order', cityId });
    assert.equal(use.ok, true);
    const row = (await pool.query(`SELECT id FROM harvest_orders WHERE account_id = $1`, [accountId])).rows[0] as { id: string };
    // 未到期时 Worker 不结算
    assert.equal(await processDueHarvestOrders(pool), 0);
    await pool.query(
      `UPDATE harvest_orders SET starts_at = now() - interval '13 hours', ends_at = now() - interval '1 hour' WHERE id = $1`,
      [row.id],
    );
    assert.ok((await processDueHarvestOrders(pool)) >= 1);
    const done = (await pool.query(`SELECT finalized_at FROM harvest_orders WHERE id = $1`, [row.id])).rows[0] as { finalized_at: Date | null };
    assert.ok(done.finalized_at, '已到期记录被 Worker 结算并标记');
    // 重复调用不重复处理
    await processDueHarvestOrders(pool);
    const again = (await pool.query(`SELECT finalized_at FROM harvest_orders WHERE id = $1`, [row.id])).rows[0] as { finalized_at: Date | null };
    assert.equal(again.finalized_at?.getTime(), done.finalized_at?.getTime());
  });

  test('纯函数 active 区间辅助正确', async () => {
    const now = new Date();
    const rows: HarvestEffectRow[] = [
      { target_type: 'city', city_id: 'c1', x: null, y: null, starts_at: new Date(now.getTime() - 1000), ends_at: new Date(now.getTime() + 1000) },
      { target_type: 'tile', city_id: 'c1', x: 3, y: 4, starts_at: new Date(now.getTime() - 1000), ends_at: new Date(now.getTime() - 1) },
    ];
    assert.ok(activeCityHarvestUntil(rows, 'c1', now));
    assert.equal(activeHarvestTileKeys(rows, now).size, 0);
    assert.equal(activeTileHarvestUntil(rows, 'c1', now).size, 0);
    const range = harvestGameDayRange(now, 1);
    assert.ok(range.endAt.getTime() > now.getTime());
    assert.equal(range.endAt.getTime() - range.startAt.getTime(), 24 * 3_600_000);
  });
});
