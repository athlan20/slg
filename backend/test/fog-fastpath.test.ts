// AISLG-409：迷雾探索无新区块快路径与合批提交验证。
// 验证内容：
// 1) 已探索路线跳过主城 FOR UPDATE、跳过 fog_explored FOR UPDATE、非斥候跳过科技查询；
// 2) 持有主城行锁与 fog_explored 行锁时，已探索去程行军仍可在 50ms lock_timeout 内零阻塞完成；
// 3) 仍正常刷新路线视野带 fog_seen 快照并标记 fog_recorded_at，不改写 reached_at、不发重复简报；
// 4) 同账号多条已探索去程行军合批在单事务内提交；若批内某条行军本身被锁，回退逐条隔离不阻塞健康行军；
// 5) 未探索路线与未初始化账号仍走完整加锁路径并正常写入探索位图、简报与首探奖励。
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { setFogEnabledCache } from '../common/src/fog-config';
import { ensureFogState, loadSeenWindow, readFogBits } from '../common/src/fog-db';
import { recordMarchExploration, type ExplorationTrip } from '../common/src/fog-record';
import { isCellExplored } from '../common/src/fog';
import { processFogExplorationSlice, resetFogBackoff } from '../worker/src/fog-tick';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;

describe('AISLG-409 迷雾探索无新区块快路径与合批提交（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  let A: string;
  let cityA: string;
  const HOME = { x: 500, y: 500 };

  async function insertMarch(
    x: number,
    y: number,
    opts: { offsetSec?: number; troops?: Record<string, number>; purpose?: string } = {},
  ): Promise<string> {
    const offset = opts.offsetSec ?? 1;
    const res = await pool.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, started_at, arrive_at, resolved_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'arrived', 'player',
               now() - interval '30 seconds', now() - ($7::int || ' seconds')::interval, now() - ($7::int || ' seconds')::interval)
       RETURNING id`,
      [A, cityA, x, y, JSON.stringify(opts.troops ?? { militia: 10 }), opts.purpose ?? 'plunder', offset],
    );
    return res.rows[0].id as string;
  }

  async function ensureInitialized(): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await ensureFogState(client, A, new Date());
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  }

  before(async () => {
    setTimeScaleCache(1);
    setFogEnabledCache(true);
    tmp = await createTempDatabase(dbUrl as string, 'fog_fastpath');
    pool = new pg.Pool({ connectionString: tmp.url, max: 8 });
    await ensureSchema(pool);
    A = (await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [`fp-${Date.now()}`])).rows[0].id as string;
    cityA = (await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, x, y) VALUES ($1, '主城', 1000, 1000, 1000, $2, $3) RETURNING id`,
      [A, HOME.x, HOME.y],
    )).rows[0].id as string;
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES ($1, $2, 'plain', 'city', 1, $3)
       ON CONFLICT (x, y) DO UPDATE SET kind = 'city', owner_city_id = $3`,
      [HOME.x, HOME.y, cityA],
    );
    // 放一座在开局 30 格内的 NPC 城，用来校验快路径仍会刷新 fog_seen 快照
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, npc) VALUES (505, 500, 'plain', 'npc_city', 4, '{"stock":{}}'::jsonb)
       ON CONFLICT (x, y) DO UPDATE SET kind = 'npc_city', level = 4, npc = '{"stock":{}}'::jsonb`,
    );
  });

  beforeEach(async () => {
    await pool.query(`DELETE FROM events WHERE account_id = $1`, [A]);
    await pool.query(`DELETE FROM marches WHERE account_id = $1`, [A]);
    await pool.query(`DELETE FROM fog_explored WHERE account_id = $1`, [A]);
    await pool.query(`DELETE FROM fog_seen WHERE account_id = $1`, [A]);
    await pool.query(`DELETE FROM fog_first_explores`);
    resetFogBackoff();
  });

  after(async () => {
    resetFogBackoff();
    setFogEnabledCache(null);
    await pool?.end();
    await tmp?.drop();
  });

  test('已探索路线在主城与 fog_explored 被他人持锁时零阻塞完成，且刷新快照、不改写 reached_at', async () => {
    await ensureInitialized();
    // 把 reached_at 设为过去时间并删掉 505,500 的快照，验证快路径刷新快照但不碰 fog_explored
    await pool.query(`UPDATE fog_explored SET reached_at = '2026-01-01T00:00:00Z' WHERE account_id = $1`, [A]);
    await pool.query(`DELETE FROM fog_seen WHERE account_id = $1 AND x = 505 AND y = 500`, [A]);

    const m1 = await insertMarch(505, 500, { offsetSec: 3 });
    const m2 = await insertMarch(506, 500, { offsetSec: 2 });
    const m3 = await insertMarch(504, 500, { offsetSec: 1 });

    // 另一连接同时锁住主城与 fog_explored 行
    const locker = await pool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query(`SELECT id FROM cities WHERE id = $1 FOR UPDATE`, [cityA]);
      await locker.query(`SELECT account_id FROM fog_explored WHERE account_id = $1 FOR UPDATE`, [A]);

      // 1) Worker 切片批处理（50ms lock_timeout）：若走旧锁主城路径必然超时失败
      const slice = await processFogExplorationSlice(pool, {
        budgetMs: 500,
        outboundLimit: 10,
        returnLimit: 0,
        lockTimeoutMs: 50,
      });
      assert.equal(slice.outboundRecorded, 3, '三条已探索去程行军应在持主城锁下全部合批完成');
      assert.equal(slice.outboundFailed, 0);

      // 2) 直接调用 recordMarchExploration（如 RECALL_MARCH）：同样零阻塞
      const txClient = await pool.connect();
      try {
        await txClient.query('BEGIN');
        await txClient.query(`SET LOCAL lock_timeout = '50ms'`);
        const trip: ExplorationTrip = {
          marchId: randomUUID(),
          accountId: A,
          fromCityId: cityA,
          homeX: HOME.x,
          homeY: HOME.y,
          targetX: 505,
          targetY: 500,
          troops: { militia: 10 },
        };
        const res = await recordMarchExploration(txClient, trip, 1, new Date());
        await txClient.query('COMMIT');
        assert.equal(res.freshChunks, 0);
        assert.equal(res.eventId, null);
      } finally {
        txClient.release();
      }
      await locker.query('COMMIT');
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      locker.release();
    }

    // 校验 fog_recorded_at 已标、fog_seen 已刷新、reached_at 未改写、无探索简报
    const rec = await pool.query(`SELECT count(*)::int AS n FROM marches WHERE id = ANY($1::uuid[]) AND fog_recorded_at IS NOT NULL`, [[m1, m2, m3]]);
    assert.equal(rec.rows[0].n, 3);
    const seen = await loadSeenWindow(pool, A, 505, 500, 1, 1);
    assert.equal(seen.get('505,500')?.kind, 'npc_city', '快路径仍须刷新视野带快照');
    const reached = await pool.query(`SELECT reached_at FROM fog_explored WHERE account_id = $1`, [A]);
    assert.equal((reached.rows[0].reached_at as Date).toISOString(), '2026-01-01T00:00:00.000Z');
    const reports = await pool.query(`SELECT count(*)::int AS n FROM events WHERE account_id = $1 AND type = 'exploration_report'`, [A]);
    assert.equal(reports.rows[0].n, 0);
  });

  test('快路径批内某条行军被锁时回退逐条隔离，不阻塞同批健康行军', async () => {
    await ensureInitialized();
    const blocked = await insertMarch(505, 500, { offsetSec: 3 });
    const ok1 = await insertMarch(506, 500, { offsetSec: 2 });
    const ok2 = await insertMarch(507, 500, { offsetSec: 1 });

    const locker = await pool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query(`SELECT id FROM marches WHERE id = $1 FOR UPDATE`, [blocked]);

      const slice = await processFogExplorationSlice(pool, {
        budgetMs: 500,
        outboundLimit: 10,
        returnLimit: 0,
        lockTimeoutMs: 40,
      });
      assert.equal(slice.outboundFailed, 1);
      assert.equal(slice.errorCounts.lock_timeout, 1);
      assert.equal(slice.outboundRecorded, 2);

      const done = await pool.query(`SELECT id FROM marches WHERE id = ANY($1::uuid[]) AND fog_recorded_at IS NOT NULL`, [[ok1, ok2]]);
      assert.equal(done.rowCount, 2);
      await locker.query('COMMIT');
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      locker.release();
    }
  });

  test('同批混合已探索与未探索去程行军：未探索走完整路径写位图和简报，后续已探索继续走快路径', async () => {
    await ensureInitialized();
    const farX = 580;
    const farY = 500;
    await pool.query(
      `INSERT INTO famous_cities (name, x, y) VALUES ('快路径测试名城', $1, $2)
       ON CONFLICT (name) DO UPDATE SET x = EXCLUDED.x, y = EXCLUDED.y`,
      [farX, farY],
    );
    const mNear1 = await insertMarch(505, 500, { offsetSec: 4 });
    const mNear2 = await insertMarch(506, 500, { offsetSec: 3 });
    const mFar = await insertMarch(farX, farY, { offsetSec: 2 });
    const mNearAfter = await insertMarch(farX, farY, { offsetSec: 1 });

    const slice = await processFogExplorationSlice(pool, {
      budgetMs: 1000,
      outboundLimit: 10,
      returnLimit: 0,
    });
    assert.equal(slice.outboundRecorded, 4);
    assert.equal(slice.outboundFailed, 0);

    const bits = await readFogBits(pool, A);
    assert.ok(bits && isCellExplored(bits, farX, farY), '远方名城区块应已探索');
    const reports = await pool.query(`SELECT build_id FROM events WHERE account_id = $1 AND type = 'exploration_report'`, [A]);
    assert.equal(reports.rowCount, 1);
    assert.equal(reports.rows[0].build_id, mFar, '只有真正探索新区块的远行产出简报');
    const firsts = await pool.query(`SELECT count(*)::int AS n FROM fog_first_explores WHERE target_key = 'famous:快路径测试名城'`);
    assert.equal(firsts.rows[0].n, 1, '名城首探奖励正常触发一次');

    const allMarked = await pool.query(
      `SELECT count(*)::int AS n FROM marches WHERE id = ANY($1::uuid[]) AND fog_recorded_at IS NOT NULL`,
      [[mNear1, mNear2, mFar, mNearAfter]],
    );
    assert.equal(allMarked.rows[0].n, 4);
  });

  test('非斥候已探索快路径合批：20 队仅发起 1 次事务提交且跳过 tech/ownVision 查询', async () => {
    await ensureInitialized();
    for (let i = 0; i < 20; i += 1) {
      await insertMarch(501 + (i % 5), 500 + Math.floor(i / 5), { offsetSec: 20 - i });
    }
    let commits = 0;
    let techQueries = 0;
    let cityLockQueries = 0;
    const origConnect = pool.connect.bind(pool);
    const wrappedPool = Object.create(pool) as pg.Pool;
    wrappedPool.query = pool.query.bind(pool);
    wrappedPool.connect = (async () => {
      const client = await origConnect();
      const origQuery = client.query.bind(client);
      client.query = ((sql: unknown, ...rest: unknown[]) => {
        if (typeof sql === 'string') {
          if (/^\s*COMMIT\b/i.test(sql)) commits += 1;
          if (/FROM\s+techs\b/i.test(sql)) techQueries += 1;
          if (/FROM\s+cities\b.*FOR\s+UPDATE/is.test(sql)) cityLockQueries += 1;
        }
        return (origQuery as (...args: unknown[]) => unknown)(sql, ...rest);
      }) as typeof client.query;
      return client;
    }) as typeof pool.connect;

    const slice = await processFogExplorationSlice(wrappedPool, {
      budgetMs: 1000,
      outboundLimit: 20,
      returnLimit: 0,
    });
    assert.equal(slice.outboundRecorded, 20);
    assert.equal(commits, 1, '20 队同账号已探索行军应合并为 1 次 COMMIT');
    assert.equal(techQueries, 0, '非斥候行军不应查询科技表');
    assert.equal(cityLockQueries, 0, '已探索行军不应锁主城');
  });
});
