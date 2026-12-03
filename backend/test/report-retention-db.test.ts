// 战报与事件保留期清理的数据库用例（AISLG-285）：8 天前的删除、1 天前的保留，分批与批数上限。
// 需要 TEST_DATABASE_URL（一次性临时库，别指向开发库）；未设置时整组跳过。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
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
         VALUES ($1, 'march_completed', '{}'::jsonb, now() - make_interval(days => $2))`,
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
    assert.deepEqual(r, { battleReports: 0, events: 0, truncated: false });
    assert.equal(await count('battle_reports'), 2);
  });
});
