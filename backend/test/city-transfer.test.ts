// 固定城联盟转让单元测试（v162，AISLG-343）：纯规则（无 DB 恒执行）+ 全流程数据库事务测试（需 TEST_DATABASE_URL）。
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { FIXED_CITIES } from '../common/src/fixed-cities';
import { RESET_TABLES } from '../common/src/season-tables';
import {
  checkCityTransferEligibility,
  cityTransferAllyReadyAt,
  cityTransferCooldownUntil,
  cityTransferExpiresAt,
  type CityTransferEligibilityInput,
} from '../common/src/city-transfer';
import {
  cancelCityTransferTx,
  createCityTransferTx,
  expirePendingCityTransfers,
  loadCityTransfersForAccount,
  respondCityTransferTx,
} from '../common/src/city-transfer-db';
import { CITY_TRANSFER_ALLY_MIN_MS, CITY_TRANSFER_COOLDOWN_MS, CITY_TRANSFER_TTL_MS } from '../common/src/protocol-city-transfer';
import { Op } from '../common/src/protocol';
import { handleCityTransferOp } from '../api/src/handlers-city-transfer';
import { setTimeScaleCache } from '../common/src/time-scale';
import { createTempDatabase } from './season-test-db';

const NOW = new Date('2026-12-21T06:00:00.000Z');
const LONG_AGO = new Date(NOW.getTime() - 72 * 3600_000);

function baseInput(overrides: Partial<CityTransferEligibilityInput> = {}): CityTransferEligibilityInput {
  return {
    now: NOW,
    fromAccountId: 'acc-from',
    toAccountId: 'acc-to',
    isMain: false,
    isFixedCity: true,
    fromAllianceId: 'al-1',
    toAllianceId: 'al-1',
    fromJoinedAt: LONG_AGO,
    toJoinedAt: LONG_AGO,
    cityCooldownUntil: null,
    targetMainGovernment: 5,
    targetSharedBranchCount: 0,
    targetTotalHoldingCount: 0,
    durability: 100,
    hasIncomingEnemy: false,
    hasActiveNpcAttack: false,
    hasActiveSiege: false,
    cityTruceUntil: null,
    fromSelfTruceUntil: null,
    cityItemTruceUntil: null,
    ...overrides,
  };
}

test('纯规则：符合全部条件的固定城允许转让', () => {
  assert.equal(checkCityTransferEligibility(baseInput()), null);
});

test('纯规则：仅 51 座固定城可转，主城 / 普通分城 / 自己转自己均拒绝', () => {
  assert.equal(checkCityTransferEligibility(baseInput({ isFixedCity: false }))?.code, 'TRANSFER_NOT_FIXED_CITY');
  assert.equal(checkCityTransferEligibility(baseInput({ isMain: true }))?.code, 'TRANSFER_NOT_FIXED_CITY');
  assert.equal(checkCityTransferEligibility(baseInput({ toAccountId: 'acc-from' }))?.code, 'INVALID_PARAMS');
});

test('纯规则：同盟满 24h（按较晚入盟时刻、现实时间不受 time_scale 影响）', () => {
  assert.equal(checkCityTransferEligibility(baseInput({ toAllianceId: 'al-2' }))?.code, 'TRANSFER_NOT_SAME_ALLIANCE');
  assert.equal(checkCityTransferEligibility(baseInput({ fromAllianceId: null }))?.code, 'TRANSFER_NOT_SAME_ALLIANCE');
  const joined20hAgo = new Date(NOW.getTime() - 20 * 3600_000);
  const denial = checkCityTransferEligibility(baseInput({ toJoinedAt: joined20hAgo }));
  assert.equal(denial?.code, 'TRANSFER_ALLY_TOO_SHORT');
  assert.ok((denial?.data?.retryAfterSeconds as number) > 0);
  setTimeScaleCache(10);
  try {
    const ready = cityTransferAllyReadyAt(LONG_AGO, joined20hAgo);
    assert.equal(ready.getTime() - joined20hAgo.getTime(), CITY_TRANSFER_ALLY_MIN_MS);
    assert.equal(cityTransferExpiresAt(NOW).getTime() - NOW.getTime(), CITY_TRANSFER_TTL_MS / 10);
    assert.equal(cityTransferCooldownUntil(NOW).getTime() - NOW.getTime(), CITY_TRANSFER_COOLDOWN_MS / 10);
  } finally {
    setTimeScaleCache(1);
  }
});

test('纯规则：单城冷却、接收方官府等级、城防 100、敌情/围攻、免战拦截', () => {
  assert.equal(
    checkCityTransferEligibility(baseInput({ cityCooldownUntil: new Date(NOW.getTime() + 60_000) }))?.code,
    'TRANSFER_COOLDOWN',
  );
  assert.equal(checkCityTransferEligibility(baseInput({ targetMainGovernment: 2 }))?.code, 'TRANSFER_TARGET_GOV_LOW');
  assert.equal(checkCityTransferEligibility(baseInput({ targetMainGovernment: 3 })), null);
  assert.equal(checkCityTransferEligibility(baseInput({ targetSharedBranchCount: 59, targetTotalHoldingCount: 499 })), null);
  assert.equal(checkCityTransferEligibility(baseInput({ targetSharedBranchCount: 60, targetTotalHoldingCount: 499 }))?.code, 'BRANCH_LIMIT');
  assert.equal(checkCityTransferEligibility(baseInput({ targetSharedBranchCount: 59, targetTotalHoldingCount: 500 }))?.code, 'TERRITORY_TOTAL_LIMIT');
  assert.equal(checkCityTransferEligibility(baseInput({ durability: 99 }))?.code, 'TRANSFER_DURABILITY_LOW');
  assert.equal(checkCityTransferEligibility(baseInput({ hasIncomingEnemy: true }))?.code, 'TRANSFER_UNDER_ATTACK');
  assert.equal(checkCityTransferEligibility(baseInput({ hasActiveNpcAttack: true }))?.code, 'TRANSFER_UNDER_ATTACK');
  assert.equal(checkCityTransferEligibility(baseInput({ hasActiveSiege: true }))?.code, 'TRANSFER_UNDER_ATTACK');
  assert.equal(
    checkCityTransferEligibility(baseInput({ cityTruceUntil: new Date(NOW.getTime() + 60_000) }))?.code,
    'TRANSFER_IN_TRUCE',
  );
  assert.equal(
    checkCityTransferEligibility(baseInput({ fromSelfTruceUntil: new Date(NOW.getTime() + 60_000) }))?.code,
    'TRANSFER_IN_TRUCE',
  );
  assert.equal(
    checkCityTransferEligibility(baseInput({ cityItemTruceUntil: new Date(NOW.getTime() + 60_000) }))?.code,
    'TRANSFER_IN_TRUCE',
  );
});

test('换季表清单已收录 city_transfers', () => {
  assert.ok(RESET_TABLES.includes('city_transfers'));
});

test('Agent 连接允许调用发起/撤回/确认/拒绝（不返回 AGENT_FORBIDDEN）', async () => {
  const sent: Array<Record<string, unknown>> = [];
  const ctx = {
    registry: {
      send(_conn: unknown, frame: Record<string, unknown>) {
        sent.push(frame);
      },
      broadcast() {},
    },
    pool: {
      async connect() {
        throw new Error('should not hit db for invalid params');
      },
    },
  };
  const conn = { role: 'agent', accountId: 'acc-agent' };
  for (const op of [Op.CITY_TRANSFER_CREATE, Op.CITY_TRANSFER_CANCEL, Op.CITY_TRANSFER_RESPOND]) {
    sent.length = 0;
    await handleCityTransferOp(ctx as never, conn as never, op, 1, {});
    assert.equal(sent.length, 1);
    assert.equal(sent[0].ok, false);
    assert.equal((sent[0].error as { code: string }).code, 'INVALID_PARAMS');
  }
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('固定城联盟转让数据库全流程（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  test('完整校验、发起、复核、过户善后、洛阳刷新与不误拦免战牌冷却', async () => {
    const tmp = await createTempDatabase(dbUrl!, 'city_transfer');
    const pool = new pg.Pool({ connectionString: tmp.url, max: 4 });
    try {
      await ensureSchema(pool);
      setTimeScaleCache(1);

      const mkAcc = async (name: string) =>
        (await pool.query<{ id: string }>(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [name])).rows[0].id;
      const fromId = await mkAcc('sender');
      const toId = await mkAcc('receiver');
      const allyId = await mkAcc('helper');
      const enemyId = await mkAcc('enemy');

      const alId = (await pool.query<{ id: string }>(
        `INSERT INTO alliances (name, leader_id) VALUES ('测试盟', $1) RETURNING id`, [fromId],
      )).rows[0].id;
      const joined = new Date(Date.now() - 48 * 3600_000);
      for (const acc of [fromId, toId, allyId]) {
        await pool.query(
          `INSERT INTO alliance_members (account_id, alliance_id, role, joined_at) VALUES ($1, $2, $3, $4)`,
          [acc, alId, acc === fromId ? 'leader' : 'member', joined],
        );
      }

      const mkCity = async (accId: string, name: string, x: number, y: number, gov: number, createdAt: string) => {
        const id = (await pool.query<{ id: string }>(
          `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron, x, y, created_at, durability, durability_settled_at)
           VALUES ($1, $2, 1000, 2000, 3000, 4000, 5000, $3, $4, $5, 100, now()) RETURNING id`,
          [accId, name, x, y, createdAt],
        )).rows[0].id;
        await pool.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', $2)`, [id, gov]);
        await pool.query(`INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES ($1, $2, 'plain', 'city', $3, $4)`, [x, y, gov, id]);
        return id;
      };

      const fromMain = await mkCity(fromId, '发方主城', 10, 10, 8, '2026-12-01T00:00:00Z');
      const toMain = await mkCity(toId, '收方主城', 20, 20, 5, '2026-12-01T00:00:00Z');
      const allyMain = await mkCity(allyId, '盟友主城', 30, 30, 5, '2026-12-01T00:00:00Z');
      const enemyMain = await mkCity(enemyId, '敌方主城', 40, 40, 5, '2026-12-01T00:00:00Z');
      const ordinary = await mkCity(fromId, '普通分城', 15, 15, 5, '2026-12-02T00:00:00Z');

      const luoyang = FIXED_CITIES.find((c) => c.name === '洛阳')!;
      await pool.query(`INSERT INTO fixed_cities (id, name, tier, x, y) VALUES ($1, $2, $3, $4, $5)`, [
        luoyang.id, luoyang.name, luoyang.tier, luoyang.x, luoyang.y,
      ]);
      const fixedId = await mkCity(fromId, luoyang.name, luoyang.x, luoyang.y, 6, '2026-12-03T00:00:00Z');
      await pool.query(`UPDATE alliances SET luoyang_holder = true, decree_kind = 'harvest', decree_until = now() + interval '1 day' WHERE id = $1`, [alId]);

      // 设置账号免战牌冷却（item_truce_next_at），验证不会被误拦
      await pool.query(`UPDATE accounts SET item_truce_next_at = now() + interval '12 hours', item_truce_city_id = NULL, item_truce_until = NULL WHERE id = $1`, [fromId]);

      const withTx = async <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const r = await fn(c);
          await c.query('COMMIT');
          return r;
        } catch (err) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          c.release();
        }
      };

      // 1. 普通分城与主城拒绝
      const ordRes = await withTx((c) => createCityTransferTx(c, fromId, ordinary, toId));
      assert.equal(ordRes.ok, false);
      if (!ordRes.ok) assert.equal(ordRes.denial.code, 'TRANSFER_NOT_FIXED_CITY');
      const mainRes = await withTx((c) => createCityTransferTx(c, fromId, fromMain, toId));
      assert.equal(mainRes.ok, false);
      if (!mainRes.ok) assert.equal(mainRes.denial.code, 'TRANSFER_NOT_FIXED_CITY');

      // 2. 发起洛阳转让（免战牌冷却不拦）并测试重复申请、撤回不触发冷却
      const c1 = await withTx((c) => createCityTransferTx(c, fromId, fixedId, toId));
      assert.equal(c1.ok, true);
      if (!c1.ok) return;
      const dup = await withTx((c) => createCityTransferTx(c, fromId, fixedId, toId));
      assert.equal(dup.ok, false);
      if (!dup.ok) assert.equal(dup.denial.code, 'TRANSFER_EXISTS');
      const cancelRes = await withTx((c) => cancelCityTransferTx(c, fromId, c1.transfer.id));
      assert.equal(cancelRes.ok, true);
      assert.equal((await pool.query(`SELECT transfer_cooldown_until FROM cities WHERE id = $1`, [fixedId])).rows[0].transfer_cooldown_until, null);

      // 3. 拒绝不触发冷却
      const c2 = await withTx((c) => createCityTransferTx(c, fromId, fixedId, toId));
      assert.equal(c2.ok, true);
      if (!c2.ok) return;
      const rej = await withTx((c) => respondCityTransferTx(c, toId, c2.transfer.id, false));
      assert.equal(rej.ok && !rej.accepted, true);
      assert.equal((await pool.query(`SELECT transfer_cooldown_until FROM cities WHERE id = $1`, [fixedId])).rows[0].transfer_cooldown_until, null);

      // 4. 超时惰性过期不触发冷却
      const c3 = await withTx((c) => createCityTransferTx(c, fromId, fixedId, toId));
      assert.equal(c3.ok, true);
      if (!c3.ok) return;
      await pool.query(`UPDATE city_transfers SET expires_at = now() - interval '1 minute' WHERE id = $1`, [c3.transfer.id]);
      const expired = await expirePendingCityTransfers(pool);
      assert.equal(expired.length, 1);
      assert.equal((await pool.query(`SELECT transfer_cooldown_until FROM cities WHERE id = $1`, [fixedId])).rows[0].transfer_cooldown_until, null);

      // 5. 发起后状态变化 → 确认时复核拒绝
      const c4 = await withTx((c) => createCityTransferTx(c, fromId, fixedId, toId));
      assert.equal(c4.ok, true);
      if (!c4.ok) return;
      await pool.query(`INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at)
                        VALUES ($1, $2, $3, $4, '{"scout":1}', 'scout', 'marching', 'player', now() + interval '5 min')`,
      [enemyId, enemyMain, luoyang.x, luoyang.y]);
      const blocked = await withTx((c) => respondCityTransferTx(c, toId, c4.transfer.id, true));
      assert.equal(blocked.ok, false);
      if (!blocked.ok) assert.equal(blocked.denial.code, 'TRANSFER_UNDER_ATTACK');
      await pool.query(`DELETE FROM marches WHERE account_id = $1`, [enemyId]);

      // 6. 布置善后数据：城内驻军、野地+驻军+望楼、己方在外部队、己方在途调兵、盟友协防、城守、队列
      await pool.query(`INSERT INTO city_army (city_id, troop, count) VALUES ($1, 'militia', 50)`, [fixedId]);
      await pool.query(`INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES (51, 51, 'forest', 'wilderness', 2, $1)`, [fixedId]);
      await pool.query(`INSERT INTO tile_army (x, y, troop, count) VALUES (51, 51, 'archer', 20)`);
      await pool.query(`INSERT INTO wilderness_facilities (x, y, kind, level, status) VALUES (51, 51, 'watchtower', 1, 'active')`);
      const outMarchId = (await pool.query<{ id: string }>(
        `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at)
         VALUES ($1, $2, 60, 60, '{"militia":10}', 'plunder', 'marching', 'player', now() + interval '5 min') RETURNING id`,
        [fromId, fixedId],
      )).rows[0].id;
      const inOwnMarchId = (await pool.query<{ id: string }>(
        `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at)
         VALUES ($1, $2, $3, $4, '{"cavalry":15}', 'transfer', 'marching', 'player', now() + interval '5 min') RETURNING id`,
        [fromId, fromMain, luoyang.x, luoyang.y],
      )).rows[0].id;
      await pool.query(
        `INSERT INTO city_assist (city_id, account_id, from_city_id, troops, initiator) VALUES ($1, $2, $3, '{"pikeman":30}', 'player')`,
        [fixedId, allyId, allyMain],
      );
      await pool.query(`INSERT INTO builds (city_id, kind, level, status) VALUES ($1, 'farm', 1, 'queued')`, [fixedId]);

      const acceptRes = await withTx((c) => respondCityTransferTx(c, toId, c4.transfer.id, true));
      assert.equal(acceptRes.ok && acceptRes.accepted, true);

      // 断言归属、资源建筑保留、created_at 严格晚于接收方主城、无 6h 保护、有 48h 冷却
      const cityAfter = (await pool.query(
        `SELECT account_id, gold, wood, truce_until, transfer_cooldown_until, created_at FROM cities WHERE id = $1`, [fixedId],
      )).rows[0];
      const toMainAfter = (await pool.query(`SELECT created_at FROM cities WHERE id = $1`, [toMain])).rows[0];
      assert.equal(cityAfter.account_id, toId);
      assert.equal(Number(cityAfter.gold), 1000);
      assert.equal(Number(cityAfter.wood), 2000);
      assert.equal(cityAfter.truce_until, null);
      assert.ok(cityAfter.transfer_cooldown_until !== null);
      assert.ok(new Date(cityAfter.created_at).getTime() > new Date(toMainAfter.created_at).getTime());

      // 断言城内驻军 & 野地驻军全部回原主主城、目标城清空
      const targetArmy = await pool.query(`SELECT * FROM city_army WHERE city_id = $1`, [fixedId]);
      assert.equal(targetArmy.rowCount, 0);
      const mainArmy = await pool.query<{ troop: string; count: number }>(`SELECT troop, count FROM city_army WHERE city_id = $1`, [fromMain]);
      const armyMap = Object.fromEntries(mainArmy.rows.map((r) => [r.troop, Number(r.count)]));
      assert.equal(armyMap.militia, 50);
      assert.equal(armyMap.archer, 20);

      // 断言野地释放、望楼毁掉、在外部队归属主城、在途调兵改道 return、协防遣返、建造队列清空
      assert.equal((await pool.query(`SELECT owner_city_id FROM world_tiles WHERE x = 51 AND y = 51`)).rows[0].owner_city_id, null);
      assert.equal((await pool.query(`SELECT * FROM wilderness_facilities WHERE x = 51 AND y = 51`)).rowCount, 0);
      assert.equal((await pool.query(`SELECT from_city_id FROM marches WHERE id = $1`, [outMarchId])).rows[0].from_city_id, fromMain);
      assert.equal((await pool.query(`SELECT purpose FROM marches WHERE id = $1`, [inOwnMarchId])).rows[0].purpose, 'return');
      assert.equal((await pool.query(`SELECT * FROM city_assist WHERE city_id = $1`, [fixedId])).rowCount, 0);
      assert.equal((await pool.query(`SELECT * FROM marches WHERE account_id = $1 AND purpose = 'return'`, [allyId])).rowCount, 1);
      assert.equal((await pool.query(`SELECT * FROM builds WHERE city_id = $1`, [fixedId])).rowCount, 0);

      // 断言洛阳之主联盟与政令保留（同盟内转让）
      const alAfter = (await pool.query(`SELECT luoyang_holder, decree_kind FROM alliances WHERE id = $1`, [alId])).rows[0];
      assert.equal(alAfter.luoyang_holder, true);
      assert.equal(alAfter.decree_kind, 'harvest');

      // 断言联盟频道系统消息与查询历史
      const sysMsg = await pool.query(`SELECT system_event FROM chat_messages WHERE alliance_id = $1 AND system_event->>'kind' = 'alliance_city_transferred'`, [alId]);
      assert.equal(sysMsg.rowCount, 1);
      const list = await loadCityTransfersForAccount(pool, toId);
      assert.equal(list.incoming.length, 0);
      assert.ok(list.history.length >= 1);
    } finally {
      await pool.end();
      await tmp.drop();
    }
  });
});
