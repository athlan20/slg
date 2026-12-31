import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { buffer, tracePerf } from '../common/src/perf';
import { setFogEnabledCache } from '../common/src/fog-config';
import { Op } from '../common/src/protocol';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { loadMarchErrorCity } from '../api/src/march-error-city';
import { lockCityForMarch } from '../api/src/march-city-lock';
import { createTempDatabase } from './season-test-db';

interface RecordedEvent {
  pool: 'write' | 'read';
  op: 'checkout' | 'release' | 'query';
  sql?: string;
}

function instrumentEvents(pool: pg.Pool, label: 'write' | 'read', events: RecordedEvent[]): void {
  const origConnect = pool.connect.bind(pool);
  const origQuery = pool.query.bind(pool);

  (pool as unknown as { query: typeof pool.query }).query = ((...args: unknown[]) => {
    const first = args[0];
    const sql = typeof first === 'string' ? first : (first as { text?: string } | undefined)?.text ?? '';
    events.push({ pool: label, op: 'query', sql });
    return (origQuery as (...a: unknown[]) => unknown)(...args);
  }) as typeof pool.query;

  (pool as unknown as { connect: typeof pool.connect }).connect = ((...args: unknown[]) => {
    if (typeof args[0] === 'function') {
      return (origConnect as (...a: unknown[]) => unknown)(...args);
    }
    events.push({ pool: label, op: 'checkout' });
    return (origConnect as () => Promise<pg.PoolClient>)().then((client) => {
      const origClientQuery = client.query.bind(client);
      const origRelease = client.release.bind(client);
      (client as unknown as { query: typeof client.query }).query = ((...qargs: unknown[]) => {
        const first = qargs[0];
        const sql = typeof first === 'string' ? first : (first as { text?: string } | undefined)?.text ?? '';
        events.push({ pool: label, op: 'query', sql });
        return (origClientQuery as (...a: unknown[]) => unknown)(...qargs);
      }) as typeof client.query;
      (client as unknown as { release: typeof client.release }).release = ((err?: Error | boolean) => {
        events.push({ pool: label, op: 'release' });
        (client as unknown as { query: typeof client.query }).query = origClientQuery;
        (client as unknown as { release: typeof client.release }).release = origRelease;
        return origRelease(err);
      }) as typeof client.release;
      return client;
    });
  }) as typeof pool.connect;
}

test('AISLG-391: 拒绝回查释放写连接后走只读池无锁快照，且 lockCityForMarch 联表字段准确',
  { skip: !process.env.TEST_DATABASE_URL }, async () => {
    const tmp = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'aislg391');
    const setupPool = new pg.Pool({ connectionString: tmp.url });
    const writePool = new pg.Pool({ connectionString: tmp.url });
    const readPool = new pg.Pool({ connectionString: tmp.url });
    const events: RecordedEvent[] = [];
    try {
      await ensureSchema(setupPool);
      setFogEnabledCache(false);

      const accId = (await setupPool.query(
        `INSERT INTO accounts (username, password_hash, newbie_until)
         VALUES ('m391', 'x', now() - interval '1 day') RETURNING id`,
      )).rows[0].id as string;
      const alId = (await setupPool.query(
        `INSERT INTO alliances (name, leader_id, luoyang_holder, decree_kind, decree_until)
         VALUES ('A391', $1, true, 'march', now() + interval '2 days') RETURNING id`,
        [accId],
      )).rows[0].id as string;
      await setupPool.query(
        `INSERT INTO alliance_members (account_id, alliance_id, role) VALUES ($1, $2, 'leader')`,
        [accId, alId],
      );
      const guardId = (await setupPool.query(
        `INSERT INTO account_heroes (account_id, name, lead, force, wit, level)
         VALUES ($1, 'Guard', 50, 50, 90, 10) RETURNING id`,
        [accId],
      )).rows[0].id as string;
      const mainCity = (await setupPool.query(
        `INSERT INTO cities (account_id, name, x, y, gold, wood, food, stone, iron, created_at)
         VALUES ($1, 'Main', 50, 50, 5000, 5000, 5000, 5000, 5000, now() - interval '2 hours') RETURNING id`,
        [accId],
      )).rows[0].id as string;
      const branchCity = (await setupPool.query(
        `INSERT INTO cities (account_id, name, x, y, gold, wood, food, stone, iron, guard_hero_id, created_at)
         VALUES ($1, 'Branch', 52, 50, 8000, 8000, 8000, 8000, 8000, $2, now() - interval '1 hour') RETURNING id`,
        [accId, guardId],
      )).rows[0].id as string;
      await setupPool.query(
        `INSERT INTO fixed_cities (id, name, tier, x, y) VALUES (1, 'F1', 'S', 52, 50)`,
      );
      await setupPool.query(
        `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id)
         VALUES
           (50, 50, 'plain', 'city', 5, $1),
           (52, 50, 'plain', 'city', 5, $2),
           (53, 50, 'plain', 'wilderness', 1, NULL),
           (54, 50, 'forest', 'wilderness', 2, $2)`,
        [mainCity, branchCity],
      );
      await setupPool.query(
        `INSERT INTO city_buildings (city_id, kind, level)
         VALUES ($1, 'government', 1), ($1, 'parade_ground', 1), ($1, 'warehouse', 5),
                ($2, 'government', 5), ($2, 'parade_ground', 5)`,
        [mainCity, branchCity],
      );
      await setupPool.query(
        `INSERT INTO city_army (city_id, troop, count) VALUES ($1, 'militia', 100), ($1, 'scout', 5), ($2, 'militia', 20)`,
        [mainCity, branchCity],
      );
      await setupPool.query(
        `INSERT INTO tile_army (x, y, troop, count) VALUES (54, 50, 'militia', 10)`,
      );
      await setupPool.query(
        `INSERT INTO account_techs (account_id, tech, level) VALUES ($1, 'marching', 4), ($1, 'supply', 3)`,
        [accId],
      );
      // 1) 验证 lockCityForMarch 联表字段（活跃 / 过期）
      await setupPool.query(
        `UPDATE accounts SET item_truce_city_id = $2, item_truce_until = now() + interval '1 hour' WHERE id = $1`,
        [accId, branchCity],
      );
      await setupPool.query(
        `INSERT INTO city_stratagem_effects (city_id, kind, param, until)
         VALUES ($1, 'ambush_all_sides', 0, now() + interval '120 seconds')`,
        [branchCity],
      );
      const c = await setupPool.connect();
      try {
        await c.query('BEGIN');
        const snap = await lockCityForMarch(c, accId, branchCity);
        assert.ok(snap);
        assert.ok(snap.itemTruceUntil, '活跃免战卡应被取回');
        assert.equal(snap.activeDecree?.kind, 'march', '洛阳行军政令应被取回');
        assert.ok(snap.ambushLeftSeconds !== null && snap.ambushLeftSeconds >= 100, '十面埋伏剩余秒数应被取回');
        assert.equal(snap.deployCount, 1, '野地驻守应计入 1 支在外部队');
        assert.equal(snap.techs.marching, 4);
        assert.equal(snap.techs.supply, 3);
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
      // 过期后全部应返回 null
      await setupPool.query(
        `UPDATE accounts SET item_truce_until = now() - interval '1 minute' WHERE id = $1`,
        [accId],
      );
      await setupPool.query(
        `UPDATE alliances SET decree_until = now() - interval '1 minute' WHERE id = $1`,
        [alId],
      );
      await setupPool.query(
        `UPDATE city_stratagem_effects SET until = now() - interval '1 minute' WHERE city_id = $1`,
        [branchCity],
      );
      const c2 = await setupPool.connect();
      try {
        await c2.query('BEGIN');
        const snap2 = await lockCityForMarch(c2, accId, branchCity);
        assert.ok(snap2);
        assert.equal(snap2.itemTruceUntil, null);
        assert.equal(snap2.activeDecree, null);
        assert.equal(snap2.ambushLeftSeconds, null);
        await c2.query('ROLLBACK');
      } finally {
        c2.release();
      }

      // 2) 验证 loadMarchErrorCity 无事务无行锁且计入 error_state_ms
      instrumentEvents(writePool, 'write', events);
      instrumentEvents(readPool, 'read', events);
      events.length = 0;
      buffer.drain();
      const view = await tracePerf('march', 'agent', () => loadMarchErrorCity(readPool, accId, mainCity));
      assert.ok(view);
      assert.equal(view.id, mainCity);
      assert.equal(events.filter((e) => e.pool === 'write').length, 0, 'loadMarchErrorCity 不得访问写池');
      assert.equal(
        events.some((e) => e.op === 'query' && /\b(BEGIN|COMMIT|FOR UPDATE)\b/i.test(e.sql ?? '')),
        false,
        'loadMarchErrorCity 不得开事务或加 FOR UPDATE 锁',
      );
      const perf = buffer.drain().find((r) => r.op === 'march');
      assert.ok(perf?.metrics.error_state_ms, 'loadMarchErrorCity 应记录 error_state_ms');

      // 3) 验证 MARCH 拒绝路径（INSUFFICIENT_TROOPS / DEPLOY_LIMIT / CARGO_OVER_CAPACITY）
      const frames: Array<{ ok: boolean; error?: { code?: string }; data?: { city?: { id: string; army: { militia: number } } } }> = [];
      const ctx = {
        pool: writePool,
        readPool,
        registry: {
          send: (_conn: unknown, frame: (typeof frames)[number]) => frames.push(frame),
          broadcast: () => 0,
        },
      } as unknown as HandlerContext;
      const conn = { accountId: accId, role: 'agent' } as never;

      const assertRejectedViaReadPool = async (payload: Record<string, unknown>, expectedCode: string, expectedCityId: string, expectedMilitia: number) => {
        events.length = 0;
        await handleMessage(ctx, conn, JSON.stringify(payload));
        const frame = frames.at(-1);
        assert.equal(frame?.ok, false, JSON.stringify(frame));
        assert.equal(frame?.error?.code, expectedCode, JSON.stringify(frame));
        assert.equal(frame?.data?.city?.id, expectedCityId);
        assert.equal(frame?.data?.city?.army.militia, expectedMilitia);

        const writeCheckouts = events.filter((e) => e.pool === 'write' && e.op === 'checkout').length;
        const firstWriteCheckoutIdx = events.findIndex((e) => e.pool === 'write' && e.op === 'checkout');
        const firstWriteReleaseIdx = events.findIndex((e) => e.pool === 'write' && e.op === 'release');
        const readQueriesWhileHoldingWrite = events
          .slice(firstWriteCheckoutIdx + 1, firstWriteReleaseIdx)
          .filter((e) => e.pool === 'read' && e.op === 'query');
        const readQueriesAfterWriteRelease = events
          .slice(firstWriteReleaseIdx + 1)
          .filter((e) => e.pool === 'read' && e.op === 'query');
        const writeBegins = events.filter((e) => e.pool === 'write' && e.op === 'query' && /^\s*BEGIN\b/i.test(e.sql ?? '')).length;
        const writeCommits = events.filter((e) => e.pool === 'write' && e.op === 'query' && /^\s*COMMIT\b/i.test(e.sql ?? '')).length;

        assert.equal(writeCheckouts, 1, `${expectedCode}: 写池只能借用 1 次，不能二次借用`);
        assert.equal(writeBegins, 1, `${expectedCode}: 写池只能开 1 次事务`);
        assert.equal(writeCommits, 0, `${expectedCode}: 拒绝路径不得二次 COMMIT`);
        assert.equal(readQueriesWhileHoldingWrite.length, 0, `${expectedCode}: 持有写连接期间不得回查只读池`);
        assert.ok(firstWriteReleaseIdx >= 0 && readQueriesAfterWriteRelease.length > 0, `${expectedCode}: 必须释放写连接后再走只读池回查`);
        assert.equal(
          readQueriesAfterWriteRelease.some((e) => /\b(BEGIN|COMMIT|FOR UPDATE)\b/i.test(e.sql ?? '')),
          false,
          `${expectedCode}: 只读池不得开事务或加锁`,
        );
      };

      // MARCH INSUFFICIENT_TROOPS
      await assertRejectedViaReadPool(
        { op: Op.MARCH, seq: 1, data: { cityId: mainCity, x: 53, y: 50, troops: { militia: 999 } } },
        'INSUFFICIENT_TROOPS', mainCity, 100,
      );
      // MARCH CARGO_OVER_CAPACITY
      await assertRejectedViaReadPool(
        { op: Op.MARCH, seq: 2, data: { cityId: mainCity, x: 52, y: 50, task: 'transport', troops: { militia: 1 }, cargo: { gold: 99999, wood: 0, food: 0, stone: 0, iron: 0 } } },
        'CARGO_OVER_CAPACITY', mainCity, 100,
      );
      // MARCH INSUFFICIENT_RESOURCES
      await assertRejectedViaReadPool(
        { op: Op.MARCH, seq: 20, data: { cityId: mainCity, x: 52, y: 50, task: 'transport', troops: { militia: 100 }, cargo: { gold: 5500, wood: 0, food: 0, stone: 0, iron: 0 } } },
        'INSUFFICIENT_RESOURCES', mainCity, 100,
      );
      // MARCH TERRITORY_LIMIT (mainCity gov=1, already owns 1 wild? give it 1 wild first)
      await setupPool.query(
        `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES (55, 50, 'plain', 'wilderness', 1, $1)`,
        [mainCity],
      );
      await assertRejectedViaReadPool(
        { op: Op.MARCH, seq: 3, data: { cityId: mainCity, x: 53, y: 50, task: 'occupy', troops: { militia: 1 } } },
        'TERRITORY_LIMIT', mainCity, 100,
      );
      // MARCH DEPLOY_LIMIT (gov=1, parade=1 → cap=5; add 4 active marches + 1 owned wild = 5)
      for (let i = 0; i < 4; i++) {
        await setupPool.query(
          `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at)
           VALUES ($1, $2, 53, 50, '{"militia":1}', 'plunder', 'marching', 'agent', now() + interval '1 hour')`,
          [accId, mainCity],
        );
      }
      await assertRejectedViaReadPool(
        { op: Op.MARCH, seq: 4, data: { cityId: mainCity, x: 53, y: 50, troops: { militia: 1 } } },
        'DEPLOY_LIMIT', mainCity, 100,
      );
      // SCOUT DEPLOY_LIMIT
      await assertRejectedViaReadPool(
        { op: Op.SCOUT, seq: 5, data: { cityId: mainCity, x: 53, y: 50, count: 1 } },
        'DEPLOY_LIMIT', mainCity, 100,
      );
      // SCOUT INSUFFICIENT_TROOPS (branchCity has 0 scouts)
      await assertRejectedViaReadPool(
        { op: Op.SCOUT, seq: 6, data: { cityId: branchCity, x: 53, y: 50, count: 1 } },
        'INSUFFICIENT_TROOPS', branchCity, 20,
      );
    } finally {
      setFogEnabledCache(null);
      await readPool.end();
      await writePool.end();
      await setupPool.end();
      await tmp.drop();
    }
  });
