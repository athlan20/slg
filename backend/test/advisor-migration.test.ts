// 幕僚令存量迁移测试（AISLG-291 / AISLG-292 / AISLG-344）：
// 验证 migrateAgentSlotColumn 幂等性：291 旧数据转 1 条、本赛季内早到期的存量账号保持不变、
// 超季存量账号（> active_season.end_at）拉回本赛季结束时间、已过期账号不被误拉活、无活跃赛季或活跃赛季已结束时跳过不报错。
// 需要 TEST_DATABASE_URL（临时集群，测试在其中新建独立库），否则跳过。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { migrateAgentSlotColumn } from '../common/src/advisor-schema';
import { getCurrentSeason } from '../common/src/season-db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { insertAccountWithCity } from '../api/src/auth';
import { extraAgentConnSlots, setAgentConnLimitCache } from '../api/src/agent-conn-limit';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;

describe('幕僚令存量对齐迁移（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;
  let seq = 0;
  const tag = `advisor-mig-${Date.now()}`;

  before(async () => {
    setTimeScaleCache(1);
    db = await createTempDatabase(dbUrl as string, 'advisormig');
    pool = new pg.Pool({ connectionString: db.url, max: 4 });
    await ensureSchema(pool);
    setAgentConnLimitCache(null);
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  async function newAccount(): Promise<string> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const created = await insertAccountWithCity(client, { username: `${tag}-${(seq += 1)}`, passwordHash: 'x', signupIp: null });
      await client.query('COMMIT');
      return created.id;
    } finally {
      client.release();
    }
  }

  async function runMigration(): Promise<void> {
    const client = await pool.connect();
    try {
      await migrateAgentSlotColumn(client);
    } finally {
      client.release();
    }
  }

  async function slotRow(id: string): Promise<{ c: number; u: Date | null }> {
    return (await pool.query(`SELECT agent_slot_count AS c, agent_slot_until AS u FROM accounts WHERE id = $1`, [id])).rows[0] as {
      c: number;
      u: Date | null;
    };
  }

  test('迁移幂等：291 旧数据转 1 条；本赛季内早到期不变；超季拉回赛季末；已过期不被拉活', async () => {
    const liveEarly = await newAccount();
    const liveLate = await newAccount();
    const liveLateZero = await newAccount();
    const expired = await newAccount();
    const fresh = await newAccount();
    const multi = await newAccount();
    const season = await getCurrentSeason(pool);
    assert.ok(season);
    const seasonEndMs = season.endAt.getTime();

    await pool.query(`UPDATE accounts SET agent_slot_until = now() + interval '3 days' WHERE id = $1`, [liveEarly]);
    await pool.query(
      `UPDATE accounts SET agent_slot_until = $2::timestamptz + interval '10 days', agent_slot_count = 4 WHERE id = $1`,
      [liveLate, season.endAt],
    );
    await pool.query(
      `UPDATE accounts SET agent_slot_until = $2::timestamptz + interval '2 days', agent_slot_count = 0 WHERE id = $1`,
      [liveLateZero, season.endAt],
    );
    await pool.query(`UPDATE accounts SET agent_slot_until = now() - interval '1 day' WHERE id = $1`, [expired]);
    await pool.query(`UPDATE accounts SET agent_slot_until = now() + interval '5 days', agent_slot_count = 4 WHERE id = $1`, [multi]);
    const earlyBefore = (await slotRow(liveEarly)).u;
    const multiBefore = (await slotRow(multi)).u;
    const expiredBefore = (await slotRow(expired)).u;

    // 连续执行两次验证幂等
    await runMigration();
    await runMigration();

    const earlyRow = await slotRow(liveEarly);
    assert.equal(earlyRow.c, 1, '旧的生效中记录转成 1 条');
    assert.equal(earlyRow.u?.getTime(), earlyBefore?.getTime(), '本赛季内早到期的存量账号保持不变');

    const lateRow = await slotRow(liveLate);
    assert.equal(lateRow.c, 4, '保留原有额外条数');
    assert.equal(lateRow.u?.getTime(), seasonEndMs, '超季存量账号拉回本赛季结束时间');

    const lateZeroRow = await slotRow(liveLateZero);
    assert.equal(lateZeroRow.c, 1, '历史 0 值超季账号至少补为 1 条');
    assert.equal(lateZeroRow.u?.getTime(), seasonEndMs, '历史 0 值超季账号拉回本赛季结束时间');

    const expiredRow = await slotRow(expired);
    assert.equal(expiredRow.c, 0, '已过期的不转');
    assert.equal(expiredRow.u?.getTime(), expiredBefore?.getTime(), '已过期的不被拉活');

    const freshRow = await slotRow(fresh);
    assert.equal(freshRow.c, 0);
    assert.equal(freshRow.u, null);

    const multiRow = await slotRow(multi);
    assert.equal(multiRow.c, 4, '重复迁移不改已有多条的账号条数');
    assert.equal(multiRow.u?.getTime(), multiBefore?.getTime(), '本赛季内早到期的多条账号保持不变');
    assert.equal(await extraAgentConnSlots(pool, liveEarly, 3), 1);

    const cols = await pool.query(
      `SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'accounts' AND column_name IN ('agent_slot_until','agent_slot_count')`,
    );
    const nullable = Object.fromEntries(cols.rows.map((c) => [c.column_name, c.is_nullable]));
    assert.deepEqual(nullable, { agent_slot_until: 'YES', agent_slot_count: 'NO' });
  });

  test('无活跃赛季或活跃赛季已结束时跳过不报错，不改动现有数据', async () => {
    const season = await getCurrentSeason(pool);
    assert.ok(season);
    const origEndAt = season.endAt;
    const acc = await newAccount();
    await pool.query(
      `UPDATE accounts SET agent_slot_until = $2::timestamptz + interval '5 days', agent_slot_count = 2 WHERE id = $1`,
      [acc, season.endAt],
    );
    const untouchedBefore = (await slotRow(acc)).u;

    try {
      // 场景 1：活跃赛季已过期
      await pool.query(`UPDATE seasons SET end_at = now() - interval '1 minute' WHERE id = $1`, [season.id]);
      await runMigration();
      assert.equal((await slotRow(acc)).u?.getTime(), untouchedBefore?.getTime(), '活跃赛季已结束时不改动');

      // 场景 2：完全没有活跃赛季
      await pool.query(`UPDATE seasons SET status = 'ended' WHERE id = $1`, [season.id]);
      await runMigration();
      assert.equal((await slotRow(acc)).u?.getTime(), untouchedBefore?.getTime(), '无活跃赛季时不改动');
    } finally {
      await pool.query(`UPDATE seasons SET status = 'active', end_at = $2 WHERE id = $1`, [season.id, origEndAt]);
    }
  });
});
