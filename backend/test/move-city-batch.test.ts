// AISLG-326：GET_STATE 迁城视图批量查询（需真实 PostgreSQL：设置 TEST_DATABASE_URL，用一次性临时库，别指向开发库）。
// 校验：单次 SQL 往返不随城数增加、与逐城事实查询结果完全一致（顺序 / 原因 / 冷却 / 权限隔离），
// 并记录 1 / 35 / 43 / 100 城时新旧路径的查询次数与耗时对比。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { emptyItems, type ItemId } from '../common/src/items';
import { moveCityDenials, type MoveCityDenialCode } from '../common/src/move-city';
import { loadMoveCityFacts, loadMoveCityView } from '../common/src/move-city-db';
import type { MoveCityView } from '../common/src/protocol-move-city';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;
const ITEMS = { ...emptyItems(), city_order: 3, city_order_adv: 1 } as Record<ItemId, number>;

interface Instrumented {
  q: pg.Pool;
  calls: () => number;
}

/** 包装 Queryable 统计实际执行的 SQL 次数（loadMoveCityView 只调用 query） */
function instrument(pool: pg.Pool): Instrumented {
  let calls = 0;
  const raw = pool.query.bind(pool) as unknown as (...args: unknown[]) => Promise<pg.QueryResult>;
  const q = {
    query: (...args: unknown[]) => {
      calls += 1;
      return raw(...args);
    },
  } as unknown as pg.Pool;
  return { q, calls: () => calls };
}

/** 逐城旧口径（与优化前的 loadMoveCityView 相同）：1 次城池列表 + 每城 1 次事实 + 1 次敌情 */
async function loadLegacyView(q: pg.Pool, accountId: string, items: Record<ItemId, number>): Promise<MoveCityView> {
  const ids = await q.query(`SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at`, [accountId]);
  const cities: MoveCityView['cities'] = [];
  for (const row of ids.rows as Array<{ id: string }>) {
    const facts = await loadMoveCityFacts(q, accountId, row.id);
    if (!facts) {
      continue;
    }
    const reasons: MoveCityDenialCode[] = moveCityDenials(facts).map((d) => d.code);
    const view: MoveCityView['cities'][number] = { cityId: row.id, reasons };
    if (facts.moveLockUntil) {
      view.moveLockUntil = facts.moveLockUntil.toISOString();
    }
    cities.push(view);
  }
  return {
    cities,
    items: {
      random: { itemId: 'city_order', count: items.city_order ?? 0 },
      pointing: { itemId: 'city_order_adv', count: items.city_order_adv ?? 0 },
    },
  };
}

describe('GET_STATE 迁城视图批量查询（AISLG-326，需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  let seq = 0;
  let citySeq = 0;
  let nextCoord = 10;
  let fixedId = 0;

  function coord(): { x: number; y: number } {
    nextCoord += 1;
    return { x: nextCoord, y: 7 };
  }

  async function createAccount(): Promise<string> {
    seq += 1;
    const res = await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [
      `move-batch-${seq}-${Date.now()}`,
    ]);
    return res.rows[0].id as string;
  }

  async function createCity(
    accountId: string,
    name: string,
    opts: { famous?: boolean; lockOffset?: string } = {},
  ): Promise<{ id: string; x: number; y: number }> {
    const pos = coord();
    citySeq += 1;
    const created = new Date(Date.UTC(2024, 0, 1) + citySeq * 1000);
    const res = await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, x, y, famous_name, move_lock_until, created_at)
       VALUES ($1, $2, 0, 0, 0, $3, $4, $5,
               CASE WHEN $6::text IS NULL THEN NULL ELSE now() + $6::interval END, $7) RETURNING id`,
      [accountId, name, pos.x, pos.y, opts.famous ? '测试名城' : null, opts.lockOffset ?? null, created],
    );
    const id = res.rows[0].id as string;
    await insertTile(pos.x, pos.y, 'city', id);
    return { id, ...pos };
  }

  async function insertTile(
    x: number,
    y: number,
    kind: string,
    ownerCityId: string | null,
    terrain = 'plain',
  ): Promise<void> {
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, npc)
       VALUES ($1, $2, $3, $4, 1, $5, NULL)
       ON CONFLICT (x, y) DO UPDATE SET terrain = EXCLUDED.terrain, kind = EXCLUDED.kind,
         owner_city_id = EXCLUDED.owner_city_id, npc = NULL`,
      [x, y, terrain, kind, ownerCityId],
    );
  }

  async function addMarch(
    accountId: string,
    fromCityId: string,
    x: number,
    y: number,
    status = 'marching',
  ): Promise<void> {
    await pool.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at)
       VALUES ($1, $2, $3, $4, '{"militia": 5}', 'plunder', $5, 'player', now() + interval '1 hour')`,
      [accountId, fromCityId, x, y, status],
    );
  }

  async function addAssist(cityId: string, accountId: string, fromCityId: string): Promise<void> {
    await pool.query(
      `INSERT INTO city_assist (city_id, account_id, from_city_id, troops, initiator)
       VALUES ($1, $2, $3, '{"militia": 5}', 'player')
       ON CONFLICT (city_id, account_id) DO NOTHING`,
      [cityId, accountId, fromCityId],
    );
  }

  async function addNpcAttack(targetCityId: string, resolved: boolean): Promise<void> {
    await pool.query(
      `INSERT INTO npc_attacks (account_id, target_city_id, x, y, target, level, army, arrive_at, resolved_at)
       SELECT account_id, id, x, y, 'city', 1, '{}'::jsonb, now() + interval '1 hour', $2
       FROM cities WHERE id = $1`,
      [targetCityId, resolved ? new Date() : null],
    );
  }

  let supportAccountId = '';
  let supportCityId = '';

  /** 建一个含 count 座城的账号；前 12 座覆盖固定城 / 名城 / 军队在外 / 盟友驻军 / 各战斗来源 / 冷却 */
  async function scenarioAccount(count: number, label: string): Promise<{ accountId: string; cities: Array<{ id: string; x: number; y: number }> }> {
    const accountId = await createAccount();
    const cities: Array<{ id: string; x: number; y: number }> = [];
    for (let i = 0; i < count; i += 1) {
      const famous = i === 1;
      const lockOffset = i === 1 ? '2 hours' : i === 10 ? '-1 hour' : undefined;
      cities.push(await createCity(accountId, `${label}-城${i}`, { famous, lockOffset }));
    }
    if (cities.length > 2) {
      fixedId += 1;
      const city = cities[2];
      await pool.query(`INSERT INTO fixed_cities (id, name, tier, x, y) VALUES ($1, $2, 'small', $3, $4)`, [
        fixedId,
        `fixed-${label}`,
        city.x,
        city.y,
      ]);
    }
    if (cities.length > 3) {
      await addMarch(accountId, cities[3].id, 999, 999);
    }
    if (cities.length > 4) {
      await addAssist(supportCityId, accountId, cities[4].id);
    }
    if (cities.length > 5) {
      await addAssist(cities[5].id, supportAccountId, supportCityId);
    }
    if (cities.length > 6) {
      await addMarch(supportAccountId, supportCityId, cities[6].x, cities[6].y);
    }
    if (cities.length > 7) {
      const wild = coord();
      await insertTile(wild.x, wild.y, 'wilderness', cities[7].id);
      await addMarch(supportAccountId, supportCityId, wild.x, wild.y);
    }
    if (cities.length > 8) {
      await addNpcAttack(cities[8].id, false);
    }
    if (cities.length > 9) {
      await addNpcAttack(cities[9].id, true);
    }
    if (cities.length > 11) {
      const city = cities[11];
      await pool.query(`UPDATE cities SET famous_name = '全因名城' WHERE id = $1`, [city.id]);
      fixedId += 1;
      await pool.query(`INSERT INTO fixed_cities (id, name, tier, x, y) VALUES ($1, $2, 'small', $3, $4)`, [
        fixedId,
        `fixed-${label}-all`,
        city.x,
        city.y,
      ]);
      await addMarch(accountId, city.id, 998, 999);
      await addAssist(city.id, supportAccountId, supportCityId);
      await addMarch(supportAccountId, supportCityId, city.x, city.y);
    }
    return { accountId, cities };
  }

  before(async () => {
    tmp = await createTempDatabase(dbUrl as string, 'move-city-batch');
    pool = new pg.Pool({ connectionString: tmp.url, max: 6 });
    await ensureSchema(pool);
    supportAccountId = await createAccount();
    const support = await createCity(supportAccountId, '支援城');
    supportCityId = support.id;
  });

  after(async () => {
    await pool?.end();
    await tmp?.drop();
  });

  test('空账号视图为空且只查 1 次', async () => {
    const accountId = await createAccount();
    const { q, calls } = instrument(pool);
    const view = await loadMoveCityView(q, accountId, ITEMS);
    assert.deepEqual(view.cities, []);
    assert.deepEqual(view.items, {
      random: { itemId: 'city_order', count: 3 },
      pointing: { itemId: 'city_order_adv', count: 1 },
    });
    assert.equal(calls(), 1);
  });

  test('逐城原因、顺序、冷却与账号隔离符合旧口径', async () => {
    const { accountId, cities } = await scenarioAccount(13, 'expected');
    const { q, calls } = instrument(pool);
    const view = await loadMoveCityView(q, accountId, ITEMS);
    assert.equal(calls(), 1);
    assert.deepEqual(view.cities.map((c) => c.cityId), cities.map((c) => c.id), '保持 created_at 升序');
    const reasons = view.cities.map((c) => c.reasons);
    assert.deepEqual(reasons[0], []);
    assert.deepEqual(reasons[1], ['MOVE_CITY_FAMOUS']);
    assert.deepEqual(reasons[2], ['MOVE_CITY_FIXED']);
    assert.deepEqual(reasons[3], ['MOVE_CITY_ARMY_OUTSIDE']);
    assert.deepEqual(reasons[4], ['MOVE_CITY_ARMY_OUTSIDE']);
    assert.deepEqual(reasons[5], ['MOVE_CITY_HAS_ALLY_FORCE']);
    assert.deepEqual(reasons[6], ['MOVE_CITY_IN_BATTLE']);
    assert.deepEqual(reasons[7], ['MOVE_CITY_IN_BATTLE']);
    assert.deepEqual(reasons[8], ['MOVE_CITY_IN_BATTLE']);
    assert.deepEqual(reasons[9], [], '已处理的 NPC 来袭不算战斗');
    assert.deepEqual(reasons[10], [], '过期迁城锁不再给出');
    assert.equal(view.cities[10].moveLockUntil, undefined);
    assert.deepEqual(reasons[11], [
      'MOVE_CITY_FIXED',
      'MOVE_CITY_FAMOUS',
      'MOVE_CITY_ARMY_OUTSIDE',
      'MOVE_CITY_HAS_ALLY_FORCE',
      'MOVE_CITY_IN_BATTLE',
    ]);
    assert.deepEqual(reasons[12], []);
    assert.ok(view.cities[1].moveLockUntil, '生效中的迁城锁给出截止时刻');

    // 另一个账号的城（含名城 / 锁 / 战斗）不泄漏进本账号视图
    const other = await scenarioAccount(12, 'other');
    const otherView = await loadMoveCityView(pool, other.accountId, ITEMS);
    assert.equal(otherView.cities.length, 12);
    assert.deepEqual(otherView, await loadLegacyView(pool, other.accountId, ITEMS));
  });

  test('1 / 35 / 43 / 100 城：SQL 次数恒定且结果与逐城查询完全一致', async () => {
    for (const count of [1, 35, 43, 100]) {
      const { accountId } = await scenarioAccount(count, `n${count}`);
      const batchInst = instrument(pool);
      const legacyInst = instrument(pool);

      // 预热一次（不纳入计时）
      await loadMoveCityView(batchInst.q, accountId, ITEMS);
      await loadLegacyView(legacyInst.q, accountId, ITEMS);
      const warmBatchCalls = batchInst.calls();
      const warmLegacyCalls = legacyInst.calls();
      assert.equal(warmBatchCalls, 1, `${count} 城：每次批量视图恒 1 次 SQL`);
      assert.equal(warmLegacyCalls, 1 + 2 * count, `${count} 城：逐城旧口径 1 + 2N 次 SQL`);

      const rounds = 5;
      let batchTotalMs = 0;
      let legacyTotalMs = 0;
      let lastBatch: MoveCityView | undefined;
      let lastLegacy: MoveCityView | undefined;
      for (let r = 0; r < rounds; r += 1) {
        const b = instrument(pool);
        const t0 = performance.now();
        const batchView = await loadMoveCityView(b.q, accountId, ITEMS);
        batchTotalMs += performance.now() - t0;
        assert.equal(b.calls(), 1, `${count} 城批量视图每次只 1 次 SQL`);
        lastBatch = batchView;

        const l = instrument(pool);
        const t1 = performance.now();
        const legacyView = await loadLegacyView(l.q, accountId, ITEMS);
        legacyTotalMs += performance.now() - t1;
        assert.equal(l.calls(), 1 + 2 * count, `${count} 城旧口径 1 + 2N 次 SQL`);
        lastLegacy = legacyView;
      }
      assert.deepEqual(lastBatch, lastLegacy, `${count} 城批量结果与逐城结果完全一致`);
      console.log(
        `[AISLG-326] cities=${count} batchQueries=1 legacyQueries=${1 + 2 * count} ` +
        `batchMs=${(batchTotalMs / rounds).toFixed(2)} legacyMs=${(legacyTotalMs / rounds).toFixed(2)}`,
      );
    }
  });
});
