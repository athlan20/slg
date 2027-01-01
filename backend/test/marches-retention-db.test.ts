// AISLG-394：历史终态 marches 分批留存清理与部分索引验证（需 TEST_DATABASE_URL 临时库）。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { pruneExpiredReportsAndEvents } from '../common/src/retention-db';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;
const indexSqlPath = resolve(__dirname, '../scripts/retention-indexes.sql');

describe('marches 终态历史清理与部分索引（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  let accountId: string;
  let cityId: string;

  async function seedMarch(opts: {
    status: string;
    resolvedDaysAgo: number | null;
    fogRecorded: boolean;
    arriveDaysAgo?: number;
  }): Promise<string> {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at, resolved_at, fog_recorded_at)
       VALUES (
         $1, $2, 10, 10, '{"militia":1}'::jsonb, 'plunder', $3, 'player',
         now() - make_interval(days => $4),
         CASE WHEN $5::int IS NULL THEN NULL ELSE now() - make_interval(days => $5::int) END,
         CASE WHEN $6 THEN now() ELSE NULL END
       )
       RETURNING id`,
      [accountId, cityId, opts.status, opts.arriveDaysAgo ?? 8, opts.resolvedDaysAgo, opts.fogRecorded],
    );
    return res.rows[0].id;
  }

  before(async () => {
    tmp = await createTempDatabase(dbUrl as string, 'marches_retention');
    pool = new pg.Pool({ connectionString: tmp.url, max: 2 });
    await ensureSchema(pool);
    accountId = (await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ('march-ret', 'x') RETURNING id`)).rows[0].id;
    cityId = (await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, x, y) VALUES ($1, 'C1', 0, 0, 0, 1, 1) RETURNING id`,
      [accountId],
    )).rows[0].id;
  });

  after(async () => {
    await pool?.end();
    await tmp?.drop();
  });

  test('只删超期且已记录迷雾的终态（arrived/returned/completed），绝不删在途或未完成迷雾行', async () => {
    await pool.query('DELETE FROM marches');
    const delArrived = await seedMarch({ status: 'arrived', resolvedDaysAgo: 8, fogRecorded: true });
    const delReturned = await seedMarch({ status: 'returned', resolvedDaysAgo: 9, fogRecorded: true });
    const delCompleted = await seedMarch({ status: 'completed', resolvedDaysAgo: 10, fogRecorded: true });

    const keepMarching = await seedMarch({ status: 'marching', resolvedDaysAgo: null, fogRecorded: false, arriveDaysAgo: 30 });
    const keepMarchingWithFog = await seedMarch({ status: 'marching', resolvedDaysAgo: 20, fogRecorded: true, arriveDaysAgo: 30 });
    const keepFogPending = await seedMarch({ status: 'arrived', resolvedDaysAgo: 8, fogRecorded: false });
    const keepRecent = await seedMarch({ status: 'arrived', resolvedDaysAgo: 6, fogRecorded: true });

    const r = await pruneExpiredReportsAndEvents(pool, { pauseMs: 0, tables: ['marches'] });
    assert.deepEqual(r, { battleReports: 0, events: 0, highFreqEvents: 0, marches: 3, truncated: false });

    const remaining = new Set((await pool.query<{ id: string }>('SELECT id FROM marches')).rows.map((row) => row.id));
    assert.ok(!remaining.has(delArrived));
    assert.ok(!remaining.has(delReturned));
    assert.ok(!remaining.has(delCompleted));
    assert.ok(remaining.has(keepMarching));
    assert.ok(remaining.has(keepMarchingWithFog));
    assert.ok(remaining.has(keepFogPending));
    assert.ok(remaining.has(keepRecent));
  });

  test('刚好 7 天的边界保留，自定义 marchRetainDays 与分批停止生效', async () => {
    await pool.query('DELETE FROM marches');
    await seedMarch({ status: 'arrived', resolvedDaysAgo: 10, fogRecorded: true });
    await seedMarch({ status: 'returned', resolvedDaysAgo: 9, fogRecorded: true });
    await seedMarch({ status: 'completed', resolvedDaysAgo: 8, fogRecorded: true });
    await seedMarch({ status: 'arrived', resolvedDaysAgo: 3, fogRecorded: true });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at, resolved_at, fog_recorded_at)
         VALUES ($1, $2, 10, 10, '{"militia":1}'::jsonb, 'plunder', 'arrived', 'player', now() - interval '8 days', now() - interval '7 days', now())`,
        [accountId, cityId],
      );
      let batches = 0;
      const first = await pruneExpiredReportsAndEvents(client, {
        tables: ['marches'],
        batchRows: 2,
        pauseMs: 0,
        shouldStop: () => batches >= 1,
        onBatch: () => { batches += 1; },
      });
      assert.equal(first.marches, 2);
      assert.equal(first.truncated, true);
      const second = await pruneExpiredReportsAndEvents(client, {
        tables: ['marches'],
        batchRows: 2,
        pauseMs: 0,
      });
      assert.equal(second.marches, 1);
      assert.equal(second.truncated, false);
      const third = await pruneExpiredReportsAndEvents(client, {
        tables: ['marches'],
        marchRetainDays: 2,
        pauseMs: 0,
      });
      assert.equal(third.marches, 2);
      assert.equal(third.truncated, false);
      assert.equal((await client.query('SELECT count(*)::int AS n FROM marches')).rows[0].n, 0);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  test('retention-indexes.sql 可重复执行且清理查询走 idx_marches_retention 部分索引', async () => {
    execFileSync('psql', ['-X', tmp!.url, '-f', indexSqlPath], { stdio: 'pipe' });
    execFileSync('psql', ['-X', tmp!.url, '-f', indexSqlPath], { stdio: 'pipe' });

    await pool.query('DELETE FROM marches');
    // 插入 10000 条近期终态 + 500 条超期终态 + 1000 条在途行军
    await pool.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at, resolved_at, fog_recorded_at)
       SELECT $1, $2, g % 100, (g / 100) % 100, '{"militia":1}'::jsonb, 'plunder',
              CASE WHEN g <= 500 THEN 'arrived' WHEN g <= 10500 THEN 'returned' ELSE 'marching' END,
              'player',
              now() - make_interval(hours => (g % 240)),
              CASE WHEN g <= 500 THEN now() - interval '9 days' + make_interval(secs => g)
                   WHEN g <= 10500 THEN now() - interval '1 day' + make_interval(secs => g)
                   ELSE NULL END,
              CASE WHEN g <= 10500 THEN now() ELSE NULL END
       FROM generate_series(1, 11500) g`,
      [accountId, cityId],
    );
    await pool.query('VACUUM ANALYZE marches');
    const cutoff = (await pool.query<{ cutoff: string }>(`SELECT (now() - interval '7 days')::text AS cutoff`)).rows[0].cutoff;
    const planRes = await pool.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT id FROM marches
       WHERE status IN ('arrived', 'returned', 'completed')
         AND resolved_at IS NOT NULL
         AND fog_recorded_at IS NOT NULL
         AND resolved_at < $1::timestamptz
       ORDER BY resolved_at, id
       LIMIT 1000`,
      [cutoff],
    );
    const plan = planRes.rows.map((r) => r['QUERY PLAN']).join('\n');
    console.log('EXPLAIN idx_marches_retention:\n' + plan);
    assert.ok(plan.includes('idx_marches_retention'), `expected index scan on idx_marches_retention, got:\n${plan}`);
    assert.ok(!plan.includes('Seq Scan on marches'), `unexpected Seq Scan on marches:\n${plan}`);
  });
});
