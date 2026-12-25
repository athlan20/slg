// 联盟资源求助与捐助单元测试 + 独立临时 PostgreSQL 实库端到端测试（v168，AISLG-350）。
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import pg from 'pg';
import { Op, EventType } from '../common/src/protocol';
import { ensureSchema } from '../common/src/db';
import {
  HELP_COOLDOWN_MS,
  HELP_DONATE_MIN_JOIN_MS,
  HELP_FIRST_DONATE_REWARD_GOLD,
  HELP_TTL_MS,
} from '../common/src/protocol-alliance-help';
import {
  beijingDayStartUtc,
  checkDonateEligibility,
  helpCooldownUntil,
  helpDonationAfterFee,
  helpExpiresAt,
  helpLimitsForGovernment,
  isHelpResource,
  nextBeijingDayStartUtc,
  validateHelpRequestAmount,
} from '../common/src/alliance-help';
import {
  cancelOpenHelpsForAccount,
  cancelOpenHelpsForAlliance,
  cancelOpenHelpsForCity,
} from '../common/src/alliance-help-db';
import { RESET_TABLES } from '../common/src/season-tables';
import { setTimeScaleCache } from '../common/src/time-scale';
import { handleAllianceHelpOp } from '../api/src/handlers-alliance-help';
import { processAllianceHelps } from '../worker/src/alliance-help-tick';
import { settleCaravanArrival } from '../worker/src/market-tick';
import { createTempDatabase } from './season-test-db';
import type { HandlerContext } from '../api/src/handlers';
import type { ConnInfo } from '../api/src/connections';

test('纯规则：四资源校验、官府分档受助额度与 scaledRate 缩放', () => {
  assert.equal(isHelpResource('food'), true);
  assert.equal(isHelpResource('wood'), true);
  assert.equal(isHelpResource('stone'), true);
  assert.equal(isHelpResource('iron'), true);
  assert.equal(isHelpResource('gold'), false);

  assert.deepEqual(helpLimitsForGovernment(1, 1), { singleLimit: 3_000, dailyLimit: 6_000 });
  assert.deepEqual(helpLimitsForGovernment(5, 1), { singleLimit: 3_000, dailyLimit: 6_000 });
  assert.deepEqual(helpLimitsForGovernment(6, 1), { singleLimit: 15_000, dailyLimit: 30_000 });
  assert.deepEqual(helpLimitsForGovernment(10, 1), { singleLimit: 15_000, dailyLimit: 30_000 });
  assert.deepEqual(helpLimitsForGovernment(11, 1), { singleLimit: 50_000, dailyLimit: 100_000 });
  assert.deepEqual(helpLimitsForGovernment(15, 1), { singleLimit: 50_000, dailyLimit: 100_000 });
  assert.deepEqual(helpLimitsForGovernment(16, 1), { singleLimit: 150_000, dailyLimit: 300_000 });
  assert.deepEqual(helpLimitsForGovernment(20, 1), { singleLimit: 150_000, dailyLimit: 300_000 });

  // 随 scaledRate(1) 全局时间缩放
  assert.deepEqual(helpLimitsForGovernment(5, 10), { singleLimit: 30_000, dailyLimit: 60_000 });
  setTimeScaleCache(5);
  assert.deepEqual(helpLimitsForGovernment(6), { singleLimit: 75_000, dailyLimit: 150_000 });
  setTimeScaleCache(1);
});

test('纯规则：北京日 0 点边界、5% 损耗、4h 冷却与 12h 有效期（现实时间）', () => {
  // 2026-12-25 15:59:59 UTC = 2026-12-25 23:59:59 BJT
  const before = new Date('2026-12-25T15:59:59.000Z');
  assert.equal(beijingDayStartUtc(before).toISOString(), '2026-12-24T16:00:00.000Z');
  assert.equal(nextBeijingDayStartUtc(before).toISOString(), '2026-12-25T16:00:00.000Z');

  // 2026-12-25 16:00:00 UTC = 2026-12-26 00:00:00 BJT
  const after = new Date('2026-12-25T16:00:00.000Z');
  assert.equal(beijingDayStartUtc(after).toISOString(), '2026-12-25T16:00:00.000Z');
  assert.equal(nextBeijingDayStartUtc(after).toISOString(), '2026-12-26T16:00:00.000Z');

  // 5% 损耗向下取整
  assert.deepEqual(helpDonationAfterFee(1000), { delivered: 950, fee: 50 });
  assert.deepEqual(helpDonationAfterFee(101), { delivered: 95, fee: 6 });
  assert.deepEqual(helpDonationAfterFee(1), { delivered: 0, fee: 1 });

  // 冷却与有效期不受 time_scale 影响
  setTimeScaleCache(50);
  const now = new Date('2026-12-25T03:00:00.000Z');
  assert.equal(helpExpiresAt(now).getTime() - now.getTime(), HELP_TTL_MS);
  const cd = helpCooldownUntil(now, new Date(now.getTime() + 1000));
  assert.equal(cd?.getTime(), now.getTime() + HELP_COOLDOWN_MS);
  assert.equal(helpCooldownUntil(now, new Date(now.getTime() + HELP_COOLDOWN_MS)), null);
  setTimeScaleCache(1);
});

test('纯规则：捐助门槛与求助数量校验', () => {
  const now = new Date('2026-12-25T10:00:00.000Z');
  const oldJoin = new Date(now.getTime() - HELP_DONATE_MIN_JOIN_MS - 1000);
  const recentJoin = new Date(now.getTime() - 3600_000);

  assert.equal(checkDonateEligibility(5, oldJoin, now).eligible, false);
  assert.equal(checkDonateEligibility(5, oldJoin, now).reason, 'government');

  assert.equal(checkDonateEligibility(6, recentJoin, now).eligible, false);
  assert.equal(checkDonateEligibility(6, recentJoin, now).reason, 'join_time');

  assert.equal(checkDonateEligibility(6, oldJoin, now).eligible, true);
  assert.equal(checkDonateEligibility(6, oldJoin, now).reason, null);

  assert.deepEqual(validateHelpRequestAmount(0, 3000, 6000), { ok: false, code: 'INVALID_PARAMS' });
  assert.deepEqual(validateHelpRequestAmount(1.5, 3000, 6000), { ok: false, code: 'INVALID_PARAMS' });
  assert.deepEqual(validateHelpRequestAmount(3001, 3000, 6000), { ok: false, code: 'HELP_SINGLE_LIMIT', limit: 3000 });
  assert.deepEqual(validateHelpRequestAmount(2500, 3000, 2000), { ok: false, code: 'HELP_DAILY_LIMIT', limit: 2000 });
  assert.deepEqual(validateHelpRequestAmount(2000, 3000, 2000), { ok: true, amount: 2000 });
});

const TEST_URL = process.env.TEST_DATABASE_URL;

describe('联盟资源求助与捐助：独立 PG 实库端到端测试', { skip: !TEST_URL && '未设置 TEST_DATABASE_URL' }, () => {
  test('完整闭环：门槛拦截、冷却、部分/一键捐满、5%损耗商队、首捐2000金、过期、退盟/易主与换季登记', async () => {
    setTimeScaleCache(1);
    const tempDb = await createTempDatabase(TEST_URL as string, 'alliance_help');
    const pool = new pg.Pool({ connectionString: tempDb.url, max: 6 });
    try {
      await ensureSchema(pool);
      assert.equal(RESET_TABLES.includes('alliance_help_requests'), true);
      assert.equal(RESET_TABLES.includes('alliance_help_donations'), true);

      const sentFrames: Array<{ accountId: string; frame: Record<string, unknown> }> = [];
      const pushedOps: Array<{ accountId: string; op: number; data: unknown }> = [];
      const registry = {
        send(_conn: ConnInfo, frame: Record<string, unknown>) {
          sentFrames.push({ accountId: _conn.accountId as string, frame });
        },
        broadcast(accountId: string, frame: { op: number; data?: unknown }) {
          pushedOps.push({ accountId, op: frame.op, data: frame.data });
        },
      };
      const ctx = { pool, registry } as unknown as HandlerContext;

      const call = async (accountId: string, op: number, data: Record<string, unknown> = {}) => {
        sentFrames.length = 0;
        const conn = { accountId, role: 'player' } as unknown as ConnInfo;
        await handleAllianceHelpOp(ctx, conn, op, 1, data);
        const last = sentFrames[sentFrames.length - 1]?.frame;
        assert.ok(last, `expected response for op ${op}`);
        return last as { ok: boolean; error?: { code: string }; data?: Record<string, unknown> };
      };

      const makeAccount = async (username: string, gov: number, resources: { food?: number; wood?: number; stone?: number; iron?: number; gold?: number }) => {
        const accRes = await pool.query(
          `INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`,
          [username],
        );
        const accountId = accRes.rows[0].id as string;
        const cityRes = await pool.query(
          `INSERT INTO cities (account_id, name, x, y, food, wood, stone, iron, gold)
           VALUES ($1, $2, 100, 100, $3, $4, $5, $6, $7) RETURNING id`,
          [
            accountId,
            `${username}_city`,
            resources.food ?? 50000,
            resources.wood ?? 50000,
            resources.stone ?? 50000,
            resources.iron ?? 50000,
            resources.gold ?? 1000,
          ],
        );
        const cityId = cityRes.rows[0].id as string;
        await pool.query(
          `INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', $2)`,
          [cityId, gov],
        );
        return { accountId, cityId };
      };

      const newbie = await makeAccount('newbie_lv1', 1, { iron: 100 });
      const lowGovDonor = await makeAccount('low_gov_5', 5, { iron: 20000 });
      const freshDonor = await makeAccount('fresh_join', 8, { iron: 20000 });
      const veteran = await makeAccount('veteran_8', 8, { iron: 20000, gold: 1000 });
      const outsider = await makeAccount('outsider', 10, { iron: 20000 });

      const alRes = await pool.query(`INSERT INTO alliances (name, leader_id) VALUES ('互助测试盟', $1) RETURNING id`, [veteran.accountId]);
      const allianceId = alRes.rows[0].id as string;

      await pool.query(
        `INSERT INTO alliance_members (alliance_id, account_id, role, joined_at) VALUES
         ($1, $2, 'member', now() - interval '10 minutes'),
         ($1, $3, 'member', now() - interval '48 hours'),
         ($1, $4, 'member', now() - interval '2 hours'),
         ($1, $5, 'leader', now() - interval '48 hours')`,
        [allianceId, newbie.accountId, lowGovDonor.accountId, freshDonor.accountId, veteran.accountId],
      );

      // 1) 未入盟发起求助被拒
      const outReq = await call(outsider.accountId, Op.ALLIANCE_HELP_REQUEST, { resource: 'iron', amount: 1000 });
      assert.equal(outReq.ok, false);
      assert.equal(outReq.error?.code, 'ALLIANCE_NOT_IN');

      // 2) 金币不可求助
      const goldReq = await call(newbie.accountId, Op.ALLIANCE_HELP_REQUEST, { resource: 'gold', amount: 100 });
      assert.equal(goldReq.ok, false);
      assert.equal(goldReq.error?.code, 'INVALID_PARAMS');

      // 3) 1 级新人入盟即可求助，但超过单次上限 3,000 被拒
      const overSingle = await call(newbie.accountId, Op.ALLIANCE_HELP_REQUEST, { resource: 'iron', amount: 3001 });
      assert.equal(overSingle.ok, false);
      assert.equal(overSingle.error?.code, 'HELP_SINGLE_LIMIT');

      const created = await call(newbie.accountId, Op.ALLIANCE_HELP_REQUEST, {
        resource: 'iron',
        amount: 2000,
        cityId: newbie.cityId,
      });
      assert.equal(created.ok, true);
      const requestId = (created.data?.request as { id: string }).id;
      assert.equal(pushedOps.some((p) => p.op === Op.PUSH_ALLIANCE_HELP), true);

      // 4) 每人同时最多 1 条 open 求助
      const dupReq = await call(newbie.accountId, Op.ALLIANCE_HELP_REQUEST, { resource: 'wood', amount: 500 });
      assert.equal(dupReq.ok, false);
      assert.equal(dupReq.error?.code, 'HELP_REQUEST_EXISTS');

      // 5) 捐助门槛拦截：自己、官府 < 6、入盟 < 24h、未入盟、异盟
      assert.equal((await call(newbie.accountId, Op.ALLIANCE_HELP_DONATE, { requestId, amount: 100 })).error?.code, 'HELP_SELF_DONATE');
      assert.equal((await call(lowGovDonor.accountId, Op.ALLIANCE_HELP_DONATE, { requestId, amount: 100 })).error?.code, 'HELP_GOVERNMENT_TOO_LOW');
      assert.equal((await call(freshDonor.accountId, Op.ALLIANCE_HELP_DONATE, { requestId, amount: 100 })).error?.code, 'HELP_JOIN_TIME_TOO_SHORT');
      assert.equal((await call(outsider.accountId, Op.ALLIANCE_HELP_DONATE, { requestId, amount: 100 })).error?.code, 'ALLIANCE_NOT_IN');
      const otherAlRes = await pool.query(`INSERT INTO alliances (name, leader_id) VALUES ('异盟测试', $1) RETURNING id`, [outsider.accountId]);
      await pool.query(`INSERT INTO alliance_members (alliance_id, account_id, role, joined_at) VALUES ($1, $2, 'leader', now() - interval '48 hours')`, [otherAlRes.rows[0].id, outsider.accountId]);
      assert.equal((await call(outsider.accountId, Op.ALLIANCE_HELP_DONATE, { requestId, amount: 100 })).error?.code, 'HELP_NOT_FOUND');

      // 6) 部分捐助 800 铁矿（触发 5% 损耗 40、实送 760、首捐奖 2,000 金币）
      const d1 = await call(veteran.accountId, Op.ALLIANCE_HELP_DONATE, {
        requestId,
        amount: 800,
        cityId: veteran.cityId,
      });
      assert.equal(d1.ok, true);
      assert.equal(d1.data?.delivered, 760);
      assert.equal(d1.data?.fee, 40);
      assert.equal(d1.data?.firstDonateRewardGold, HELP_FIRST_DONATE_REWARD_GOLD);
      const march1Id = d1.data?.marchId as string;

      // 检查商队行军记录
      const m1 = await pool.query(`SELECT purpose, to_city_id, cargo, troops FROM marches WHERE id = $1`, [march1Id]);
      assert.equal(m1.rows[0].purpose, 'caravan');
      assert.equal(m1.rows[0].to_city_id, newbie.cityId);
      assert.deepEqual(m1.rows[0].cargo, { iron: 760 });
      assert.deepEqual(m1.rows[0].troops, {});

      // 超额捐助被拒（剩余 1200）
      const overDon = await call(veteran.accountId, Op.ALLIANCE_HELP_DONATE, { requestId, amount: 1201 });
      assert.equal(overDon.ok, false);
      assert.equal(overDon.error?.code, 'HELP_AMOUNT_EXCEEDS_REMAINING');

      // 7) 一键捐满剩余 1200（同日第二次捐助不再发金币，损耗 60、实送 1140，求助单 completed）
      const d2 = await call(veteran.accountId, Op.ALLIANCE_HELP_DONATE, {
        requestId,
        donateAll: true,
        cityId: veteran.cityId,
      });
      assert.equal(d2.ok, true);
      assert.equal(d2.data?.delivered, 1140);
      assert.equal(d2.data?.fee, 60);
      assert.equal(d2.data?.firstDonateRewardGold, 0);
      assert.equal((d2.data?.request as { status: string }).status, 'completed');

      // 校验捐助者资源与金币（20000 - 800 - 1200 = 18000 iron; 1000 + 2000 = 3000 gold）
      const vetCity = await pool.query(`SELECT iron, gold FROM cities WHERE id = $1`, [veteran.cityId]);
      assert.equal(Number(vetCity.rows[0].iron), 18000);
      assert.equal(Number(vetCity.rows[0].gold), 3000);

      // 校验个人事件与联盟系统消息
      const evs = await pool.query(
        `SELECT account_id, detail FROM events WHERE type = $1 ORDER BY id`,
        [EventType.ALLIANCE_HELP_DONATED],
      );
      assert.equal(evs.rowCount, 4); // 2 次捐助 × 双方各 1 条
      const sysMsgs = await pool.query(
        `SELECT system_event FROM chat_messages WHERE alliance_id = $1 AND system_event->>'kind' = 'alliance_help_donated'`,
        [allianceId],
      );
      assert.equal(sysMsgs.rowCount, 2);

      // 8) 商队到达结算入账受助城（100 + 760 + 1140 = 2000 iron）
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await settleCaravanArrival(client, { id: march1Id, to_city_id: newbie.cityId, cargo: { iron: 760 } });
        await settleCaravanArrival(client, { id: d2.data?.marchId as string, to_city_id: newbie.cityId, cargo: { iron: 1140 } });
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      const newbCity = await pool.query(`SELECT iron FROM cities WHERE id = $1`, [newbie.cityId]);
      assert.equal(Number(newbCity.rows[0].iron), 2000);

      // 9) 发起冷却 4 小时（即便已完成/取消也不可绕过）
      const cdFail = await call(newbie.accountId, Op.ALLIANCE_HELP_REQUEST, { resource: 'food', amount: 500 });
      assert.equal(cdFail.ok, false);
      assert.equal(cdFail.error?.code, 'HELP_COOLDOWN');

      // 10) 核对个人统计与今日剩余受助额度（新人每日 6000，已受助 2000，剩 4000）
      const view = await call(veteran.accountId, Op.GET_ALLIANCE_HELPS);
      assert.equal((view.data?.myStats as { totalDonateCount: number }).totalDonateCount, 2);
      assert.equal((view.data?.myStats as { totalDonateAmount: number }).totalDonateAmount, 2000);
      assert.equal((view.data?.donateEligibility as { firstDonateRewardAvailable: boolean }).firstDonateRewardAvailable, false);
      const newbView = await call(newbie.accountId, Op.GET_ALLIANCE_HELPS);
      assert.equal((newbView.data?.quota as { dailyReceived: number }).dailyReceived, 2000);
      assert.equal((newbView.data?.quota as { dailyRemaining: number }).dailyRemaining, 4000);

      // 11) 模拟把上一条 created_at 与 donation 时间推回昨天（超过北京日 + 冷却），验证重置
      await pool.query(
        `UPDATE alliance_help_requests SET created_at = now() - interval '2 days' WHERE requester_id = $1`,
        [newbie.accountId],
      );
      await pool.query(
        `UPDATE alliance_help_donations SET created_at = now() - interval '2 days' WHERE recipient_id = $1`,
        [newbie.accountId],
      );
      const resetView = await call(newbie.accountId, Op.GET_ALLIANCE_HELPS);
      assert.equal((resetView.data?.quota as { dailyReceived: number }).dailyReceived, 0);
      assert.equal((resetView.data?.quota as { dailyRemaining: number }).dailyRemaining, 6000);
      assert.equal((resetView.data?.quota as { cooldownRemainingSeconds: number }).cooldownRemainingSeconds, 0);

      // 12) 12h 过期测试 + Worker 清理
      const expReq = await call(newbie.accountId, Op.ALLIANCE_HELP_REQUEST, { resource: 'wood', amount: 1000 });
      assert.equal(expReq.ok, true);
      const expReqId = (expReq.data?.request as { id: string }).id;
      await pool.query(`UPDATE alliance_help_requests SET expires_at = now() - interval '1 minute' WHERE id = $1`, [expReqId]);
      assert.equal((await call(veteran.accountId, Op.ALLIANCE_HELP_DONATE, { requestId: expReqId, amount: 100 })).error?.code, 'HELP_EXPIRED');
      const expiredCount = await processAllianceHelps(pool, Date.now() + 20_000);
      assert.equal(expiredCount, 1);
      const expRow = await pool.query(`SELECT status, close_reason FROM alliance_help_requests WHERE id = $1`, [expReqId]);
      assert.equal(expRow.rows[0].status, 'expired');
      assert.equal(expRow.rows[0].close_reason, 'expired');

      // 13) 退盟 / 城池易主 / 解散自动取消未募满求助
      await pool.query(`UPDATE alliance_help_requests SET created_at = now() - interval '5 hours' WHERE id = $1`, [expReqId]);
      const rCity = await call(newbie.accountId, Op.ALLIANCE_HELP_REQUEST, { resource: 'stone', amount: 500 });
      const rCityId = (rCity.data?.request as { id: string }).id;
      const c1 = await pool.connect();
      try {
        await c1.query('BEGIN');
        await cancelOpenHelpsForCity(c1, newbie.cityId, 'city_lost');
        await c1.query('COMMIT');
      } finally {
        c1.release();
      }
      assert.equal((await pool.query(`SELECT close_reason FROM alliance_help_requests WHERE id = $1`, [rCityId])).rows[0].close_reason, 'city_lost');

      await pool.query(`UPDATE alliance_help_requests SET created_at = now() - interval '5 hours' WHERE id = $1`, [rCityId]);
      const rLeave = await call(newbie.accountId, Op.ALLIANCE_HELP_REQUEST, { resource: 'food', amount: 500 });
      const rLeaveId = (rLeave.data?.request as { id: string }).id;
      const c2 = await pool.connect();
      try {
        await c2.query('BEGIN');
        await cancelOpenHelpsForAccount(c2, newbie.accountId, 'member_left');
        await c2.query('COMMIT');
      } finally {
        c2.release();
      }
      assert.equal((await pool.query(`SELECT close_reason FROM alliance_help_requests WHERE id = $1`, [rLeaveId])).rows[0].close_reason, 'member_left');

      await pool.query(`UPDATE alliance_help_requests SET created_at = now() - interval '5 hours' WHERE id = $1`, [rLeaveId]);
      const rDis = await call(newbie.accountId, Op.ALLIANCE_HELP_REQUEST, { resource: 'iron', amount: 500 });
      const rDisId = (rDis.data?.request as { id: string }).id;
      const c3 = await pool.connect();
      try {
        await c3.query('BEGIN');
        await cancelOpenHelpsForAlliance(c3, allianceId);
        await c3.query('COMMIT');
      } finally {
        c3.release();
      }
      assert.equal((await pool.query(`SELECT close_reason FROM alliance_help_requests WHERE id = $1`, [rDisId])).rows[0].close_reason, 'alliance_disbanded');
    } finally {
      await pool.end();
      await tempDb.drop();
    }
  });
});
