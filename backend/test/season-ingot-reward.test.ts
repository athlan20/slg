// 综合战力榜前 10 名换季送元宝（v119，AISLG-271）。
// 一、纯规则（不需要数据库）：第 k 名 = (11 − k) × 100，1..10 有名额、其余一律 null（名次不顺延）。
// 二、落库口径：grantSeasonPowerIngotRewards 按 season_archives 里 kind = power 的名次发放，
//     account_id 为空的行跳过（不顺延）、第 11 名以后不发；每笔一条 INGOT_GRANTED 事件（带 seasonId / rank），
//     同一季重跑不重复发；loadSeasonPowerIngotRewards 从归档名次算、只算首发赛季及以后。
//     需要真实 PostgreSQL：设置 TEST_DATABASE_URL（临时集群，测试在其中新建独立库），否则跳过。

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { ensureWorld } from '../common/src/world-db';
import { getCurrentSeason } from '../common/src/season-db';
import { loadIngot } from '../common/src/ingot-db';
import {
  loadSeasonPowerIngotRewards,
  powerIngotForRank,
  SEASON_POWER_REWARD_MAX_TOTAL,
  SEASON_POWER_REWARD_REASON,
  SEASON_POWER_REWARD_TOP_N,
} from '../common/src/season-ingot-reward';
import { insertAccountWithCity } from '../api/src/auth';
import { grantSeasonPowerIngotRewards } from '../worker/src/season-ingot-reward';

import { createTempDatabase, type TempDatabase } from './season-test-db';

describe('名次 → 元宝（纯规则）', () => {
  test('第 1–10 名：1000 / 900 / … / 100', () => {
    assert.deepEqual(
      Array.from({ length: SEASON_POWER_REWARD_TOP_N }, (_, index) => powerIngotForRank(index + 1)),
      [1000, 900, 800, 700, 600, 500, 400, 300, 200, 100],
    );
  });

  test('名次不顺延：第 11 名及以后、0、负数、非整数都拿不到', () => {
    for (const rank of [11, 12, 100, 0, -1, 1.5, Number.NaN]) {
      assert.equal(powerIngotForRank(rank), null, `rank ${rank}`);
    }
  });

  test('一季合计最多 5,500', () => {
    assert.equal(SEASON_POWER_REWARD_MAX_TOTAL, 5500);
  });
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('综合战力前 10 名送元宝（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;
  let seasonId: number;
  /** 下标 = 名次 1..12；被跳过的那一档（rank 4 没有账号）留空 */
  const accounts: string[] = [];
  const tag = `season-ingot-${Date.now()}`;

  /** 一个事务内跑一次发放（模拟换季事务里的调用） */
  async function grantOnce(): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await grantSeasonPowerIngotRewards(client, seasonId);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  before(async () => {
    db = await createTempDatabase(dbUrl as string, 'season-ingot');
    pool = new pg.Pool({ connectionString: db.url });
    await ensureSchema(pool);
    await ensureWorld(pool);
    const season = await getCurrentSeason(pool);
    assert.ok(season, '临时库应已播种当前赛季');
    seasonId = season.id;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let index = 0; index < 12; index += 1) {
        const account = await insertAccountWithCity(client, {
          username: `${tag}-${index}`,
          passwordHash: null,
          signupIp: null,
        });
        accounts.push(account.id);
      }
      // 名次 1、2、3 → 账号 0、1、2；名次 4 没有账号（account_id = NULL，跳过且不顺延）；
      // 名次 5–10 → 账号 3–8；名次 11、12 → 账号 9、10；账号 11 不在榜上（余额不变）
      const rows: Array<{ rank: number; accountId: string | null }> = [
        { rank: 1, accountId: accounts[0] },
        { rank: 2, accountId: accounts[1] },
        { rank: 3, accountId: accounts[2] },
        { rank: 4, accountId: null },
        { rank: 5, accountId: accounts[3] },
        { rank: 6, accountId: accounts[4] },
        { rank: 7, accountId: accounts[5] },
        { rank: 8, accountId: accounts[6] },
        { rank: 9, accountId: accounts[7] },
        { rank: 10, accountId: accounts[8] },
        { rank: 11, accountId: accounts[9] },
        { rank: 12, accountId: accounts[10] },
      ];
      for (const row of rows) {
        await client.query(
          `INSERT INTO season_archives (season_id, kind, rank, account_id, username, city_name, value, agent_model)
           VALUES ($1, 'power', $2, $3, $4, NULL, $5, NULL)`,
          [seasonId, row.rank, row.accountId, `${tag}-rank-${row.rank}`, 100000 - row.rank],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test('第 1–10 名按 (11 − k) × 100 入账，第 11 名以后与空账号行不变', async () => {
    await grantOnce();
    // 账号 → 期望的元宝：rank 4 空档不发，rank 5 仍是 600（不顺延）；名次 11、12 与榜外账号为 0
    const byRank: Record<number, number> = { 1: 0, 2: 1, 3: 2, 5: 3, 6: 4, 7: 5, 8: 6, 9: 7, 10: 8 };
    const expectedByAccount = new Map<string, number>();
    for (const [rankText, index] of Object.entries(byRank)) {
      expectedByAccount.set(accounts[index], powerIngotForRank(Number(rankText)) as number);
    }
    for (const accountId of accounts) {
      assert.equal(await loadIngot(pool, accountId), expectedByAccount.get(accountId) ?? 0, `账号 ${accountId}`);
    }
  });

  test('每笔一条 INGOT_GRANTED 事件：reason、seasonId、rank、amount 都对', async () => {
    const res = await pool.query(
      `SELECT account_id, detail FROM events
       WHERE type = 'ingot_granted' AND detail->>'reason' = $1 AND detail->>'seasonId' = $2
       ORDER BY (detail->>'rank')::int`,
      [SEASON_POWER_REWARD_REASON, String(seasonId)],
    );
    // rank 4 空档跳过，其余 9 个名额（1 / 2 / 3 / 5 / 6 / 7 / 8 / 9 / 10）各一条
    assert.equal(res.rowCount, 9);
    const ranks = (res.rows as Array<{ detail: Record<string, unknown> }>).map((row) => Number(row.detail.rank));
    assert.deepEqual(ranks, [1, 2, 3, 5, 6, 7, 8, 9, 10]);
    const first = (res.rows[0] as { account_id: string; detail: Record<string, unknown> });
    assert.equal(first.account_id, accounts[0]);
    assert.equal(first.detail.amount, 1000);
    assert.equal(first.detail.balance, 1000);
    // 第 11 名没有事件
    assert.equal(
      (res.rows as Array<{ account_id: string }>).some((row) => row.account_id === accounts[9]),
      false,
    );
  });

  test('同一季重跑不会重复发（余额与事件都不变）', async () => {
    const before = await Promise.all(accounts.map((accountId) => loadIngot(pool, accountId)));
    await grantOnce();
    const afterBalances = await Promise.all(accounts.map((accountId) => loadIngot(pool, accountId)));
    assert.deepEqual(afterBalances, before);
    const count = await pool.query(
      `SELECT count(*)::int AS n FROM events
       WHERE type = 'ingot_granted' AND detail->>'reason' = $1 AND detail->>'seasonId' = $2`,
      [SEASON_POWER_REWARD_REASON, String(seasonId)],
    );
    assert.equal(count.rows[0].n, 9);
  });

  test('GET_SEASON 的 myIngotRewards 按归档名次算，首发赛季之前的不算', async () => {
    assert.deepEqual(await loadSeasonPowerIngotRewards(pool, accounts[0]), [
      { seasonId, rank: 1, amount: 1000 },
    ]);
    assert.deepEqual(await loadSeasonPowerIngotRewards(pool, accounts[8]), [
      { seasonId, rank: 10, amount: 100 },
    ]);
    // 第 11 名与榜外账号：空数组（有归档名次但没发过，不算）
    assert.deepEqual(await loadSeasonPowerIngotRewards(pool, accounts[9]), []);
    assert.deepEqual(await loadSeasonPowerIngotRewards(pool, accounts[11]), []);
    // 首发赛季之前的归档（模拟上线前的旧赛季）有名次也不算
    await pool.query(
      `INSERT INTO season_archives (season_id, kind, rank, account_id, username, city_name, value, agent_model)
       VALUES ($1, 'power', 1, $2, $3, NULL, 1, NULL)`,
      [seasonId - 1, accounts[9], `${tag}-old`],
    ).catch(() => undefined);
    assert.deepEqual(await loadSeasonPowerIngotRewards(pool, accounts[9]), []);
  });
});