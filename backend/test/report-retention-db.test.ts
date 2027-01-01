// 战报与事件保留期清理的数据库用例（AISLG-285）：8 天前的删除、1 天前的保留，分批与批数上限。
// 需要 TEST_DATABASE_URL（一次性临时库，别指向开发库）；未设置时整组跳过。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { runRetention } from '../worker/src/retention-tick';
import { setSeasonResetting } from '../worker/src/season-busy';
import { ensureSchema } from '../common/src/db';
import { pruneExpiredReportsAndEvents } from '../common/src/retention-db';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;

describe('战报与事件保留期清理（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  let accountId: string;

  async function count(table: 'battle_reports' | 'events'): Promise<number> {
    return Number((await pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
  }

  /** 插入 n 条指定天数前的战报与事件 */
  async function seed(daysAgo: number, n: number): Promise<void> {
    for (let i = 0; i < n; i += 1) {
      await pool.query(
        `INSERT INTO battle_reports (account_id, x, y, kind, detail, created_at)
         VALUES ($1, 1, 1, 'wilderness', '{}'::jsonb, now() - make_interval(days => $2))`,
        [accountId, daysAgo],
      );
      await pool.query(
        `INSERT INTO events (account_id, type, detail, created_at)
         VALUES ($1, 'build_completed', '{}'::jsonb, now() - make_interval(days => $2))`,
        [accountId, daysAgo],
      );
    }
  }

  async function clear(): Promise<void> {
    await pool.query(`DELETE FROM battle_reports`);
    await pool.query(`DELETE FROM events`);
  }

  before(async () => {
    tmp = await createTempDatabase(dbUrl as string, 'report_retention');
    pool = new pg.Pool({ connectionString: tmp.url, max: 2 });
    await ensureSchema(pool);
    accountId = (await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ('retention-test', 'x') RETURNING id`)).rows[0].id as string;
  });

  after(async () => {
    await pool?.end();
    await tmp?.drop();
  });

  test('8 天前的删除，1 天前的保留（战报与事件）', async () => {
    await clear();
    await seed(8, 3);
    await seed(1, 2);
    const r = await pruneExpiredReportsAndEvents(pool);
    assert.equal(r.battleReports, 3);
    assert.equal(r.events, 3);
    assert.equal(r.truncated, false);
    assert.equal(await count('battle_reports'), 2);
    assert.equal(await count('events'), 2);
    const left = await pool.query(`SELECT count(*) AS n FROM battle_reports WHERE created_at < now() - interval '2 days'`);
    assert.equal(Number(left.rows[0].n), 0);
  });

  test('分批删除：每批 2 行，3 条超期分两批删完', async () => {
    await clear();
    await seed(8, 3);
    await seed(1, 1);
    const r = await pruneExpiredReportsAndEvents(pool, { batchRows: 2, maxBatches: 50 });
    assert.equal(r.battleReports, 3);
    assert.equal(r.events, 3);
    assert.equal(r.truncated, false);
    assert.equal(await count('battle_reports'), 1);
  });

  test('批数上限：到顶后 truncated，下一轮接着删完', async () => {
    await clear();
    await seed(8, 3);
    const first = await pruneExpiredReportsAndEvents(pool, { batchRows: 2, maxBatches: 1 });
    assert.equal(first.battleReports, 2);
    assert.equal(first.truncated, true);
    assert.equal(await count('battle_reports'), 1);
    const second = await pruneExpiredReportsAndEvents(pool, { batchRows: 2, maxBatches: 1 });
    assert.equal(second.battleReports, 1);
    assert.equal(await count('battle_reports'), 0);
  });

  test('没有超期数据时不删任何东西', async () => {
    await clear();
    await seed(1, 2);
    const r = await pruneExpiredReportsAndEvents(pool);
    assert.deepEqual(r, { battleReports: 0, events: 0, highFreqEvents: 0, marches: 0, truncated: false });
    assert.equal(await count('battle_reports'), 2);
  });
  test('ID 与时间乱序，刚好七天的记录保留，短批正常收尾', async () => {
    await clear();
    await seed(1, 1);
    await seed(8, 1);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("INSERT INTO events(account_id,type,created_at) VALUES($1,'boundary',now()-interval '7 days')", [accountId]);
      const r = await pruneExpiredReportsAndEvents(client, { pauseMs: 0 });
      assert.deepEqual(r, { battleReports: 1, events: 1, highFreqEvents: 0, marches: 0, truncated: false });
      assert.equal((await client.query('SELECT * FROM events')).rowCount, 2);
      assert.equal((await client.query('SELECT * FROM battle_reports')).rowCount, 1);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  test('预算耗尽和中途停止不领下一批，续跑两表轮流推进', async () => {
    await clear();
    await seed(8, 3);
    const batches: string[] = [];
    const empty = await pruneExpiredReportsAndEvents(pool, { budgetMs: 0 });
    assert.deepEqual(empty, { battleReports: 0, events: 0, highFreqEvents: 0, marches: 0, truncated: true });
    const r = await pruneExpiredReportsAndEvents(pool, {
      batchRows: 1, pauseMs: 0, shouldStop: () => batches.length === 4,
      onBatch: table => batches.push(table),
    });
    assert.deepEqual(batches, ['battle_reports', 'events', 'events_high_freq', 'marches']);
    assert.deepEqual(r, { battleReports: 1, events: 1, highFreqEvents: 0, marches: 0, truncated: true });
    assert.deepEqual(await pruneExpiredReportsAndEvents(pool, { pauseMs: 0 }),
      { battleReports: 2, events: 2, highFreqEvents: 0, marches: 0, truncated: false });
  });

  test('普通池被占用时专用池可工作，换季和停机不启动清理，单表超时后仍可续跑', async () => {
    await clear();
    await seed(8, 1);
    const held = await Promise.all([pool.connect(), pool.connect()]);
    const isolated = new pg.Pool({ connectionString: tmp!.url, max: 1 });
    try {
      setSeasonResetting(true);
      assert.equal(await runRetention(isolated, () => false), undefined);
      setSeasonResetting(false);
      assert.equal(await runRetention(isolated, () => true), undefined);
      assert.equal(isolated.totalCount, 0);
      await held[0].query('BEGIN');
      await held[0].query('LOCK TABLE battle_reports IN ACCESS EXCLUSIVE MODE');
      const first = await runRetention(isolated, () => false);
      assert.deepEqual(first, { battleReports: 0, events: 1, highFreqEvents: 0, marches: 0, truncated: true });
      await held[0].query('ROLLBACK');
      assert.deepEqual(await runRetention(isolated, () => false),
        { battleReports: 1, events: 0, highFreqEvents: 0, marches: 0, truncated: false });
      assert.equal(isolated.idleCount, 1);
    } finally {
      setSeasonResetting(false);
      held[0].release(true);
      held[1].release();
      await isolated.end();
    }
  });
});
