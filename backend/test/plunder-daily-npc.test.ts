// NPC 城掠夺与野地共用每日递减计数（v122，AISLG-275）的结算测试。
// 覆盖验收要点 1~4 与 5 的服务端部分：野地与 NPC 城记同一个计数、按当天第 N 次统一打折、
// 冷却内不计数、NPC 城库存按打折后的装车量扣减（库存扣减在 plunder-tick，用 carried 判定）、
// NPC 城战报补写 lootPercent 走 patchBattleReportLoot 同一条路。
// 需要真实 PostgreSQL：设置 TEST_DATABASE_URL（临时集群，测试在其中新建独立库），否则跳过。

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { ensureWorld } from '../common/src/world-db';
import { seedArenaNpcs } from '../common/src/arena-db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { arenaDayIndex } from '../common/src/arena';
import type { Resources } from '../common/src/protocol';
import { PLUNDER_DAILY_FULL_LIMIT, type PlunderLoot } from '../common/src/plunder';
import { resourcesTotal } from '../common/src/loot-cap';
import { insertAccountWithCity } from '../api/src/auth';
import { settlePlunderLoot } from '../worker/src/plunder-loot';

import { createTempDatabase, type TempDatabase } from './season-test-db';

// 本文件断言未加速基准值（时间缩放语义由 time-scale.test.ts 专测）
setTimeScaleCache(1);

/** 装车：金 → 粮 → 木 → 石 → 铁；carry 1000 时金 100、粮 900，便于核对打折后的量 */
const POOL = { gold: 100, food: 5_000, wood: 5_000, stone: 5_000, iron: 5_000 };
const CARRY = 1_000;
const FULL_LOAD: PlunderLoot = { gold: 100, food: 900, wood: 0, stone: 0, iron: 0 };

function res(loot: PlunderLoot): Resources {
  return { gold: loot.gold, food: loot.food, wood: loot.wood, stone: loot.stone, iron: loot.iron };
}

const dbUrl = process.env.TEST_DATABASE_URL;

describe('NPC 城与野地共用掠夺每日计数（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;
  const tag = `plunder-npc-${Date.now()}`;

  async function inTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** 建账号 + 主城，并把当天已用次数直接设成 used（不必真的跑 N 次结算） */
  async function newAccount(name: string, used: number, now: Date): Promise<{ id: string; cityId: string }> {
    return inTx(async (client) => {
      const created = await insertAccountWithCity(client, { username: `${tag}-${name}`, passwordHash: 'x', signupIp: null });
      const city = await client.query(`SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1`, [created.id]);
      await client.query(`UPDATE accounts SET plunder_day = $2, plunder_day_count = $3 WHERE id = $1`, [
        created.id,
        arenaDayIndex(now),
        used,
      ]);
      return { id: created.id, cityId: (city.rows[0] as { id: string }).id };
    });
  }

  function newReportId(accountId: string): Promise<number> {
    return inTx(async (client) => {
      const inserted = await client.query(
        `INSERT INTO battle_reports (account_id, x, y, kind, detail) VALUES ($1, 0, 0, 'npc_city', '{}'::jsonb) RETURNING id`,
        [accountId],
      );
      return Number((inserted.rows[0] as { id: string }).id);
    });
  }

  async function settle(
    account: { id: string; cityId: string },
    now: Date,
    opts: { inCooldown?: boolean } = {},
  ) {
    const reportId = await newReportId(account.id);
    return inTx((client) =>
      settlePlunderLoot(
        client,
        {
          accountId: account.id,
          cityId: account.cityId,
          carry: CARRY,
          pool: POOL,
          inCooldown: opts.inCooldown === true,
          hasCity: true,
          reportId,
        },
        now,
      ),
    );
  }

  async function countOf(accountId: string): Promise<number> {
    const res = await pool.query(`SELECT plunder_day_count FROM accounts WHERE id = $1`, [accountId]);
    return Number((res.rows[0] as { plunder_day_count: number }).plunder_day_count);
  }

  before(async () => {
    setTimeScaleCache(1);
    db = await createTempDatabase(dbUrl as string, 'plunder_daily_npc');
    pool = new pg.Pool({ connectionString: db.url, max: 4 });
    await ensureSchema(pool);
    await ensureWorld(pool);
    await seedArenaNpcs(pool);
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test('账号扩张 W=13，主城与分城共享扩张折扣，先合并两项倍率再取整', async () => {
    const now = new Date();
    const account = await newAccount('expanded', 999, now);
    await pool.query(`INSERT INTO fixed_cities (id,name,tier,x,y)
      SELECT 9000+i,'test'||i,'SSS',i,1 FROM generate_series(1,13) i`);
    const branches = await pool.query(`INSERT INTO cities (account_id,name,x,y,food,wood,gold,created_at)
      SELECT $1,name,x,y,0,0,0,now()+interval '1s' FROM fixed_cities WHERE id>9000 RETURNING id`, [account.id]);
    for (const [cityId, gold] of [[account.cityId, 8500], [branches.rows[0].id, 1700]] as const) {
      const reportId = await newReportId(account.id);
      const outcome = await inTx(client => settlePlunderLoot(client, {
        accountId: account.id, cityId, carry: 10000, pool: { gold: 10000 }, inCooldown: false, hasCity: true, reportId,
      }, now));
      assert.equal(outcome.carried.gold, gold);
      assert.equal(outcome.expansionPercent, 85);
      const report = await pool.query('SELECT detail FROM battle_reports WHERE id=$1', [reportId]);
      assert.equal(report.rows[0].detail.expansionPercent, 85);
    }
  });

  test('验收 1：野地已打 999 次后打赢 NPC 城 = 第 1000 次（100%），下一次野地 = 第 1001 次（20%）', async () => {
    const now = new Date();
    const account = await newAccount('shared', PLUNDER_DAILY_FULL_LIMIT - 1, now);
    const npc = await settle(account, now);
    assert.equal(npc.lootPercent, 100, 'NPC 城这一场是当天第 1000 次，仍全额');
    assert.deepEqual(npc.carried, res(FULL_LOAD), '全额装车');
    assert.equal(await countOf(account.id), PLUNDER_DAILY_FULL_LIMIT, 'NPC 城掠夺计入同一个计数');

    const wild = await settle(account, now);
    assert.equal(wild.lootPercent, 20, '野地这一场是当天第 1001 次，两成');
    assert.deepEqual(wild.carried, res({ gold: 20, food: 180, wood: 0, stone: 0, iron: 0 }), '装车量按 20% 打折');
    assert.equal(await countOf(account.id), PLUNDER_DAILY_FULL_LIMIT + 1);
  });

  test('验收 2：当天已掠夺 1000 次（NPC 城刷出来的）后，第 1001 次只剩 20%', async () => {
    const now = new Date();
    const account = await newAccount('tail', PLUNDER_DAILY_FULL_LIMIT, now);
    const outcome = await settle(account, now);
    assert.equal(outcome.lootPercent, 20);
    assert.deepEqual(outcome.carried, res({ gold: 20, food: 180, wood: 0, stone: 0, iron: 0 }));
    assert.equal(await countOf(account.id), PLUNDER_DAILY_FULL_LIMIT + 1);
  });

  test('验收 3：冷却内（收益为零）不计数、不打折；打输走不到结算（只由调用方在获胜后调用）', async () => {
    const now = new Date();
    const account = await newAccount('cooldown', 5, now);
    const outcome = await settle(account, now, { inCooldown: true });
    assert.equal(outcome.lootPercent, 100, '不计数就不打折');
    assert.equal(resourcesTotal(outcome.carried), 0, '冷却内装车量为 0');
    assert.equal(resourcesTotal(outcome.credited), 0);
    assert.equal(await countOf(account.id), 5, '计数不变');
  });

  test('验收 4：NPC 城库存按打折后的装车量扣减（carried 已乘倍数）', async () => {
    const now = new Date();
    const account = await newAccount('stock', PLUNDER_DAILY_FULL_LIMIT, now);
    const outcome = await settle(account, now);
    assert.equal(outcome.lootPercent, 20);
    // plunder-tick 用 outcome.carried 扣 NPC 城库存：装车量合计就是库存要扣掉的量
    assert.deepEqual(outcome.carried, res({ gold: 20, food: 180, wood: 0, stone: 0, iron: 0 }));
    assert.ok(resourcesTotal(outcome.carried) < resourcesTotal(res(FULL_LOAD)), '库存扣得比全额少，剩下的留给后面的人');
  });

  test('验收 5（服务端）：NPC 城战报补写 lootPercent，与野地同一条 patchBattleReportLoot 路径', async () => {
    const now = new Date();
    const account = await newAccount('report', PLUNDER_DAILY_FULL_LIMIT, now);
    const reportId = await newReportId(account.id);
    const outcome = await inTx((client) =>
      settlePlunderLoot(
        client,
        {
          accountId: account.id,
          cityId: account.cityId,
          carry: CARRY,
          pool: POOL,
          inCooldown: false,
          hasCity: true,
          reportId,
        },
        now,
      ),
    );
    assert.equal(outcome.lootPercent, 20);
    const stored = await pool.query(`SELECT detail FROM battle_reports WHERE id = $1`, [reportId]);
    const detail = (stored.rows[0] as { detail: { lootPercent?: number } }).detail;
    assert.equal(detail.lootPercent, 20, '战报补写了本次倍数');
  });
});