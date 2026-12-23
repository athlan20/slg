// 联盟集结单元测试 + 二段行军数据库全流程测试（v167，AISLG-348）。
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import pg from 'pg';
import { Op } from '../common/src/protocol';
import { ensureSchema } from '../common/src/db';
import {
  buildRallySummary,
  interpolateRallyPosition,
  isRallyManager,
  mergeRallyTroops,
  partyStats,
  rallyExpiresAt,
  recallReturnSeconds,
  slowestTravelSeconds,
  splitRallyCaptives,
  splitRallyLosses,
  splitRallyLoot,
  weightedRallyTechBonus,
} from '../common/src/alliance-rally';
import { RALLY_GATHER_TTL_MS } from '../common/src/protocol-alliance-rally';
import { loadArmyFoodUsePerHour } from '../common/src/army-food';
import { heroBusyMarchMap } from '../common/src/hero-db';
import {
  cleanupRalliesForAllianceDisband,
  cleanupRalliesForLostRallyCity,
  countCityRallyDeployments,
  removeMemberFromGatheringRallies,
} from '../common/src/alliance-rally-db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { handleAllianceRallyOp } from '../api/src/handlers-alliance-rally';
import { processAllianceRallies } from '../worker/src/rally-tick';
import { createTempDatabase } from './season-test-db';
import type { HandlerContext } from '../api/src/handlers';
import type { ConnInfo } from '../api/src/connections';

test('集结权限与待命超时（现实时间 2h，不受 time_scale 影响）', () => {
  assert.equal(isRallyManager('leader'), true);
  assert.equal(isRallyManager('vice'), true);
  assert.equal(isRallyManager('member'), false);
  assert.equal(isRallyManager(null), false);

  setTimeScaleCache(50);
  const now = new Date('2026-12-23T06:00:00.000Z');
  assert.equal(rallyExpiresAt(now).getTime() - now.getTime(), RALLY_GATHER_TTL_MS);
  setTimeScaleCache(1);
});

test('集结合并编成：区分已到位与在途统计、冲车占比与集合点行军时长', () => {
  const merged = mergeRallyTroops([
    { id: 'm1', accountId: 'a1', fromCityId: 'c1', troops: { swordsman: 50, siege_ram: 5 } },
    { id: 'm2', accountId: 'a2', fromCityId: 'c2', troops: { swordsman: 30, archer: 10, siege_ram: 5 } },
  ]);
  assert.equal(merged.swordsman, 80);
  assert.equal(partyStats(merged).ramPop, 50);

  const summary = buildRallySummary(
    [
      { troops: { swordsman: 90, siege_ram: 10 }, travelSeconds: 120, status: 'arrived' },
      { troops: { swordsman: 40, siege_ram: 4 }, travelSeconds: 300, status: 'marching_to_rally' },
    ],
    100,
    180,
  );
  assert.equal(summary.totalUnits, 100);
  assert.equal(summary.ramCount, 10);
  assert.equal(summary.estimatedSiegeDamage, 55);
  assert.equal(summary.arrivedCount, 1);
  assert.equal(summary.marchingToRallyCount, 1);
  assert.equal(summary.inTransitUnits, 44);
  assert.equal(summary.inTransitRamCount, 4);
  assert.equal(summary.marchFromRallySeconds, 180);
  assert.equal(slowestTravelSeconds([]), null);
});

test('攻方科技加权、伤亡/掠夺/俘虏分摊与折返坐标插值', () => {
  const tech = weightedRallyTechBonus([
    { units: 100, bonus: { atkPercent: 10, defPercent: 0 } },
    { units: 100, bonus: { atkPercent: 20, defPercent: 6 } },
  ]);
  assert.equal(tech?.atkPercent, 15);
  assert.equal(weightedRallyTechBonus([{ units: 0, bonus: { atkPercent: 10 } }]), null);

  const losses = splitRallyLosses(
    [
      { id: 'lead', accountId: 'a1', fromCityId: 'c1', troops: { swordsman: 10, archer: 3 } },
      { id: 'm2', accountId: 'a2', fromCityId: 'c2', troops: { swordsman: 10 } },
      { id: 'm3', accountId: 'a3', fromCityId: 'c3', troops: { swordsman: 10 } },
    ],
    { swordsman: 5, archer: 1 },
    'lead',
  );
  assert.equal(losses.get('lead')!.swordsman, 3);
  assert.equal(losses.get('m2')!.swordsman, 1);
  assert.equal(losses.get('m3')!.swordsman, 1);

  const loot = splitRallyLoot(
    [{ id: 'lead', carry: 1000 }, { id: 'm2', carry: 3000 }],
    { gold: 10, wood: 100, food: 0, stone: 4, iron: 0 },
    'lead',
  );
  assert.equal(loot.get('lead')!.gold, 3);
  assert.equal(loot.get('m2')!.gold, 7);

  const captives = splitRallyCaptives(
    [{ id: 'lead', units: 20 }, { id: 'm2', units: 40 }],
    {
      porter: 0, militia: 5, scout: 0, pikeman: 0, swordsman: 0, archer: 0, cavalry: 0,
      iron_cavalry: 0, supply_wagon: 0, ballista: 0, siege_ram: 0, yulin_guard: 0,
      danyang_soldier: 0, baimao_soldier: 0, huwei_guard: 0, zhuge_crossbow: 0,
      xiandeng_warrior: 0, hubao_cavalry: 0, xiliang_cavalry: 0,
    },
    'lead',
  );
  assert.equal(captives.get('lead')!.militia, 2);
  assert.equal(captives.get('m2')!.militia, 3);

  const t0 = new Date('2026-12-23T06:00:00.000Z');
  const t1 = new Date('2026-12-23T06:05:00.000Z');
  assert.equal(recallReturnSeconds(t0, t1, new Date('2026-12-23T06:01:30.000Z')), 90);
  assert.deepEqual(interpolateRallyPosition(10, 10, 20, 30, t0, t1, new Date('2026-12-23T06:02:30.000Z')), { x: 15, y: 20 });
});

interface FakeFrame {
  op: number;
  ok?: boolean;
  push?: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message?: string };
}

function makeFakeContext(pool: pg.Pool) {
  const framesByAccount = new Map<string, FakeFrame[]>();
  const push = (accountId: string, frame: FakeFrame) => {
    const list = framesByAccount.get(accountId) ?? [];
    list.push(frame);
    framesByAccount.set(accountId, list);
  };
  const registry = {
    send: (conn: ConnInfo, frame: FakeFrame) => { if (conn.accountId) push(conn.accountId, frame); },
    broadcast: (accountId: string, frame: FakeFrame) => { push(accountId, frame); },
    broadcastAll: () => undefined,
    broadcastAllWhere: () => undefined,
    onlineAccountIds: () => [],
    connectionsOf: () => [],
  } as unknown as HandlerContext['registry'];
  const ctx: HandlerContext = { pool, registry, passwordDisabledHosts: new Set() };
  const send = async (accountId: string, op: number, data?: Record<string, unknown>): Promise<FakeFrame> => {
    const conn: ConnInfo = { accountId, role: 'player', host: 'localhost' } as ConnInfo;
    const before = (framesByAccount.get(accountId) ?? []).length;
    await handleAllianceRallyOp(ctx, conn, op, 1, data);
    const direct = (framesByAccount.get(accountId) ?? []).slice(before).find((f) => !f.push && f.op === op);
    assert.ok(direct, `expected direct response for op=${op}`);
    return direct;
  };
  return { ctx, framesByAccount, send };
}

const TEST_DB_URL = process.env.TEST_DATABASE_URL;

describe('联盟集结二段行军全流程（Temp PG）', { skip: !TEST_DB_URL }, () => {
  test('集合点选择 / 第一段行军推进 / 提前发车折返 / 真实返程 / 合并战斗与易主 / 集合点易主解散', async () => {
    setTimeScaleCache(1);
    const tmp = await createTempDatabase(TEST_DB_URL!, 'rally2');
    const pool = new pg.Pool({ connectionString: tmp.url });
    try {
      await ensureSchema(pool);
      const { send, framesByAccount } = makeFakeContext(pool);

      const mkAcc = async (name: string) =>
        (await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [name])).rows[0].id as string;
      const mkCity = async (accId: string, name: string, x: number, y: number, gov = 6, wall = 1, offset = 0) => {
        const res = await pool.query(
          `INSERT INTO cities (account_id, name, x, y, gold, wood, food, stone, iron, durability, durability_settled_at, created_at)
           VALUES ($1, $2, $3, $4, 50000, 50000, 50000, 50000, 50000, 100, now(), now() + make_interval(secs => $5)) RETURNING id`,
          [accId, name, x, y, offset],
        );
        const cityId = res.rows[0].id as string;
        await pool.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', $2), ($1, 'wall', $3), ($1, 'parade_ground', 5)`, [cityId, gov, wall]);
        await pool.query(
          `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES ($1, $2, 'plain', 'city', 0, $3)
           ON CONFLICT (x, y) DO UPDATE SET kind = 'city', owner_city_id = $3`,
          [x, y, cityId],
        );
        return cityId;
      };
      const addArmy = async (cityId: string, troops: Record<string, number>) => {
        for (const [t, c] of Object.entries(troops)) {
          await pool.query(`INSERT INTO city_army (city_id, troop, count) VALUES ($1, $2, $3)`, [cityId, t, c]);
        }
      };

      const leader = await mkAcc('leader');
      const m2 = await mkAcc('member2');
      const m3 = await mkAcc('member3');
      const m4 = await mkAcc('member4');
      const m5 = await mkAcc('member5');
      const m6 = await mkAcc('member6');
      const enemy = await mkAcc('enemy');
      const assistAlly = await mkAcc('assistAlly');

      const alId = (await pool.query(`INSERT INTO alliances (name, leader_id) VALUES ('二段盟', $1) RETURNING id`, [leader])).rows[0].id as string;
      await pool.query(
        `INSERT INTO alliance_members (account_id, alliance_id, role) VALUES
         ($1,$7,'leader'),($2,$7,'member'),($3,$7,'member'),($4,$7,'member'),($5,$7,'member'),($6,$7,'member')`,
        [leader, m2, m3, m4, m5, m6, alId],
      );

      const cLeaderMain = await mkCity(leader, '盟主主城', 10, 10, 9, 1, 0);
      const cLeaderStage = await mkCity(leader, '盟主前线', 25, 25, 9, 1, 10);
      const c2 = await mkCity(m2, '成员2城', 12, 10, 6);
      const c3 = await mkCity(m3, '成员3城', 20, 10, 6);
      const c4 = await mkCity(m4, '成员4城', 11, 10, 6);
      const c5 = await mkCity(m5, '成员5城', 11, 11, 6);
      const c6 = await mkCity(m6, '成员6城', 11, 12, 6);
      const enemyMain = await mkCity(enemy, '敌主城', 30, 30, 6, 1, 0);
      const enemyBranch = await mkCity(enemy, '敌分城', 32, 30, 3, 2, 10);
      const enemyBranch2 = await mkCity(enemy, '敌分城2', 35, 30, 3, 1, 20);
      const enemyBranch3 = await mkCity(enemy, '敌分城3', 38, 30, 3, 1, 30);
      await pool.query(`INSERT INTO world_tiles (x, y, terrain, kind, level) VALUES (5, 5, 'forest', 'wilderness', 2)`);

      await addArmy(cLeaderMain, { swordsman: 100 });
      await addArmy(cLeaderStage, { swordsman: 100, archer: 100, siege_ram: 20 });
      await addArmy(c2, { swordsman: 100, archer: 100, siege_ram: 20 });
      await addArmy(c3, { swordsman: 50, archer: 50 });
      await addArmy(c4, { swordsman: 50 });
      await addArmy(c5, { swordsman: 50 });
      await addArmy(c6, { swordsman: 50 });
      await addArmy(enemyBranch, { militia: 10 });
      await addArmy(enemyBranch2, { militia: 10 });
      await addArmy(enemyMain, { militia: 50 });
      const heroId = (await pool.query(
        `INSERT INTO account_heroes (account_id, name, famous, level, lead, force, wit, exp)
         VALUES ($1, '关羽', false, 1, 50, 50, 20, 0) RETURNING id`,
        [leader],
      )).rows[0].id as string;

      const assistCity = await mkCity(assistAlly, '协防城', 40, 40, 5);
      await pool.query(`INSERT INTO city_assist (city_id, account_id, from_city_id, troops, initiator) VALUES ($1, $2, $3, '{"militia": 5}'::jsonb, 'player')`, [enemyBranch, assistAlly, assistCity]);

      // 1) 权限与目标限制
      assert.equal((await send(m2, Op.ALLIANCE_RALLY_CREATE, { x: 32, y: 30, task: 'occupy' })).error?.code, 'RALLY_FORBIDDEN');
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 30, y: 30, task: 'plunder' })).error?.code, 'RALLY_TARGET_INVALID');
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 5, y: 5, task: 'plunder' })).error?.code, 'RALLY_TARGET_INVALID');
      // 非本人集合点被拒
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 32, y: 30, task: 'occupy', fromCityId: c2 })).error?.code, 'INVALID_PARAMS');

      // 2) 创建集结并指定集合点 cLeaderStage（盟主暂不出兵）
      const rNoArr = await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 35, y: 30, task: 'plunder', fromCityId: cLeaderStage });
      assert.equal(rNoArr.ok, true);
      const rNoArrData = rNoArr.data!.rally as { id: string; rallyCityId: string; rallyX: number; rallyY: number };
      assert.equal(rNoArrData.rallyCityId, cLeaderStage);
      assert.equal(rNoArrData.rallyX, 25);
      assert.equal(rNoArrData.rallyY, 25);

      // 远程成员加入 → 第一段 marching_to_rally，未到位时不可发车（RALLY_NO_ARRIVED_MEMBERS）
      const joinRemote = await send(m2, Op.ALLIANCE_RALLY_JOIN, { rallyId: rNoArrData.id, troops: { swordsman: 10 } });
      assert.equal(joinRemote.ok, true);
      assert.equal(((joinRemote.data!.rally as { members: Array<{ status: string }> }).members[0]).status, 'marching_to_rally');
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_LAUNCH, { rallyId: rNoArrData.id })).error?.code, 'RALLY_NO_ARRIVED_MEMBERS');

      // 退出在途成员 → 必须产生真实返程行军（不瞬移入城）
      const leaveRes = await send(m2, Op.ALLIANCE_RALLY_LEAVE, { rallyId: rNoArrData.id });
      assert.equal(leaveRes.ok, true);
      assert.ok(leaveRes.data!.returning);
      const m2Army = await pool.query(`SELECT count FROM city_army WHERE city_id = $1 AND troop = 'swordsman'`, [c2]);
      assert.equal(Number(m2Army.rows[0].count), 90);
      await pool.query(`DELETE FROM marches WHERE account_id = $1`, [m2]);
      await pool.query(`UPDATE city_army SET count = 100 WHERE city_id = $1 AND troop = 'swordsman'`, [c2]);

      // 超时解散测试
      await pool.query(`UPDATE alliance_rallies SET expires_at = now() - interval '1 second' WHERE id = $1`, [rNoArrData.id]);
      assert.equal((await processAllianceRallies(pool)).expired, 1);

      // 3) 主集结：盟主从集合点本城参战（立即 arrived），m2 赶往集合点后由 Worker 推进 arrived，m3 仍在途
      const r1Res = await send(leader, Op.ALLIANCE_RALLY_CREATE, {
        x: 32, y: 30, task: 'occupy', fromCityId: cLeaderStage,
        cityId: cLeaderStage, troops: { swordsman: 60, archer: 60, siege_ram: 10 }, heroId,
      });
      assert.equal(r1Res.ok, true);
      const r1 = r1Res.data!.rally as { id: string; members: Array<{ status: string }> };
      assert.equal(r1.members[0].status, 'arrived');
      assert.equal(await countCityRallyDeployments(pool, cLeaderStage), 1);
      const c = await pool.connect();
      try {
        assert.ok((await loadArmyFoodUsePerHour(c, cLeaderStage)) > 0);
        assert.equal((await heroBusyMarchMap(c, leader)).get(heroId), `rally:${r1.id}`);
      } finally {
        c.release();
      }

      // 加入 m2（推进至 arrived）、m3（留在 marching_to_rally 测试提前发车自动折返）
      assert.equal((await send(m2, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1.id, troops: { swordsman: 40, archer: 40, siege_ram: 10 } })).ok, true);
      assert.equal((await send(m3, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1.id, troops: { swordsman: 20 } })).ok, true);
      assert.equal((await send(m4, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1.id, troops: { swordsman: 20 } })).ok, true);
      assert.equal((await send(m5, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1.id, troops: { swordsman: 20 } })).ok, true);
      assert.equal((await send(m6, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1.id, troops: { swordsman: 20 } })).error?.code, 'RALLY_FULL');
      assert.equal((await send(m2, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1.id, troops: { swordsman: 5 } })).error?.code, 'RALLY_ALREADY_JOINED');
      assert.equal((await send(m2, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1.id, troops: { swordsman: 5 }, heroId })).error?.code, 'RALLY_FORBIDDEN');

      // 踢出 m5、m4 自行退出 → 真实返程
      assert.ok((await send(leader, Op.ALLIANCE_RALLY_KICK, { rallyId: r1.id, accountId: m5 })).data!.returning);
      assert.ok((await send(m4, Op.ALLIANCE_RALLY_LEAVE, { rallyId: r1.id })).data!.returning);

      // 让 m2 的第一段到点 -> Worker 推进为 arrived
      await pool.query(`UPDATE alliance_rally_members SET gather_arrive_at = now() - interval '1 second' WHERE rally_id = $1 AND account_id = $2`, [r1.id, m2]);
      assert.equal((await processAllianceRallies(pool)).arrived, 1);

      // 待命期守方无预警
      assert.equal((framesByAccount.get(enemy) ?? []).filter((f) => f.op === Op.PUSH_ATTACK_WARNING).length, 0);

      // 4) 方案 A 提前发车：leader+m2 已到位出发，m3 仍在途 → 自动折返（returnedCount=1）
      const launchRes = await send(leader, Op.ALLIANCE_RALLY_LAUNCH, { rallyId: r1.id });
      assert.equal(launchRes.ok, true);
      assert.equal(launchRes.data!.returnedCount, 1);
      const m3Ret = await pool.query(`SELECT id FROM marches WHERE account_id = $1 AND purpose = 'return' AND status = 'marching'`, [m3]);
      assert.equal(m3Ret.rowCount, 1);

      const enemyWarnings = (framesByAccount.get(enemy) ?? []).filter((f) => f.op === Op.PUSH_ATTACK_WARNING);
      assert.equal(enemyWarnings.length, 1);
      assert.deepEqual(enemyWarnings[0].data?.rally, { allianceId: alId, allianceName: '二段盟', memberCount: 2 });
      assert.equal((enemyWarnings[0].data?.attacker as { cityId: string }).cityId, cLeaderStage);
      assert.equal((framesByAccount.get(assistAlly) ?? []).filter((f) => f.op === Op.PUSH_ATTACK_WARNING).length, 1);

      // 发车后不可单独退出
      assert.equal((await send(m2, Op.ALLIANCE_RALLY_LEAVE, { rallyId: r1.id })).error?.code, 'RALLY_INVALID_STATUS');

      // 5) 落地合并战斗结算
      await pool.query(`UPDATE alliance_rallies SET arrive_at = now() - interval '1 second' WHERE id = $1`, [r1.id]);
      assert.equal((await processAllianceRallies(pool)).resolved, 1);
      const bAfter = await pool.query(`SELECT durability, account_id FROM cities WHERE id = $1`, [enemyBranch]);
      assert.ok(Number(bAfter.rows[0].durability) < 100);
      assert.equal((await pool.query(`SELECT id FROM battle_reports WHERE kind = 'pvp_conquest' AND account_id = ANY($1::uuid[])`, [[leader, m2]])).rowCount, 2);

      // 6) 集合点分城易主 → 自动解散并让全员返程
      const rLost = await send(leader, Op.ALLIANCE_RALLY_CREATE, {
        x: 38, y: 30, task: 'plunder', fromCityId: cLeaderStage,
        cityId: cLeaderStage, troops: { swordsman: 10 },
      });
      assert.equal(rLost.ok, true);
      const rLostId = (rLost.data!.rally as { id: string }).id;
      assert.equal((await send(m6, Op.ALLIANCE_RALLY_JOIN, { rallyId: rLostId, troops: { swordsman: 10 } })).ok, true);
      const lc = await pool.connect();
      try {
        await lc.query('BEGIN');
        const lost = await cleanupRalliesForLostRallyCity(lc, cLeaderStage);
        assert.equal(lost.length, 1);
        await lc.query('COMMIT');
      } finally {
        lc.release();
      }
      assert.equal((await pool.query(`SELECT status FROM alliance_rallies WHERE id = $1`, [rLostId])).rows[0].status, 'disbanded');
      // 盟主本城与 m6 均生成了返程行军
      assert.ok((await pool.query(`SELECT id FROM marches WHERE account_id = $1 AND purpose = 'return'`, [leader])).rowCount! >= 1);
      assert.ok((await pool.query(`SELECT id FROM marches WHERE account_id = $1 AND purpose = 'return'`, [m6])).rowCount! >= 1);

      // 7) 整体撤回 & 盟主本城退兵
      const rRec = await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 35, y: 30, task: 'plunder', fromCityId: cLeaderStage, cityId: cLeaderStage, troops: { swordsman: 10 } });
      const rRecId = (rRec.data!.rally as { id: string }).id;
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_LAUNCH, { rallyId: rRecId })).ok, true);
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_RECALL, { rallyId: rRecId })).ok, true);
      assert.equal((await pool.query(`SELECT status FROM alliance_rallies WHERE id = $1`, [rRecId])).rows[0].status, 'recalled');

      // 盟主离开/解散清理
      const rDis = await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 35, y: 30, task: 'plunder', fromCityId: cLeaderStage, cityId: cLeaderStage, troops: { swordsman: 10 } });
      assert.equal(rDis.ok, true);
      const dc = await pool.connect();
      try {
        await dc.query('BEGIN');
        await removeMemberFromGatheringRallies(dc, alId, m6);
        await cleanupRalliesForAllianceDisband(dc, alId);
        await dc.query('COMMIT');
      } finally {
        dc.release();
      }
      void enemyBranch2;
      void enemyBranch3;
    } finally {
      await pool.end();
      await tmp.drop();
    }
  });
});
