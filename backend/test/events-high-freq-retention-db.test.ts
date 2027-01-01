// AISLG-411：高频行军事件（march_started / march_completed）1 天分流保留与部分索引验证。
// 需要 TEST_DATABASE_URL（一次性临时库，别指向开发库）；未设置时整组跳过。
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

describe('高频行军事件 1 天留存与部分索引（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  let accountId: string;

  async function seedEvent(type: string, hoursAgo: number): Promise<number> {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO events (account_id, type, detail, created_at)
       VALUES ($1, $2, '{}'::jsonb, now() - make_interval(hours => $3))
       RETURNING id`,
      [accountId, type, hoursAgo],
    );
    return Number(res.rows[0].id);
  }

  before(async () => {
    tmp = await createTempDatabase(dbUrl as string, 'events_hf_ret');
    pool = new pg.Pool({ connectionString: tmp.url, max: 2 });
    await ensureSchema(pool);
    accountId = (
      await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ('events-hf-ret', 'x') RETURNING id`)
    ).rows[0].id as string;
  });

  after(async () => {
    await pool?.end();
    await tmp?.drop();
  });

  test('超过 1 天的 march_started / march_completed 被删；24 小时内及非高频事件（2–6 天）全部保留', async () => {
    await pool.query('DELETE FROM events');
    const delStart = await seedEvent('march_started', 25);
    const delComplete = await seedEvent('march_completed', 48);
    const keepStartRecent = await seedEvent('march_started', 23);
    const keepCompleteRecent = await seedEvent('march_completed', 12);
    // 非高频事件（含 7 天活跃判定、建造、占领、充值奖励）在 2–6 天内必须保留
    const keepBuild = await seedEvent('build_completed', 72);
    const keepAgent = await seedEvent('agent_connected', 120);
    const keepIngot = await seedEvent('ingot_granted', 144);
    const keepWild = await seedEvent('wilderness_occupied', 144);
    // 超过 7 天的非高频事件由常规 events 队列清理
    const delOldBuild = await seedEvent('build_completed', 192);

    const r = await pruneExpiredReportsAndEvents(pool, { pauseMs: 0 });
    assert.deepEqual(r, { battleReports: 0, events: 1, highFreqEvents: 2, marches: 0, truncated: false });

    const remaining = new Set((await pool.query<{ id: string }>('SELECT id FROM events')).rows.map((row) => Number(row.id)));
    assert.ok(!remaining.has(delStart));
    assert.ok(!remaining.has(delComplete));
    assert.ok(!remaining.has(delOldBuild));
    assert.ok(remaining.has(keepStartRecent));
    assert.ok(remaining.has(keepCompleteRecent));
    assert.ok(remaining.has(keepBuild));
    assert.ok(remaining.has(keepAgent));
    assert.ok(remaining.has(keepIngot));
    assert.ok(remaining.has(keepWild));
  });

  test('刚好 1 天的边界保留，自定义 highFreqEventRetainDays 与分批停止生效', async () => {
    await pool.query('DELETE FROM events');
    await seedEvent('march_started', 96);
    await seedEvent('march_completed', 72);
    await seedEvent('march_completed', 30);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO events (account_id, type, detail, created_at)
         VALUES ($1, 'march_completed', '{}'::jsonb, now() - interval '1 day')`,
        [accountId],
      );
      // 自定义保留 2 天：只删 96h 和 72h 两条，30h 和刚好 1 天保留
      const r2d = await pruneExpiredReportsAndEvents(client, {
        tables: ['events_high_freq'],
        highFreqEventRetainDays: 2,
        batchRows: 1,
        maxBatches: 1,
        pauseMs: 0,
      });
      assert.equal(r2d.highFreqEvents, 1);
      assert.equal(r2d.truncated, true);

      const r2dRest = await pruneExpiredReportsAndEvents(client, {
        tables: ['events_high_freq'],
        highFreqEventRetainDays: 2,
        pauseMs: 0,
      });
      assert.equal(r2dRest.highFreqEvents, 1);
      assert.equal(r2dRest.truncated, false);

      // 默认保留 1 天：再删 30h，刚好 1 天（now() - interval '1 day'）边界必须保留
      const r1d = await pruneExpiredReportsAndEvents(client, {
        tables: ['events_high_freq'],
        pauseMs: 0,
      });
      assert.equal(r1d.highFreqEvents, 1);
      assert.equal(r1d.truncated, false);
      assert.equal((await client.query('SELECT count(*)::int AS n FROM events')).rows[0].n, 1);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  test('retention-indexes.sql 可重复执行且高频事件清理走 idx_events_high_freq_retention 部分索引', async () => {
    execFileSync('psql', ['-X', tmp!.url, '-f', indexSqlPath], { stdio: 'pipe' });
    execFileSync('psql', ['-X', tmp!.url, '-f', indexSqlPath], { stdio: 'pipe' });

    await pool.query('DELETE FROM events');
    // 构造 10000 条 2–6 天前的非高频事件 + 500 条超期高频事件 + 5000 条 24 小时内高频事件
    await pool.query(
      `INSERT INTO events (account_id, type, detail, created_at)
       SELECT $1,
              CASE WHEN g <= 10000 THEN 'build_completed'
                   WHEN g <= 10500 THEN CASE WHEN g % 2 = 0 THEN 'march_started' ELSE 'march_completed' END
                   ELSE 'march_completed' END,
              '{}'::jsonb,
              CASE WHEN g <= 10000 THEN now() - interval '3 days' + make_interval(secs => g)
                   WHEN g <= 10500 THEN now() - interval '2 days' + make_interval(secs => g)
                   ELSE now() - interval '6 hours' + make_interval(secs => g % 10000) END
       FROM generate_series(1, 15500) g`,
      [accountId],
    );
    await pool.query('VACUUM ANALYZE events');
    const cutoff = (await pool.query<{ cutoff: string }>(`SELECT (now() - interval '1 day')::text AS cutoff`)).rows[0].cutoff;
    const planRes = await pool.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT id FROM events
       WHERE type IN ('march_started', 'march_completed')
         AND created_at < $1::timestamptz
       ORDER BY created_at, id
       LIMIT 1000`,
      [cutoff],
    );
    const plan = planRes.rows.map((r) => r['QUERY PLAN']).join('\n');
    console.log('EXPLAIN idx_events_high_freq_retention:\n' + plan);
    assert.ok(
      plan.includes('idx_events_high_freq_retention'),
      `expected index scan on idx_events_high_freq_retention, got:\n${plan}`,
    );
    assert.ok(!plan.includes('Seq Scan on events'), `unexpected Seq Scan on events:\n${plan}`);
  });
});
