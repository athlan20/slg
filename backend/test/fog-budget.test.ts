// AISLG-374：迷雾探索分片、预算停止、返程限批、慢单笔区分、失败退避、重启恢复与吞吐验证。
// 需要真实 PostgreSQL：设置 TEST_DATABASE_URL（一次性临时库，别指向开发库），否则 DB 用例跳过。
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { setFogEnabledCache } from '../common/src/fog-config';
import { readFogBits } from '../common/src/fog-db';
import { isCellExplored } from '../common/src/fog';
import {
  DEFAULT_FOG_OPTIONS,
  FogBackoffMap,
  classifyFogError,
  processFogExplorationSlice,
  resetFogBackoff,
} from '../worker/src/fog-tick';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;

function percentile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)];
}

describe('AISLG-374 迷雾退避表与错误分类（无需数据库）', () => {
  test('classifyFogError 映射常见 PostgreSQL 错误码', () => {
    assert.equal(classifyFogError({ code: '55P03' }), 'lock_timeout');
    assert.equal(classifyFogError({ code: '40P01' }), 'deadlock');
    assert.equal(classifyFogError({ code: '57014' }), 'statement_timeout');
    assert.equal(classifyFogError({ code: '22P02' }), 'db_error');
    assert.equal(classifyFogError(new Error('boom')), 'db_error');
  });

  test('FogBackoffMap 指数退避、封顶、成功清理与容量上限', () => {
    const map = new FogBackoffMap(2);
    assert.equal(map.recordFailure('m1', 1000, 5000, 12000), 5000);
    assert.equal(map.recordFailure('m1', 6000, 5000, 12000), 10000);
    assert.equal(map.recordFailure('m1', 16000, 5000, 12000), 12000);
    assert.deepEqual(map.deferredIds(20000), ['m1']);
    assert.deepEqual(map.deferredIds(28000), []);

    map.recordFailure('m2', 20000, 5000, 12000);
    map.recordFailure('m3', 20001, 5000, 12000);
    assert.equal(map.size, 2);

    map.recordSuccess('m2');
    assert.equal(map.size, 1);
    map.clear();
    assert.equal(map.size, 0);
  });
});

describe('AISLG-374 迷雾探索分片与积压验收（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  let A: string;
  let cityA: string;
  const tag = `fog-budget-${Date.now()}`;
  const HOME = { x: 500, y: 500 };

  async function clearMarches(): Promise<void> {
    await pool.query(`DELETE FROM events WHERE account_id = $1`, [A]);
    await pool.query(`DELETE FROM marches WHERE account_id = $1`, [A]);
    await pool.query(`DELETE FROM fog_explored WHERE account_id = $1`, [A]);
    await pool.query(`DELETE FROM fog_seen WHERE account_id = $1`, [A]);
    await pool.query(`DELETE FROM fog_first_explores`);
    resetFogBackoff();
  }

  async function insertMarch(
    x: number,
    y: number,
    purpose: string,
    opts: { offsetSec?: number; startedOffsetSec?: number; arriveOffsetSec?: number; status?: string } = {},
  ): Promise<string> {
    const offset = opts.offsetSec ?? 1;
    const startedOffset = opts.startedOffsetSec ?? 30;
    const arriveOffset = opts.arriveOffsetSec ?? offset;
    const res = await pool.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, started_at, arrive_at, resolved_at)
       VALUES ($1, $2, $3, $4, '{"militia": 10}'::jsonb, $5, $6, 'player',
               now() - ($7::int || ' seconds')::interval,
               now() - ($8::int || ' seconds')::interval,
               now() - ($9::int || ' seconds')::interval)
       RETURNING id`,
      [A, cityA, x, y, purpose, opts.status ?? (purpose === 'return' ? 'returned' : 'arrived'), startedOffset, arriveOffset, offset],
    );
    return res.rows[0].id as string;
  }

  before(async () => {
    setTimeScaleCache(1);
    setFogEnabledCache(false);
    tmp = await createTempDatabase(dbUrl as string, 'fog_budget');
    pool = new pg.Pool({ connectionString: tmp.url, max: 6 });
    await ensureSchema(pool);
    A = (await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [`${tag}-a`])).rows[0].id as string;
    cityA = (await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, x, y) VALUES ($1, 'A主城', 1000, 1000, 1000, $2, $3) RETURNING id`,
      [A, HOME.x, HOME.y],
    )).rows[0].id as string;
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES ($1, $2, 'plain', 'city', 1, $3)
       ON CONFLICT (x, y) DO NOTHING`,
      [HOME.x, HOME.y, cityA],
    );
  });

  beforeEach(async () => {
    await clearMarches();
  });

  after(async () => {
    resetFogBackoff();
    setFogEnabledCache(null);
    await pool?.end();
    await tmp?.drop();
  });

  test('超过 200 条积压 + 持续新增 + 返程限批：可消化、不漏记、不重复、返程无简报并输出耗时与吞吐', async () => {
    const initialOutbound = 210;
    const initialReturn = 120;
    for (let i = 0; i < initialOutbound; i += 1) {
      await insertMarch(HOME.x + 1 + (i % 180), HOME.y + Math.floor(i / 180), 'plunder', { offsetSec: initialOutbound - i + 10 });
    }
    for (let i = 0; i < initialReturn; i += 1) {
      await insertMarch(HOME.x + 200 + (i % 50), HOME.y + 50, 'return', { offsetSec: initialReturn - i + 10 });
    }

    const roundMs: number[] = [];
    let totalRecorded = 0;
    let totalReturn = 0;
    let extraInserted = 0;
    let rounds = 0;
    let sawBoundedReturn = false;
    let sawBoundedOutbound = false;

    const wallStart = performance.now();
    while (rounds < 60) {
      rounds += 1;
      const slice = await processFogExplorationSlice(pool, {
        budgetMs: DEFAULT_FOG_OPTIONS.budgetMs,
        outboundLimit: DEFAULT_FOG_OPTIONS.outboundLimit,
        returnLimit: DEFAULT_FOG_OPTIONS.returnLimit,
        backlogProbeMs: 0,
      });
      roundMs.push(slice.elapsedMs);
      totalRecorded += slice.outboundRecorded;
      totalReturn += slice.returnBackfilled;
      if (slice.returnBackfilled > 0) {
        assert.ok(slice.returnBackfilled <= DEFAULT_FOG_OPTIONS.returnLimit, '返程补标必须受条数上限约束');
        sawBoundedReturn = true;
      }
      if (slice.outboundAttempted > 0) {
        assert.ok(slice.outboundAttempted <= DEFAULT_FOG_OPTIONS.outboundLimit, '去程领取必须受条数上限约束');
        sawBoundedOutbound = true;
      }

      // 前 3 轮模拟持续新增去程与返程
      if (rounds <= 3) {
        for (let j = 0; j < 5; j += 1) {
          await insertMarch(HOME.x + 20 + extraInserted, HOME.y + 10, 'plunder', { offsetSec: 1 });
          await insertMarch(HOME.x + 250 + extraInserted, HOME.y + 60, 'return', { offsetSec: 1 });
          extraInserted += 1;
        }
      }

      if (slice.backlog && slice.backlog.pendingOutbound === 0 && slice.backlog.pendingReturn === 0 && rounds > 3) {
        break;
      }
    }
    const wallSec = Math.max(0.001, (performance.now() - wallStart) / 1000);
    const totalOutboundExpected = initialOutbound + extraInserted;
    const totalReturnExpected = initialReturn + extraInserted;

    assert.ok(sawBoundedReturn);
    assert.ok(sawBoundedOutbound);
    assert.equal(totalRecorded, totalOutboundExpected, '所有去程必须被记录且不漏不重');
    assert.equal(totalReturn, totalReturnExpected, '所有返程必须被补标');

    const leftRes = await pool.query(`SELECT count(*)::int AS n FROM marches WHERE account_id = $1 AND fog_recorded_at IS NULL`, [A]);
    assert.equal(leftRes.rows[0].n, 0, '积压全部消化');

    // 校验返程不生成简报、去程简报无重复 build_id
    const dupRes = await pool.query(
      `SELECT build_id, count(*)::int AS n FROM events
       WHERE account_id = $1 AND type = 'exploration_report'
       GROUP BY build_id HAVING count(*) > 1`,
      [A],
    );
    assert.equal(dupRes.rowCount, 0, 'exploration_report 不得重复');
    const returnReportRes = await pool.query(
      `SELECT count(*)::int AS n FROM events e
       JOIN marches m ON m.id = e.build_id
       WHERE e.account_id = $1 AND e.type = 'exploration_report' AND m.purpose = 'return'`,
      [A],
    );
    assert.equal(returnReportRes.rows[0].n, 0, '返程不得生成探索简报');

    const p95 = percentile(roundMs, 0.95);
    const max = Math.max(...roundMs);
    const throughput = (totalRecorded + totalReturn) / wallSec;
    console.log(
      `[fog-budget bench] rounds=${rounds} outbound=${totalRecorded} return=${totalReturn}` +
        ` p95_ms=${p95.toFixed(2)} max_ms=${max.toFixed(2)} throughput=${throughput.toFixed(1)}/s`,
    );
    assert.ok(p95 < 1000, `单轮 P95 应远低于 1 秒，实际 ${p95}`);
  });

  test('超预算后停止领取下一条任务', async () => {
    for (let i = 0; i < 10; i += 1) {
      await insertMarch(HOME.x + 40 + i, HOME.y, 'plunder', { offsetSec: 20 - i });
    }
    let clock = 0;
    const slice = await processFogExplorationSlice(pool, {
      budgetMs: 50,
      outboundLimit: 10,
      returnLimit: 0,
      perfNow: () => {
        // 每次查询推进 30ms，第 1 条完成后达到预算，立即停止领取后续
        const current = clock;
        clock += 30;
        return current;
      },
    });
    assert.equal(slice.budgetExceeded, true);
    assert.equal(slice.stopReason, 'budget');
    assert.ok(slice.outboundAttempted < 10, `超预算后不得领完 10 条，实际=${slice.outboundAttempted}`);
  });

  test('锁争用失败退避不阻塞后续记录；区分慢单笔；重启后恢复不丢不重', async () => {
    const blockedId = await insertMarch(HOME.x + 70, HOME.y, 'plunder', { offsetSec: 30 });
    const healthy1 = await insertMarch(HOME.x + 71, HOME.y, 'plunder', { offsetSec: 20 });
    const healthy2 = await insertMarch(HOME.x + 72, HOME.y, 'plunder', { offsetSec: 10 });

    const locker = await pool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query(`SELECT id FROM marches WHERE id = $1 FOR UPDATE`, [blockedId]);

      const now = 1_000_000;
      const slice1 = await processFogExplorationSlice(pool, {
        budgetMs: 500,
        outboundLimit: 10,
        lockTimeoutMs: 50,
        slowItemMs: 40,
        retryBaseMs: 10_000,
        nowMs: () => now,
      });
      assert.equal(slice1.outboundFailed, 1);
      assert.equal(slice1.errorCounts.lock_timeout, 1);
      assert.ok(slice1.slowItems >= 1, '超过 slowItemMs 的单笔应记为慢单笔');
      assert.equal(slice1.outboundRecorded, 2, '队首坏记录不得阻塞后续健康记录');

      const healthyRows = await pool.query(
        `SELECT id, fog_recorded_at FROM marches WHERE id = ANY($1::uuid[])`,
        [[healthy1, healthy2]],
      );
      assert.ok(healthyRows.rows.every((r: { fog_recorded_at: Date | null }) => r.fog_recorded_at !== null));

      // 退避窗口内再次执行，跳过 blockedId
      const slice2 = await processFogExplorationSlice(pool, {
        budgetMs: 500,
        outboundLimit: 10,
        nowMs: () => now + 2_000,
      });
      assert.equal(slice2.retryDeferred, 1);
      assert.equal(slice2.outboundFailed, 0);

      await locker.query('COMMIT');
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      locker.release();
    }

    // 模拟 Worker 重启（清空内存退避表）
    resetFogBackoff();
    const slice3 = await processFogExplorationSlice(pool, {
      budgetMs: 500,
      outboundLimit: 10,
      backlogProbeMs: 0,
    });
    assert.equal(slice3.outboundRecorded, 1);
    assert.equal(slice3.outboundFailed, 0);
    const check = await pool.query(`SELECT fog_recorded_at FROM marches WHERE id = $1`, [blockedId]);
    assert.ok(check.rows[0].fog_recorded_at);
  });

  test('召回路线只探索已走区间，首探奖励规则不变', async () => {
    setFogEnabledCache(true);
    try {
      const famousX = 560;
      const famousY = 500;
      await pool.query(
        `INSERT INTO famous_cities (name, x, y)
         VALUES ('分片测试名城', $1, $2)
         ON CONFLICT (name) DO UPDATE SET x = EXCLUDED.x, y = EXCLUDED.y`,
        [famousX, famousY],
      );
      // 召回：走了一半（目标在 700,500，只走 0.1）
      await insertMarch(700, 500, 'plunder', {
        startedOffsetSec: 100,
        arriveOffsetSec: 0,
        offsetSec: 90,
        status: 'recalled',
      });
      // 去程到达名城触发首探
      await insertMarch(famousX, famousY, 'plunder', { offsetSec: 2 });
      // 返程不应触发首探
      await insertMarch(famousX, famousY, 'return', { offsetSec: 1 });

      await processFogExplorationSlice(pool, { budgetMs: 500, outboundLimit: 10, returnLimit: 10 });
      const bits = await readFogBits(pool, A);
      assert.ok(bits);
      assert.equal(isCellExplored(bits, 520, 500), true, '召回已走段应已探索');
      assert.equal(isCellExplored(bits, 700, 500), false, '召回未走到的目标点应仍为迷雾');
      const firstRes = await pool.query(
        `SELECT count(*)::int AS n FROM fog_first_explores WHERE target_key = 'famous:分片测试名城'`,
      );
      assert.equal(firstRes.rows[0].n, 1, '名城首探仅触发一次');
    } finally {
      setFogEnabledCache(false);
    }
  });
});
