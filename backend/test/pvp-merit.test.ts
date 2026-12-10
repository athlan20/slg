// 战功榜（v129，AISLG-302）：计分规则（纯函数）、每日第 1 次攻破上限与账号累计（需数据库）、榜单排序与同分规则。
// 纯规则始终执行；落库部分需要真实 PostgreSQL：设置 TEST_DATABASE_URL（临时集群，测试在其中新建独立库），否则跳过。

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { HONOR_KIND_ORDER, honorKindTier } from '../common/src/honor-title';
import { HALL_KINDS } from '../common/src/protocol-season';
import { LEADERBOARD_KINDS } from '../common/src/protocol-server';
import { RESET_TABLES } from '../common/src/season-tables';
import {
  PVP_MERIT_BASE,
  PVP_MERIT_CAPTURE_BONUS,
  PVP_MERIT_DAILY_PAIR_CAP,
  pvpMeritOf,
  type PvpMeritInput,
} from '../common/src/pvp-merit';
import { awardPvpMerit } from '../common/src/pvp-merit-db';
import { compareLeaderboardRows, computePvpRows } from '../worker/src/leaderboard-tick';
import { setTimeScaleCache } from '../common/src/time-scale';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const win = (over: Partial<PvpMeritInput> = {}): PvpMeritInput => ({
  attackerWon: true, rounds: 5, captured: false, attackerGovernment: 5, defenderGovernment: 5, ...over,
});

describe('战功计分（纯规则）', () => {
  test('攻破有守军的玩家城基础 10', () => {
    assert.equal(pvpMeritOf(win()), PVP_MERIT_BASE);
  });
  test('空城（0 回合赢）不计；攻方输不计', () => {
    assert.equal(pvpMeritOf(win({ rounds: 0 })), 0);
    assert.equal(pvpMeritOf(win({ attackerWon: false })), 0);
    assert.equal(pvpMeritOf(win({ attackerWon: false, captured: true })), 0);
  });
  test('夺下分城额外 +50（有守军共 60；空城只有 50）', () => {
    assert.equal(pvpMeritOf(win({ captured: true })), PVP_MERIT_BASE + PVP_MERIT_CAPTURE_BONUS);
    assert.equal(pvpMeritOf(win({ captured: true, rounds: 0 })), PVP_MERIT_CAPTURE_BONUS);
  });
  test('官府等级差衰减：差 ≤5 级为 10，差 10 级以上只计 2，夺城同样乘系数后向下取整', () => {
    assert.equal(pvpMeritOf(win({ attackerGovernment: 10, defenderGovernment: 5 })), 10);
    assert.equal(pvpMeritOf(win({ attackerGovernment: 11, defenderGovernment: 5 })), 8); // 10 × 0.85 = 8.5
    assert.equal(pvpMeritOf(win({ attackerGovernment: 15, defenderGovernment: 5 })), 2); // 系数下限 0.25 → 2.5
    assert.equal(pvpMeritOf(win({ attackerGovernment: 20, defenderGovernment: 1 })), 2);
    // 攻破分与夺城分各自取整再相加：10 × 0.25 → 2，50 × 0.25 → 12
    assert.equal(pvpMeritOf(win({ captured: true, attackerGovernment: 15, defenderGovernment: 5 })), 14);
    assert.equal(pvpMeritOf(win({ captured: true, rounds: 0, attackerGovernment: 15, defenderGovernment: 5 })), 12);
  });
});

describe('榜种登记与排序规则', () => {
  test('pvp 登记在排行榜 / 名人堂 / 展示称号榜种顺序（掠夺之后、竞技场之前）', () => {
    assert.ok((LEADERBOARD_KINDS as readonly string[]).includes('pvp'));
    assert.ok((HALL_KINDS as readonly string[]).includes('pvp'));
    assert.ok(honorKindTier('plunder') < honorKindTier('pvp'));
    assert.ok(honorKindTier('pvp') < honorKindTier('arena'));
    assert.equal(HONOR_KIND_ORDER.indexOf('pvp'), HONOR_KIND_ORDER.indexOf('plunder') + 1);
  });
  test('每日计数表随换季清空', () => {
    assert.ok(RESET_TABLES.includes('pvp_merit_daily'));
  });
  test('榜单：数值降序，同分先达到者在前，缺时间排后，最后按用户名', () => {
    const row = (username: string, value: number, tie_at?: number) => ({
      account_id: username, username, city_name: '城', value, agent_model: null, tie_at,
    });
    const sorted = [row('c', 20, 300), row('a', 20, 100), row('z', 30, 900), row('b', 20, 200), row('n', 20), row('m', 20)].sort(compareLeaderboardRows);
    assert.deepEqual(sorted.map((r) => r.username), ['z', 'a', 'b', 'c', 'm', 'n']);
  });
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('战功落库（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  const ids: Record<string, string> = {};

  before(async () => {
    setTimeScaleCache(1); // 日界按真实北京 0 点切分
    tmp = await createTempDatabase(dbUrl as string, 'pvp_merit');
    pool = new pg.Pool({ connectionString: tmp.url, max: 4 });
    await ensureSchema(pool);
    for (const name of ['att', 'att2', 'def', 'def2']) {
      const res = await pool.query(
        `INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`,
        [`pvp-merit-${name}`],
      );
      ids[name] = res.rows[0].id as string;
      // 榜单要求有主城
      await pool.query(`INSERT INTO cities (account_id, name, gold, wood, food) VALUES ($1, $2, 0, 0, 0)`, [ids[name], `城${name}`]);
    }
  });
  after(async () => {
    await pool?.end();
    await tmp?.drop();
  });

  const award = async (att: string, def: string, input: PvpMeritInput, now: Date) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await awardPvpMerit(client, ids[att], ids[def], input, now);
      await client.query('COMMIT');
      return result;
    } finally {
      client.release();
    }
  };
  const meritOf = async (name: string): Promise<number> =>
    Number((await pool.query(`SELECT pvp_merit FROM accounts WHERE id = $1`, [ids[name]])).rows[0].pvp_merit);

  test('同一攻守双方当日只有第 1 次攻破计分，第 2 次起不计（标记 capped）；空城不占次数', async () => {
    const day = new Date('2026-12-09T02:00:00+08:00');
    assert.equal(PVP_MERIT_DAILY_PAIR_CAP, 1);
    assert.deepEqual(await award('att', 'def', win({ rounds: 0 }), day), { gained: 0, capped: false });
    assert.deepEqual(await award('att', 'def', win(), day), { gained: 10, capped: false });
    assert.deepEqual(await award('att', 'def', win(), day), { gained: 0, capped: true });
    assert.equal(await meritOf('att'), 10);
    // 换一个守方账号 / 换一个攻方：独立计数
    assert.deepEqual(await award('att', 'def2', win(), day), { gained: 10, capped: false });
    assert.deepEqual(await award('att2', 'def', win(), day), { gained: 10, capped: false });
  });

  test('同一场战斗第 2 次攻破不计分，但夺下分城仍给 +50（不占额度）；官府差 10 级以上夺城得 12', async () => {
    const day = new Date('2026-12-09T03:00:00+08:00');
    // att → def 当天额度已用（上一条用例）：攻破分 capped，夺城分照给
    assert.deepEqual(await award('att', 'def', win({ captured: true }), day), { gained: 50, capped: true });
    assert.deepEqual(await award('att', 'def', win({ captured: true }), day), { gained: 50, capped: true });
    assert.equal(await meritOf('att'), 120);
    // 空城夺分城：基础 0、夺城 +50，不占额度（用全新攻守组合验证后额度仍在）
    assert.deepEqual(await award('att2', 'def2', win({ captured: true, rounds: 0 }), day), { gained: 50, capped: false });
    assert.deepEqual(await award('att2', 'def2', win(), day), { gained: 10, capped: false });
    // 官府差 10 级以上：夺城 50 × 0.25 = 12（攻破分已用完）
    assert.deepEqual(await award('att2', 'def2', win({ captured: true, attackerGovernment: 15, defenderGovernment: 5 }), day), { gained: 12, capped: true });
  });

  test('北京时间 0 点之后重新计；同日 23:59 与次日 00:00 分属两天', async () => {
    const late = new Date('2026-12-09T23:59:00+08:00');
    const next = new Date('2026-12-10T00:00:00+08:00');
    assert.deepEqual(await award('att', 'def', win(), late), { gained: 0, capped: true });
    assert.deepEqual(await award('att', 'def', win({ captured: true }), next), { gained: 60, capped: false });
  });

  test('榜单：战功为 0 不上榜，同分先达到者在前', async () => {
    const client = await pool.connect();
    try {
      const rows = await computePvpRows(client);
      const names = rows.map((r) => r.username);
      assert.ok(!names.includes('pvp-merit-def'));
      assert.deepEqual(rows.find((r) => r.username === 'pvp-merit-att')?.value, 180);
      // att2 与 def2 都先后只有 10：def2 对应 att→def2 先发生，但这里 att2 的 10 分更晚达到
      await pool.query(`UPDATE accounts SET pvp_merit = 10, pvp_merit_at = '2026-12-09T01:00:00Z' WHERE id = $1`, [ids.att2]);
      await pool.query(`UPDATE accounts SET pvp_merit = 10, pvp_merit_at = '2026-12-09T02:00:00Z' WHERE id = $1`, [ids.def2]);
      const ranked = (await computePvpRows(client)).sort(compareLeaderboardRows).map((r) => r.username);
      assert.deepEqual(ranked, ['pvp-merit-att', 'pvp-merit-att2', 'pvp-merit-def2']);
    } finally {
      client.release();
    }
  });
});
