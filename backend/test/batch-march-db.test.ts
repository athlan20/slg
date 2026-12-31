// AISLG-393 临时 PostgreSQL 集成测试与压测：
// 1. 10 队合法 PvE 掠夺/占领成功 + SQL 次数 O(1) 断言；
// 2. 部分成功与各类失败项（冷却、非 PvE、重复坐标、武将复用、兵力/队列/领地上限、单次只读快照）；
// 3. 迷雾盲打、搬迁攻击锁、自身免战卡与十面埋伏；
// 4. 双账号交叉乱序坐标并发 BATCH_MARCH 零死锁；
// 5. 10 队对比压测（10 × MARCH vs 1 × BATCH_MARCH）：总耗时、SQL 次数、写锁持有时间。

import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { Op } from '../common/src/protocol';
import { setFogEnabledCache } from '../common/src/fog-config';
import { marchTravelSeconds } from '../common/src/world';
import type { BatchMarchResponseData } from '../common/src/batch-march';
import { createBatchMarchHarness, seedAccountCity, seedWildernessRange } from './batch-march-harness';

test('AISLG-393: 10 队 PvE 成功、SQL 次数 O(1) 断言及与 MARCH 等价', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const h = await createBatchMarchHarness('bm_o1');
  try {
    const a = await seedAccountCity(h.setupPool, 'bm_a', 50, 50, { gov: 10, parade: 10, militia: 100 });
    const coords = Array.from({ length: 12 }, (_, i) => ({ x: 51 + i, y: 50 }));
    await seedWildernessRange(h.setupPool, coords);

    await h.send(a.accountId, Op.BATCH_MARCH, {
      marches: [{ x: 61, y: 50, troops: { militia: 10 }, task: 'plunder' }],
    });

    h.tracker.reset();
    const res1 = await h.send(a.accountId, Op.BATCH_MARCH, {
      marches: [{ x: 62, y: 50, troops: { militia: 10 }, task: 'plunder' }],
    });
    assert.equal(res1.frame.ok, true);
    const sqlCount1 = h.tracker.writeQueries.length;
    assert.equal(h.tracker.readQueries.length, 0);

    const batch10 = coords.slice(0, 10).map((c, idx) => ({
      x: c.x,
      y: c.y,
      troops: { militia: 8 },
      task: idx < 8 ? ('plunder' as const) : ('occupy' as const),
    }));
    h.tracker.reset();
    const res10 = await h.send(a.accountId, Op.BATCH_MARCH, { cityId: a.cityId, marches: batch10 });
    assert.equal(res10.frame.ok, true);
    const data10 = res10.frame.data as unknown as BatchMarchResponseData;
    assert.equal(data10.results.length, 10);
    assert.equal(data10.city, undefined);
    assert.equal(res10.pushes.length, 10);

    const sqlCount10 = h.tracker.writeQueries.length;
    // 10 队将 militia 精确扣至 0，仅多出 1 条条件性 DELETE city_army；排除该 DELETE 后与 1 队完全相等（严格 O(1)）
    const nonDelete10 = h.tracker.writeQueries.filter((q) => !q.startsWith('DELETE FROM city_army')).length;
    assert.equal(nonDelete10, sqlCount1, `expected O(1) SQL count: 1-march=${sqlCount1}, 10-march(excl DELETE)=${nonDelete10}`);
    assert.equal(sqlCount10, sqlCount1 + 1, 'only the single zero-army DELETE should be added');

    for (let i = 0; i < 10; i++) {
      const r = data10.results[i];
      assert.equal(r.ok, true);
      if (r.ok) {
        assert.equal(r.index, i);
        assert.equal(r.march.x, batch10[i].x);
        assert.equal(r.march.y, batch10[i].y);
        assert.equal(r.march.purpose, batch10[i].task);
        assert.equal(r.march.troops.militia, 8);
        const expectedSec = marchTravelSeconds(50, 50, batch10[i].x, batch10[i].y, { militia: 8 }, 0);
        const actualSec = Math.round((new Date(r.march.arriveAt).getTime() - new Date(r.march.startedAt).getTime()) / 1000);
        assert.ok(Math.abs(actualSec - expectedSec) <= 1, `travel mismatch: ${actualSec} vs ${expectedSec}`);
      }
    }
    const dbMarches = await h.setupPool.query(`SELECT count(*)::int AS n FROM marches WHERE account_id = $1`, [a.accountId]);
    assert.equal(dbMarches.rows[0].n, 12);
    const dbEvents = await h.setupPool.query(`SELECT count(*)::int AS n FROM events WHERE account_id = $1 AND type = 'march_started'`, [a.accountId]);
    assert.equal(dbEvents.rows[0].n, 12);
    const armyLeft = await h.setupPool.query(`SELECT count FROM city_army WHERE city_id = $1 AND troop = 'militia'`, [a.cityId]);
    assert.equal(armyLeft.rowCount, 0);
  } finally {
    await h.close();
  }
});

test('AISLG-393: 部分成功、冷却、非 PvE 目标、重复坐标、武将复用、兵力/队列/领地上限与单次只读快照', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const h = await createBatchMarchHarness('bm_partial');
  try {
    const a = await seedAccountCity(h.setupPool, 'p_a', 20, 20, { gov: 2, parade: 2, militia: 35 });
    const b = await seedAccountCity(h.setupPool, 'p_b', 30, 30, { gov: 2, parade: 2, militia: 50 });
    await seedWildernessRange(h.setupPool, [
      { x: 21, y: 20 }, { x: 22, y: 20 }, { x: 23, y: 20 }, { x: 24, y: 20 },
      { x: 25, y: 20 }, { x: 26, y: 20 }, { x: 27, y: 20 }, { x: 28, y: 20 }, { x: 29, y: 20 },
    ]);
    await h.setupPool.query(`UPDATE world_tiles SET plundered_at = now() - interval '1 hour' WHERE x = 22 AND y = 20`);
    await h.setupPool.query(`UPDATE world_tiles SET owner_city_id = $1 WHERE x = 23 AND y = 20`, [b.cityId]);
    const ytEvent = (await h.setupPool.query(
      `INSERT INTO yt_events (status, started_at, ends_at, total_camps, cleared_camps) VALUES ('active', now(), now() + interval '1 day', 1, 0) RETURNING id`,
    )).rows[0].id as string;
    await h.setupPool.query(`INSERT INTO yt_camps (event_id, x, y, tier, status) VALUES ($1, 24, 20, 'small', 'active')`, [ytEvent]);
    await h.setupPool.query(
      `INSERT INTO world_tiles (x, y, kind, terrain, level, npc)
       VALUES (19, 20, 'npc_city', 'plain', 1, '{"name":"NPC1","garrison":{},"resources":{}}'::jsonb)
       ON CONFLICT (x, y) DO UPDATE SET kind = 'npc_city', owner_city_id = NULL, npc = EXCLUDED.npc`,
    );
    const heroId = (await h.setupPool.query(
      `INSERT INTO account_heroes (account_id, name, lead, force, wit, level) VALUES ($1, 'H1', 10, 10, 10, 1) RETURNING id`,
      [a.accountId],
    )).rows[0].id as string;

    h.tracker.reset();
    const res = await h.send(a.accountId, Op.BATCH_MARCH, {
      marches: [
        { x: 21, y: 20, troops: { militia: 10 }, task: 'plunder', heroId },
        { x: 21, y: 20, troops: { militia: 5 }, task: 'plunder' },
        { x: 22, y: 20, troops: { militia: 5 }, task: 'plunder' },
        { x: 30, y: 30, troops: { militia: 5 }, task: 'plunder' },
        { x: 23, y: 20, troops: { militia: 5 }, task: 'occupy' },
        { x: 24, y: 20, troops: { militia: 5 }, task: 'plunder' },
        { x: 19, y: 20, troops: { militia: 5 }, task: 'occupy' },
        { x: 28, y: 20, troops: { militia: 5 }, task: 'plunder', heroId },
        { x: 29, y: 20, troops: { militia: 99 }, task: 'plunder' },
        { x: 9999, y: 9999, troops: { militia: 5 }, task: 'plunder' },
      ],
    });
    assert.equal(res.frame.ok, true);
    const data = res.frame.data as unknown as BatchMarchResponseData;
    assert.equal(data.results[0].ok, true);
    assert.equal(data.results[1].ok === false && data.results[1].error, 'TARGET_NOT_ATTACKABLE');
    assert.equal(data.results[2].ok === false && data.results[2].error, 'PLUNDER_COOLDOWN');
    assert.ok(data.results[2].ok === false && Number(data.results[2].retryAfterSeconds) > 0);
    assert.equal(data.results[3].ok === false && data.results[3].error, 'TARGET_NOT_ATTACKABLE');
    assert.equal(data.results[4].ok === false && data.results[4].error, 'TARGET_NOT_ATTACKABLE');
    assert.equal(data.results[5].ok === false && data.results[5].error, 'TARGET_NOT_ATTACKABLE');
    assert.equal(data.results[6].ok === false && data.results[6].error, 'GOVERNMENT_TOO_LOW');
    assert.equal(data.results[7].ok === false && data.results[7].error, 'HERO_BUSY');
    assert.equal(data.results[8].ok === false && data.results[8].error, 'INSUFFICIENT_TROOPS');
    assert.equal(data.results[9].ok === false && data.results[9].error, 'TARGET_NOT_ATTACKABLE');
    assert.ok(data.city);
    // loadCityState 走只读池无锁查询，不调用 writePool 的二次加锁事务；确认只加载 1 次城池快照
    assert.ok(h.tracker.readQueries.length > 0, 'must load error city snapshot via read pool');
    assert.equal(h.tracker.readQueries.some((q) => /FOR UPDATE/i.test(q)), false, 'read pool must stay lock-free');
    assert.equal(
      h.tracker.readQueries.filter((q) => q.includes('FROM cities c') && q.includes('c.account_id = $1')).length,
      1,
      'must load error city snapshot exactly once even with multiple city-state failures',
    );

    const terrRes = await h.send(a.accountId, Op.BATCH_MARCH, {
      marches: [
        { x: 25, y: 20, troops: { militia: 5 }, task: 'occupy' },
        { x: 26, y: 20, troops: { militia: 5 }, task: 'occupy' },
        { x: 27, y: 20, troops: { militia: 5 }, task: 'occupy' },
      ],
    });
    const td = terrRes.frame.data as unknown as BatchMarchResponseData;
    assert.equal(td.results[0].ok, true);
    assert.equal(td.results[1].ok, true);
    assert.equal(td.results[2].ok === false && td.results[2].error, 'TERRITORY_LIMIT');

    const extraCoords = Array.from({ length: 8 }, (_, i) => ({ x: 10 + i, y: 21 }));
    await seedWildernessRange(h.setupPool, extraCoords);
    await h.setupPool.query(`UPDATE city_army SET count = 100 WHERE city_id = $1 AND troop = 'militia'`, [a.cityId]);
    const depRes = await h.send(a.accountId, Op.BATCH_MARCH, {
      marches: extraCoords.map((c) => ({ x: c.x, y: c.y, troops: { militia: 1 }, task: 'plunder' as const })),
    });
    const dd = depRes.frame.data as unknown as BatchMarchResponseData;
    assert.equal(dd.results.slice(0, 7).every((r) => r.ok), true);
    assert.equal(dd.results[7].ok === false && dd.results[7].error, 'DEPLOY_LIMIT');
    assert.ok(dd.city);
  } finally {
    await h.close();
  }
});

test('AISLG-393: 迷雾盲打、搬迁锁、自身免战卡与十面埋伏', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const h = await createBatchMarchHarness('bm_guards');
  try {
    const a = await seedAccountCity(h.setupPool, 'g_a', 100, 100, { gov: 5, parade: 5, militia: 100 });
    await seedAccountCity(h.setupPool, 'g_b', 900, 900, { gov: 5, parade: 5, militia: 100 });
    await seedWildernessRange(h.setupPool, [{ x: 101, y: 100 }, { x: 102, y: 100 }]);
    await h.setupPool.query(
      `INSERT INTO city_stratagem_effects (city_id, kind, until) VALUES ($1, 'ambush_all_sides', now() + interval '10 minutes')`,
      [a.cityId],
    );
    const amb = await h.send(a.accountId, Op.BATCH_MARCH, { marches: [{ x: 101, y: 100, troops: { militia: 5 } }] });
    assert.equal(amb.frame.ok, false);
    assert.equal(amb.frame.error?.code, 'CITY_AMBUSHED');
    await h.setupPool.query(`DELETE FROM city_stratagem_effects WHERE city_id = $1`, [a.cityId]);

    await seedAccountCity(h.setupPool, 'g_c', 103, 100, { gov: 5, parade: 5, militia: 100 });
    await h.setupPool.query(
      `UPDATE accounts SET item_truce_city_id = $1, item_truce_until = now() + interval '1 hour' WHERE id = $2`,
      [a.cityId, a.accountId],
    );
    const truceRes = await h.send(a.accountId, Op.BATCH_MARCH, {
      marches: [{ x: 101, y: 100, troops: { militia: 5 } }, { x: 103, y: 100, troops: { militia: 5 } }],
    });
    const trd = truceRes.frame.data as unknown as BatchMarchResponseData;
    assert.equal(trd.results[0].ok, true);
    assert.equal(trd.results[1].ok === false && trd.results[1].error, 'SELF_TRUCE_ACTIVE');
    await h.setupPool.query(`UPDATE accounts SET item_truce_city_id = NULL, item_truce_until = NULL WHERE id = $1`, [a.accountId]);

    setFogEnabledCache(true);
    await h.setupPool.query(`UPDATE cities SET move_lock_until = now() + interval '1 hour' WHERE id = $1`, [a.cityId]);
    const ytEv = (await h.setupPool.query(
      `INSERT INTO yt_events (status, started_at, ends_at, total_camps, cleared_camps) VALUES ('active', now(), now() + interval '1 day', 1, 0) RETURNING id`,
    )).rows[0].id as string;
    await h.setupPool.query(`INSERT INTO yt_camps (event_id, x, y, tier, status) VALUES ($1, 102, 100, 'small', 'active')`, [ytEv]);
    const fogRes = await h.send(a.accountId, Op.BATCH_MARCH, {
      marches: [
        { x: 900, y: 900, troops: { militia: 5 }, task: 'plunder' },
        { x: 102, y: 100, troops: { militia: 5 }, task: 'plunder' },
      ],
    });
    const fd = fogRes.frame.data as unknown as BatchMarchResponseData;
    assert.equal(fd.results[0].ok, true);
    assert.equal(fd.results[1].ok === false && fd.results[1].error, 'MOVE_CITY_ATTACK_LOCK');
    const fogRow = await h.setupPool.query(`SELECT fog_denied, move_locked_pve FROM marches WHERE account_id = $1 AND x = 900 AND y = 900`, [a.accountId]);
    assert.equal(fogRow.rows[0].fog_denied, true);
    assert.equal(fogRow.rows[0].move_locked_pve, true);
    setFogEnabledCache(false);
  } finally {
    await h.close();
  }
});

test('AISLG-393: 双账号交叉乱序坐标并发 BATCH_MARCH 零死锁', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const h = await createBatchMarchHarness('bm_deadlock');
  try {
    const a = await seedAccountCity(h.setupPool, 'dl_a', 200, 200, { gov: 20, parade: 20, militia: 1000 });
    const b = await seedAccountCity(h.setupPool, 'dl_b', 200, 205, { gov: 20, parade: 20, militia: 1000 });
    const coords = Array.from({ length: 10 }, (_, i) => ({ x: 210 + i, y: 200 }));
    await seedWildernessRange(h.setupPool, coords);

    for (let round = 0; round < 5; round++) {
      const asc = coords.map((c) => ({ x: c.x, y: c.y, troops: { militia: 1 }, task: 'plunder' as const }));
      const desc = [...asc].reverse();
      const [ra, rb] = await Promise.all([
        h.send(a.accountId, Op.BATCH_MARCH, { marches: asc }),
        h.send(b.accountId, Op.BATCH_MARCH, { marches: desc }),
      ]);
      assert.equal(ra.frame.ok, true);
      assert.equal(rb.frame.ok, true);
      assert.equal((ra.frame.data as unknown as BatchMarchResponseData).results.every((r) => r.ok), true);
      assert.equal((rb.frame.data as unknown as BatchMarchResponseData).results.every((r) => r.ok), true);
    }
  } finally {
    await h.close();
  }
});

test('AISLG-393 压测: 同城 10 队 PvE 掠夺对比（10 × MARCH vs 1 × BATCH_MARCH）', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const h = await createBatchMarchHarness('bm_bench');
  try {
    const a = await seedAccountCity(h.setupPool, 'bench_a', 300, 300, { gov: 20, parade: 20, militia: 5000 });
    const coords = Array.from({ length: 10 }, (_, i) => ({ x: 301 + i, y: 300 }));
    await seedWildernessRange(h.setupPool, coords);

    await h.send(a.accountId, Op.MARCH, { x: 301, y: 300, troops: { militia: 1 }, task: 'plunder' });
    await h.send(a.accountId, Op.BATCH_MARCH, { marches: [{ x: 301, y: 300, troops: { militia: 1 }, task: 'plunder' }] });
    await h.setupPool.query(`DELETE FROM marches WHERE account_id = $1`, [a.accountId]);

    const measureLockHold = async (fn: () => Promise<void>) => {
      h.tracker.reset();
      const t0 = performance.now();
      let totalLock = 0;
      let activeLockStart = 0;
      const origConnect = h.writePool.connect.bind(h.writePool);
      (h.writePool as unknown as { connect: typeof h.writePool.connect }).connect = ((...args: unknown[]) => {
        if (typeof args[0] === 'function') return (origConnect as (...a: unknown[]) => unknown)(...args);
        return (origConnect as () => Promise<pg.PoolClient>)().then((client) => {
          const oq = client.query.bind(client);
          (client as unknown as { query: typeof client.query }).query = ((...qa: unknown[]) => {
            const first = qa[0];
            const sql = typeof first === 'string' ? first : (first as { text?: string } | undefined)?.text ?? '';
            if (/FOR UPDATE OF c/i.test(sql) && activeLockStart === 0) activeLockStart = performance.now();
            return (oq as (...a: unknown[]) => Promise<pg.QueryResult>)(...qa).then((res) => {
              if (/^\s*(COMMIT|ROLLBACK)\b/i.test(sql) && activeLockStart > 0) {
                totalLock += performance.now() - activeLockStart;
                activeLockStart = 0;
              }
              return res;
            });
          }) as typeof client.query;
          return client;
        });
      }) as typeof h.writePool.connect;
      try {
        await fn();
      } finally {
        (h.writePool as unknown as { connect: typeof h.writePool.connect }).connect = origConnect;
      }
      return { wallMs: performance.now() - t0, sqlCount: h.tracker.writeQueries.length, lockHoldMs: totalLock };
    };

    const singleRuns = [];
    const batchRuns = [];
    for (let iter = 0; iter < 5; iter++) {
      await h.setupPool.query(`DELETE FROM marches WHERE account_id = $1`, [a.accountId]);
      await h.setupPool.query(`UPDATE city_army SET count = 5000 WHERE city_id = $1 AND troop = 'militia'`, [a.cityId]);
      singleRuns.push(await measureLockHold(async () => {
        for (const c of coords) {
          const r = await h.send(a.accountId, Op.MARCH, { x: c.x, y: c.y, troops: { militia: 1 }, task: 'plunder' });
          assert.equal(r.frame.ok, true);
        }
      }));
      await h.setupPool.query(`DELETE FROM marches WHERE account_id = $1`, [a.accountId]);
      await h.setupPool.query(`UPDATE city_army SET count = 5000 WHERE city_id = $1 AND troop = 'militia'`, [a.cityId]);
      batchRuns.push(await measureLockHold(async () => {
        const r = await h.send(a.accountId, Op.BATCH_MARCH, {
          marches: coords.map((c) => ({ x: c.x, y: c.y, troops: { militia: 1 }, task: 'plunder' as const })),
        });
        assert.equal(r.frame.ok, true);
        assert.equal((r.frame.data as unknown as BatchMarchResponseData).results.every((x) => x.ok), true);
      }));
    }

    const avg = (arr: number[]) => Math.round((arr.reduce((s, v) => s + v, 0) / arr.length) * 100) / 100;
    const summary = {
      single10: {
        wallMsAvg: avg(singleRuns.map((r) => r.wallMs)),
        sqlAvg: avg(singleRuns.map((r) => r.sqlCount)),
        lockHoldMsAvg: avg(singleRuns.map((r) => r.lockHoldMs)),
      },
      batch1: {
        wallMsAvg: avg(batchRuns.map((r) => r.wallMs)),
        sqlAvg: avg(batchRuns.map((r) => r.sqlCount)),
        lockHoldMsAvg: avg(batchRuns.map((r) => r.lockHoldMs)),
      },
    };
    console.log('[AISLG-393 BENCH]', JSON.stringify(summary));
    assert.ok(summary.batch1.sqlAvg <= summary.single10.sqlAvg * 0.25, 'BATCH_MARCH SQL count must drop >= 75% vs 10x MARCH');
  } finally {
    await h.close();
  }
});
