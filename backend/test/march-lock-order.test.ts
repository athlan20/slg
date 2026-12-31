import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { ensureSchema, NOTIFY_CHANNEL } from '../common/src/db';
import { buffer } from '../common/src/perf';
import { startBatchSampling } from '../worker/src/batch-locks';
import { processDueMarches } from '../worker/src/world-tick';
import { resolveRallyVsPlayerBranch } from '../worker/src/rally-battle-city';
import { resolveOneSiege } from '../worker/src/faction-siege-battle';
import { createTempDatabase } from './season-test-db';
import type { RallyMemberRow, RallyRow } from '../common/src/alliance-rally-db';
import type { FactionSiegeRow } from '../common/src/faction-siege-db';

async function waitForBlocker(conn: pg.PoolClient, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await conn.query(
      `SELECT 1 FROM pg_stat_activity
       WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
    );
    if (res.rowCount) return;
    await delay(10);
  }
  assert.fail(`${label}: 未观测到 pg_blocking_pids 等待关系`);
}

test('AISLG-375 march-batch 诊断能定位等待阶段与冲突资源类别，失败回滚且提交后发通知',
  { skip: !process.env.TEST_DATABASE_URL }, async () => {
    const db = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'aislg375_diag');
    const pool = new pg.Pool({ connectionString: db.url, statement_timeout: 8000 });
    const api = await pool.connect();
    const listener = new pg.Client({ connectionString: db.url });
    const sampler = startBatchSampling({ connectionString: db.url, intervalMs: 25 });
    const receivedNotifies: string[] = [];
    try {
      await ensureSchema(pool);
      await listener.connect();
      listener.on('notification', (msg) => {
        if (msg.payload) receivedNotifies.push(msg.payload);
      });
      await listener.query(`LISTEN ${NOTIFY_CHANNEL}`);

      const accRes = await pool.query(
        `WITH a AS (INSERT INTO accounts(username, password_hash) VALUES ('diag_a', 'x') RETURNING id)
         INSERT INTO cities(account_id, name, x, y, gold, wood, food)
         SELECT id, 'city_a', 10, 10, 1000, 1000, 1000 FROM a RETURNING id, account_id`,
      );
      const bRes = await pool.query(
        `WITH b AS (INSERT INTO accounts(username, password_hash) VALUES ('diag_b', 'x') RETURNING id)
         INSERT INTO cities(account_id, name, x, y, gold, wood, food)
         SELECT id, 'city_b', 12, 10, 1000, 1000, 1000 FROM b RETURNING id, account_id`,
      );
      const a = accRes.rows[0];
      const b = bRes.rows[0];
      await pool.query(
        `INSERT INTO world_tiles(x, y, terrain, kind, level, owner_city_id)
         VALUES (11, 10, 'plain', 'wilderness', 1, $1)`,
        [b.id],
      );
      await pool.query(
        `INSERT INTO marches(account_id, from_city_id, x, y, troops, purpose, status, initiator, started_at, arrive_at)
         VALUES ($1, $2, 11, 10, '{"scout":1}', 'scout', 'marching', 'player', now()-interval '3s', now()-interval '2s')`,
        [a.account_id, a.id],
      );
      await pool.query(
        `INSERT INTO marches(account_id, from_city_id, x, y, troops, purpose, status, initiator, started_at, arrive_at, cargo)
         VALUES ($1, $2, 12, 10, '{"militia":2}', 'return', 'marching', 'player', now()-interval '2s', now()-interval '1s', '{"wood":5}')`,
        [b.account_id, b.id],
      );

      // 1) 失败回滚验证：禁止写入 returned 状态，确认整批回滚且无通知发出
      await pool.query(`ALTER TABLE marches ADD CONSTRAINT fail_return CHECK (status <> 'returned')`);
      await assert.rejects(processDueMarches(pool), { code: '23514' });
      assert.equal(receivedNotifies.length, 0, '回滚批次不得发出通知');
      assert.equal((await pool.query(`SELECT id FROM marches WHERE status = 'marching'`)).rowCount, 2);
      assert.equal((await pool.query(`SELECT id FROM events WHERE type = 'march_completed'`)).rowCount, 0);
      await pool.query(`ALTER TABLE marches DROP CONSTRAINT fail_return`);

      // 清空缓冲后做锁等待采样验证
      buffer.drain();

      // 2) 双连接竞争：API 持有 B 城行锁，Worker 在 prelock 阶段阻塞，释放后成功提交并发送通知
      await api.query('BEGIN');
      await api.query(`SELECT id FROM cities WHERE id = $1 FOR UPDATE`, [b.id]);
      const batchPromise = processDueMarches(pool);
      try {
        await waitForBlocker(api, 'Worker 应阻塞在 prelock');
        await delay(180);
        assert.equal(receivedNotifies.length, 0, '提交前不得发出通知');
      } finally {
        await api.query('ROLLBACK');
      }
      const resolved = await batchPromise;
      assert.equal(resolved, 2);
      await delay(50);
      assert.ok(receivedNotifies.length >= 2, '提交后应发出行军完成通知');

      const rows = buffer.drain();
      const batchRow = rows.find((r) => r.op === 'march_batch' && r.outcome === 'ok');
      assert.ok(batchRow, '应记录 march_batch 观测');
      assert.ok((batchRow.metrics.sampled_lock_ms?.max ?? 0) > 0, '应采集到 sampled_lock_ms');
      assert.ok((batchRow.metrics.wait_stage_ms_prelock?.max ?? 0) > 0, '应定位等待阶段 wait_stage_ms_prelock');
      assert.ok((batchRow.metrics.wait_ms_transaction?.max ?? 0) > 0, '应定位冲突资源类别 wait_ms_transaction');

      const state = (await pool.query(
        `SELECT wood, (SELECT count FROM city_army WHERE city_id = $1 AND troop = 'militia') AS militia,
                (SELECT count(*)::int FROM marches WHERE status = 'returned') AS returned,
                (SELECT count(*)::int FROM events WHERE type = 'march_completed') AS events
         FROM cities WHERE id = $1`,
        [b.id],
      )).rows[0];
      assert.deepEqual(state, { wood: 1005, militia: 2, returned: 1, events: 2 });
    } finally {
      sampler.stop();
      await listener.end().catch(() => undefined);
      api.release(true);
      await pool.end();
      await db.drop();
    }
  });

test('AISLG-375 集结攻城（world_tiles→cities）与持城并发不死锁',
  { skip: !process.env.TEST_DATABASE_URL }, async () => {
    const db = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'aislg375_rally');
    const pool = new pg.Pool({ connectionString: db.url, statement_timeout: 8000 });
    const c1 = await pool.connect();
    const c2 = await pool.connect();
    try {
      await ensureSchema(pool);
      const atkAcc = (await pool.query(`INSERT INTO accounts(username, password_hash) VALUES ('rally_atk', 'x') RETURNING id`)).rows[0].id;
      const defAcc = (await pool.query(`INSERT INTO accounts(username, password_hash) VALUES ('rally_def', 'x') RETURNING id`)).rows[0].id;
      const atkCity = (await pool.query(
        `INSERT INTO cities(account_id, name, x, y, gold, wood, food) VALUES ($1, 'atk_main', 20, 20, 1000, 1000, 1000) RETURNING id`,
        [atkAcc],
      )).rows[0].id;
      const defMain = (await pool.query(
        `INSERT INTO cities(account_id, name, x, y, gold, wood, food, created_at) VALUES ($1, 'def_main', 21, 20, 1000, 1000, 1000, now()-interval '1 hour') RETURNING id`,
        [defAcc],
      )).rows[0].id;
      const defBranch = (await pool.query(
        `INSERT INTO cities(account_id, name, x, y, gold, wood, food, durability) VALUES ($1, 'def_branch', 22, 20, 1000, 1000, 1000, 100) RETURNING id`,
        [defAcc],
      )).rows[0].id;
      await pool.query(
        `INSERT INTO world_tiles(x, y, terrain, kind, level, owner_city_id) VALUES (22, 20, 'plain', 'city', 1, $1)`,
        [defBranch],
      );
      const allianceId = (await pool.query(
        `INSERT INTO alliances(name, leader_id) VALUES ('TEST', $1) RETURNING id`,
        [atkAcc],
      )).rows[0].id;
      const rally = (await pool.query(
        `INSERT INTO alliance_rallies(alliance_id, creator_id, rally_city_id, x, y, target_kind, target_city_id, target_name, task, status, expires_at, arrive_at)
         VALUES ($1, $2, $3, 22, 20, 'player_branch', NULL, 'def_branch', 'plunder', 'marching', now()+interval '1 hour', now())
         RETURNING *`,
        [allianceId, atkAcc, atkCity],
      )).rows[0] as RallyRow;
      const member = (await pool.query(
        `INSERT INTO alliance_rally_members(rally_id, account_id, from_city_id, from_x, from_y, troops, status, initiator)
         VALUES ($1, $2, $3, 20, 20, '{"militia":10}', 'arrived', 'player')
         RETURNING *`,
        [rally.id, atkAcc, atkCity],
      )).rows[0] as RallyMemberRow;

      // c1 按标准锁序（cities → world_tiles）先锁目标城，再等目标地块
      await c1.query('BEGIN');
      await c1.query(`SELECT id FROM cities WHERE id = $1 FOR UPDATE`, [defBranch]);
      // c2 执行 resolveRallyVsPlayerBranch（target_city_id 为空时旧版先锁 world_tiles 再锁 cities）
      await c2.query('BEGIN');
      const rallyPromise = resolveRallyVsPlayerBranch(c2, rally, [member], new Date(), []);
      try {
        await waitForBlocker(c1, '集结结算应等待目标城锁');
        await c1.query(`SELECT * FROM world_tiles WHERE x = 22 AND y = 20 FOR UPDATE`);
      } finally {
        await c1.query('ROLLBACK').catch(() => undefined);
      }
      await rallyPromise;
      await c2.query('COMMIT');
      assert.ok(defMain);
    } finally {
      c1.release(true);
      c2.release(true);
      await pool.end();
      await db.drop();
    }
  });

test('AISLG-375 势力围攻吞城（branch→tile→mainCity）与持主城并发不死锁',
  { skip: !process.env.TEST_DATABASE_URL }, async () => {
    const db = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'aislg375_siege');
    const pool = new pg.Pool({ connectionString: db.url, statement_timeout: 8000 });
    const c1 = await pool.connect();
    const c2 = await pool.connect();
    try {
      await ensureSchema(pool);
      const defAcc = (await pool.query(`INSERT INTO accounts(username, password_hash, newbie_until) VALUES ('siege_def', 'x', now()-interval '1 day') RETURNING id`)).rows[0].id;
      const defMain = (await pool.query(
        `INSERT INTO cities(account_id, name, x, y, gold, wood, food, created_at) VALUES ($1, 's_main', 30, 30, 1000, 1000, 1000, now()-interval '1 hour') RETURNING id`,
        [defAcc],
      )).rows[0].id;
      const defBranch = (await pool.query(
        `INSERT INTO cities(account_id, name, x, y, gold, wood, food, durability, durability_settled_at) VALUES ($1, 's_branch', 31, 30, 1000, 1000, 1000, 10, now()) RETURNING id`,
        [defAcc],
      )).rows[0].id;
      await pool.query(
        `INSERT INTO world_tiles(x, y, terrain, kind, level, owner_city_id) VALUES (31, 30, 'plain', 'city', 1, $1)`,
        [defBranch],
      );
      await pool.query(`INSERT INTO city_army(city_id, troop, count) VALUES ($1, 'militia', 5)`, [defBranch]);
      await pool.query(
        `INSERT INTO world_tiles(x, y, terrain, kind, level, owner_city_id) VALUES (32, 30, 'plain', 'wilderness', 1, $1)`,
        [defBranch],
      );
      await pool.query(`INSERT INTO tile_army(x, y, troop, count) VALUES (32, 30, 'militia', 3)`);
      const siege = (await pool.query(
        `INSERT INTO faction_sieges(faction, city_id, account_id, x, y, level, army, power, arrive_at)
         VALUES ('wei', $1, $2, 31, 30, 1, '{"militia":200}', 500, now())
         RETURNING *`,
        [defBranch, defAcc],
      )).rows[0] as FactionSiegeRow;

      // c1 按标准锁序先锁守方主城 FOR UPDATE
      await c1.query('BEGIN');
      await c1.query(`SELECT id FROM cities WHERE id = $1 FOR UPDATE`, [defMain]);
      // c2 执行围攻吞城：旧版只锁 defBranch → tile，吞城时 troopsEnterCity(defMain) 需要 KEY SHARE 锁主城
      await c2.query('BEGIN');
      const siegePromise = resolveOneSiege(
        c2, siege, { now: new Date(), epochStart: new Date(Date.now() - 86400_000 * 30) }, [], [],
      );
      try {
        await waitForBlocker(c1, '围攻吞城应等待守方主城锁', 2000);
        await c1.query(`SELECT * FROM world_tiles WHERE x = 31 AND y = 30 FOR UPDATE`);
      } finally {
        await c1.query('ROLLBACK').catch(() => undefined);
      }
      const outcome = await siegePromise;
      await c2.query('COMMIT');
      assert.equal(outcome, 'swallowed');
    } finally {
      c1.release(true);
      c2.release(true);
      await pool.end();
      await db.drop();
    }
  });
