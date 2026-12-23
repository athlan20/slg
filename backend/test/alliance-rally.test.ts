// 联盟集结单元测试 + 数据库事务全流程测试（v167，AISLG-348）。
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import pg from 'pg';
import { Op } from '../common/src/protocol';
import { ensureSchema } from '../common/src/db';
import {
  buildRallySummary,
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
  countCityRallyDeployments,
  removeMemberFromGatheringRallies,
} from '../common/src/alliance-rally-db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { handleAllianceRallyOp } from '../api/src/handlers-alliance-rally';
import { processAllianceRallies } from '../worker/src/rally-tick';
import { createTempDatabase } from './season-test-db';
import type { HandlerContext } from '../api/src/handlers';
import type { ConnInfo } from '../api/src/connections';

// ---- 纯规则单元测试 ----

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

test('集结合并编成、冲车占比与最慢行军时长', () => {
  const merged = mergeRallyTroops([
    { id: 'm1', accountId: 'a1', fromCityId: 'c1', troops: { swordsman: 50, siege_ram: 5 } },
    { id: 'm2', accountId: 'a2', fromCityId: 'c2', troops: { swordsman: 30, archer: 10, siege_ram: 5 } },
  ]);
  assert.equal(merged.swordsman, 80);
  assert.equal(merged.archer, 10);
  assert.equal(merged.siege_ram, 10);

  const stats = partyStats(merged);
  assert.equal(stats.units, 100);
  assert.equal(stats.ramCount, 10);
  assert.equal(stats.ramPop, 50);
  assert.equal(stats.population, 140);

  const summary = buildRallySummary(
    [
      { troops: { swordsman: 50, siege_ram: 5 }, travelSeconds: 120 },
      { troops: { swordsman: 30, archer: 10, siege_ram: 5 }, travelSeconds: 300 },
    ],
    100,
  );
  assert.equal(summary.totalUnits, 100);
  assert.equal(summary.ramCount, 10);
  assert.equal(summary.estimatedSiegeDamage, 55);
  assert.equal(summary.estimatedRamBonus, 15);
  assert.equal(summary.estimatedWavesFullWall, 2);
  assert.equal(summary.estimatedWavesCurrent, 2);
  assert.equal(summary.slowestTravelSeconds, 300);
  assert.equal(slowestTravelSeconds([]), null);
});

test('攻方兵力加权科技乘数', () => {
  const tech = weightedRallyTechBonus([
    { units: 100, bonus: { atkPercent: 10, defPercent: 0 } },
    { units: 100, bonus: { atkPercent: 20, defPercent: 6 } },
  ]);
  assert.ok(tech);
  assert.equal(tech.atkPercent, 15);
  assert.equal(tech.defPercent, 3);
  assert.equal(weightedRallyTechBonus([{ units: 0, bonus: { atkPercent: 10 } }]), null);
});

test('伤亡按同兵种数量比例分摊，余数归主攻且严格守恒', () => {
  const parties = [
    { id: 'lead', accountId: 'a1', fromCityId: 'c1', troops: { swordsman: 10, archer: 3 } },
    { id: 'm2', accountId: 'a2', fromCityId: 'c2', troops: { swordsman: 10 } },
    { id: 'm3', accountId: 'a3', fromCityId: 'c3', troops: { swordsman: 10 } },
  ];
  const losses = splitRallyLosses(parties, { swordsman: 5, archer: 1 }, 'lead');
  // 5 刀盾分给 3 个各 10：每人 floor(5*10/30)=1，余数 2 归 lead -> lead=3, m2=1, m3=1
  assert.equal(losses.get('lead')!.swordsman, 3);
  assert.equal(losses.get('m2')!.swordsman, 1);
  assert.equal(losses.get('m3')!.swordsman, 1);
  assert.equal(losses.get('lead')!.archer, 1);
  assert.equal(losses.get('m2')!.archer, 0);
});

test('掠夺资源按幸存负重比例分摊，俘虏按单位数分摊', () => {
  const loot = splitRallyLoot(
    [
      { id: 'lead', carry: 1000 },
      { id: 'm2', carry: 3000 },
    ],
    { gold: 10, wood: 100, food: 0, stone: 4, iron: 0 },
    'lead',
  );
  // gold=10: lead floor(2.5)=2 + rem 1 = 3, m2 floor(7.5)=7
  assert.equal(loot.get('lead')!.gold, 3);
  assert.equal(loot.get('m2')!.gold, 7);
  assert.equal(loot.get('lead')!.wood, 25);
  assert.equal(loot.get('m2')!.wood, 75);
  assert.equal(loot.get('lead')!.stone, 1);
  assert.equal(loot.get('m2')!.stone, 3);

  // 全 0 负重返回全 0
  const zeroLoot = splitRallyLoot([{ id: 'lead', carry: 0 }], { gold: 100, wood: 0, food: 0, stone: 0, iron: 0 }, 'lead');
  assert.equal(zeroLoot.get('lead')!.gold, 0);

  const captives = splitRallyCaptives(
    [
      { id: 'lead', units: 20 },
      { id: 'm2', units: 40 },
    ],
    {
      porter: 0, militia: 5, scout: 0, pikeman: 0, swordsman: 0, archer: 0, cavalry: 0,
      iron_cavalry: 0, supply_wagon: 0, ballista: 0, siege_ram: 0, yulin_guard: 0,
      danyang_soldier: 0, baimao_soldier: 0, huwei_guard: 0, zhuge_crossbow: 0,
      xiandeng_warrior: 0, hubao_cavalry: 0, xiliang_cavalry: 0,
    },
    'lead',
  );
  assert.equal(captives.get('lead')!.militia, 2); // floor(5*20/60)=1 + rem 1
  assert.equal(captives.get('m2')!.militia, 3);
});

test('撤回折返时长钳制在至少 1 秒与总时长之间', () => {
  const start = new Date('2026-12-23T06:00:00.000Z');
  const arrive = new Date('2026-12-23T06:05:00.000Z');
  assert.equal(recallReturnSeconds(start, arrive, start), 1);
  assert.equal(recallReturnSeconds(start, arrive, new Date('2026-12-23T06:01:30.000Z')), 90);
  assert.equal(recallReturnSeconds(start, arrive, new Date('2026-12-23T06:10:00.000Z')), 300);
});

// ---- 数据库事务全流程集成测试 ----

interface FakeFrame {
  op: number;
  ok?: boolean;
  push?: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message?: string };
}

function makeFakeContext(pool: pg.Pool): {
  ctx: HandlerContext;
  framesByAccount: Map<string, FakeFrame[]>;
  send: (accountId: string, op: number, data?: Record<string, unknown>) => Promise<FakeFrame>;
} {
  const framesByAccount = new Map<string, FakeFrame[]>();
  const push = (accountId: string, frame: FakeFrame) => {
    const list = framesByAccount.get(accountId) ?? [];
    list.push(frame);
    framesByAccount.set(accountId, list);
  };
  const registry = {
    send: (conn: ConnInfo, frame: FakeFrame) => {
      if (conn.accountId) push(conn.accountId, frame);
    },
    broadcast: (accountId: string, frame: FakeFrame) => {
      push(accountId, frame);
    },
    broadcastAll: () => undefined,
    broadcastAllWhere: () => undefined,
    onlineAccountIds: () => [],
    connectionsOf: () => [],
  } as unknown as HandlerContext['registry'];
  const ctx: HandlerContext = {
    pool,
    registry,
    passwordDisabledHosts: new Set(),
  };
  const send = async (accountId: string, op: number, data?: Record<string, unknown>): Promise<FakeFrame> => {
    const conn: ConnInfo = { accountId, role: 'player', host: 'localhost' } as ConnInfo;
    const before = (framesByAccount.get(accountId) ?? []).length;
    await handleAllianceRallyOp(ctx, conn, op, 1, data);
    const after = framesByAccount.get(accountId) ?? [];
    const direct = after.slice(before).find((f) => !f.push && f.op === op);
    assert.ok(direct, `expected direct response for op=${op}`);
    return direct;
  };
  return { ctx, framesByAccount, send };
}

const TEST_DB_URL = process.env.TEST_DATABASE_URL;

describe('联盟集结数据库全流程（Temp PG）', { skip: !TEST_DB_URL }, () => {
  test('权限 / 上限 / 目标校验 / 锁兵校场耗粮 / 超时解散 / 发车预警 / 撤回 / 落地合并战斗与分摊 / 失效折返', async () => {
    setTimeScaleCache(1);
    const tmp = await createTempDatabase(TEST_DB_URL!, 'rally');
    const pool = new pg.Pool({ connectionString: tmp.url });
    try {
      await ensureSchema(pool);
      const { send, framesByAccount } = makeFakeContext(pool);

      const mkAcc = async (name: string) => {
        const res = await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [name]);
        return res.rows[0].id as string;
      };
      const mkCity = async (accId: string, name: string, x: number, y: number, gov = 6, wall = 1, createdOffsetSec = 0) => {
        const res = await pool.query(
          `INSERT INTO cities (account_id, name, x, y, gold, wood, food, stone, iron, durability, durability_settled_at, created_at)
           VALUES ($1, $2, $3, $4, 50000, 50000, 50000, 50000, 50000, 100, now(), now() + make_interval(secs => $5))
           RETURNING id`,
          [accId, name, x, y, createdOffsetSec],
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

      const alRes = await pool.query(`INSERT INTO alliances (name, leader_id) VALUES ('测试盟', $1) RETURNING id`, [leader]);
      const alId = alRes.rows[0].id as string;
      await pool.query(
        `INSERT INTO alliance_members (account_id, alliance_id, role) VALUES
         ($1, $7, 'leader'), ($2, $7, 'member'), ($3, $7, 'member'), ($4, $7, 'member'), ($5, $7, 'member'), ($6, $7, 'member')`,
        [leader, m2, m3, m4, m5, m6, alId],
      );

      const cLeader = await mkCity(leader, '盟主城', 10, 10, 9);
      const c2 = await mkCity(m2, '成员2城', 12, 10, 6);
      const c3 = await mkCity(m3, '成员3城', 20, 10, 6); // 更远 -> 最慢
      const c4 = await mkCity(m4, '成员4城', 11, 10, 6);
      const c5 = await mkCity(m5, '成员5城', 11, 11, 6);
      const c6 = await mkCity(m6, '成员6城', 11, 12, 6);
      const enemyMain = await mkCity(enemy, '敌主城', 30, 30, 6, 1, 0);
      const enemyBranch = await mkCity(enemy, '敌分城', 32, 30, 3, 2, 10);
      const enemyBranch2 = await mkCity(enemy, '敌分城2', 35, 30, 3, 1, 20);
      const enemyBranch3 = await mkCity(enemy, '敌分城3', 38, 30, 3, 1, 30);

      // 给野地格
      await pool.query(`INSERT INTO world_tiles (x, y, terrain, kind, level) VALUES (5, 5, 'forest', 'wilderness', 2)`);

      // 给兵 & 武将
      await addArmy(cLeader, { swordsman: 100, archer: 100, siege_ram: 20 });
      await addArmy(c2, { swordsman: 100, archer: 100, siege_ram: 20 });
      await addArmy(c3, { swordsman: 50, archer: 50 });
      await addArmy(c4, { swordsman: 50 });
      await addArmy(c5, { swordsman: 50 });
      await addArmy(c6, { swordsman: 50 });
      await addArmy(enemyBranch, { militia: 10 });
      await addArmy(enemyBranch2, { militia: 10 });
      await addArmy(enemyMain, { militia: 50 });
      const heroRes = await pool.query(
        `INSERT INTO account_heroes (account_id, name, famous, level, lead, force, wit, exp)
         VALUES ($1, '关羽', false, 1, 50, 50, 20, 0) RETURNING id`,
        [leader],
      );
      const heroId = heroRes.rows[0].id as string;

      // 敌方协防
      const assistCity = await mkCity(assistAlly, '协防城', 40, 40, 5);
      await pool.query(`INSERT INTO city_assist (city_id, account_id, from_city_id, troops, initiator) VALUES ($1, $2, $3, '{"militia": 5}'::jsonb, 'player')`, [enemyBranch, assistAlly, assistCity]);

      // 1) 权限校验：普通成员不能创建集结
      const forbid = await send(m2, Op.ALLIANCE_RALLY_CREATE, { x: 32, y: 30, task: 'occupy' });
      assert.equal(forbid.ok, false);
      assert.equal(forbid.error?.code, 'RALLY_FORBIDDEN');

      // 2) 目标校验：拒绝敌主城、野地、自己城池
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 30, y: 30, task: 'plunder' })).error?.code, 'RALLY_TARGET_INVALID');
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 5, y: 5, task: 'plunder' })).error?.code, 'RALLY_TARGET_INVALID');
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 10, y: 10, task: 'plunder' })).error?.code, 'RALLY_TARGET_INVALID');

      // 3) 盟主创建 2 个进行中集结（第 3 个返回 RALLY_LIMIT）
      const r1Res = await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 32, y: 30, task: 'occupy', cityId: cLeader, troops: { swordsman: 60, archer: 60, siege_ram: 10 }, heroId });
      assert.equal(r1Res.ok, true);
      const r1Id = (r1Res.data!.rally as { id: string }).id;

      // 待命期不应推送守方预警！
      assert.equal((framesByAccount.get(enemy) ?? []).filter((f) => f.op === Op.PUSH_ATTACK_WARNING).length, 0);

      // 校验校场占用、耗粮（野外口径）与武将占用
      assert.equal(await countCityRallyDeployments(pool, cLeader), 1);
      const busyClient = await pool.connect();
      try {
        const foodWithRally = await loadArmyFoodUsePerHour(busyClient, cLeader);
        assert.ok(foodWithRally > 0);
        const busy = await heroBusyMarchMap(busyClient, leader);
        assert.equal(busy.get(heroId), `rally:${r1Id}`);
      } finally {
        busyClient.release();
      }

      const r2Res = await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 35, y: 30, task: 'plunder' });
      assert.equal(r2Res.ok, true);
      const r2Id = (r2Res.data!.rally as { id: string }).id;

      const r3Res = await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 38, y: 30, task: 'plunder' });
      assert.equal(r3Res.ok, false);
      assert.equal(r3Res.error?.code, 'RALLY_LIMIT');

      // 4) 空集结不能发车
      const emptyLaunch = await send(leader, Op.ALLIANCE_RALLY_LAUNCH, { rallyId: r2Id });
      assert.equal(emptyLaunch.ok, false);
      assert.equal(emptyLaunch.error?.code, 'RALLY_EMPTY');

      // 5) 普通成员不能带将参战
      const badHeroJoin = await send(m2, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1Id, troops: { swordsman: 10 }, heroId });
      assert.equal(badHeroJoin.ok, false);
      assert.equal(badHeroJoin.error?.code, 'RALLY_FORBIDDEN');

      // 6) 满 5 支上限与每人限 1 支
      assert.equal((await send(m2, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1Id, troops: { swordsman: 40, archer: 40, siege_ram: 10 } })).ok, true);
      assert.equal((await send(m2, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1Id, troops: { swordsman: 5 } })).error?.code, 'RALLY_ALREADY_JOINED');
      assert.equal((await send(m3, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1Id, troops: { swordsman: 20 } })).ok, true);
      assert.equal((await send(m4, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1Id, troops: { swordsman: 20 } })).ok, true);
      assert.equal((await send(m5, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1Id, troops: { swordsman: 20 } })).ok, true);
      assert.equal((await send(m6, Op.ALLIANCE_RALLY_JOIN, { rallyId: r1Id, troops: { swordsman: 20 } })).error?.code, 'RALLY_FULL');

      // 7) 待命期踢出退兵、退出退兵、超时解散
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_KICK, { rallyId: r1Id, accountId: m5 })).ok, true);
      const m5After = await pool.query(`SELECT count FROM city_army WHERE city_id = $1 AND troop = 'swordsman'`, [c5]);
      assert.equal(Number(m5After.rows[0].count), 50);

      assert.equal((await send(m4, Op.ALLIANCE_RALLY_LEAVE, { rallyId: r1Id })).ok, true);
      const m4After = await pool.query(`SELECT count FROM city_army WHERE city_id = $1 AND troop = 'swordsman'`, [c4]);
      assert.equal(Number(m4After.rows[0].count), 50);

      // 测试待命超时自动解散
      await pool.query(`UPDATE alliance_rallies SET expires_at = now() - interval '1 second' WHERE id = $1`, [r2Id]);
      const tickExp = await processAllianceRallies(pool);
      assert.equal(tickExp.expired, 1);

      // 8) 发起总攻 -> 统一 arriveAt + 发车瞬间推送带 rally 标识的预警
      const launchRes = await send(leader, Op.ALLIANCE_RALLY_LAUNCH, { rallyId: r1Id });
      assert.equal(launchRes.ok, true);
      const enemyWarnings = (framesByAccount.get(enemy) ?? []).filter((f) => f.op === Op.PUSH_ATTACK_WARNING);
      assert.equal(enemyWarnings.length, 1);
      assert.deepEqual(enemyWarnings[0].data?.rally, { allianceId: alId, allianceName: '测试盟', memberCount: 3 });
      const assistWarnings = (framesByAccount.get(assistAlly) ?? []).filter((f) => f.op === Op.PUSH_ATTACK_WARNING);
      assert.equal(assistWarnings.length, 1);

      // 9) 发车后普通成员不可单独退出
      const leaveWhileMarching = await send(m2, Op.ALLIANCE_RALLY_LEAVE, { rallyId: r1Id });
      assert.equal(leaveWhileMarching.ok, false);
      assert.equal(leaveWhileMarching.error?.code, 'RALLY_INVALID_STATUS');

      // 10) 落地合并战斗结算（pvp_conquest 未换主扣城防 + 50% 掠夺分摊 + 各自战报与返程）
      await pool.query(`UPDATE alliance_rallies SET arrive_at = now() - interval '1 second' WHERE id = $1`, [r1Id]);
      const tickRes = await processAllianceRallies(pool);
      assert.equal(tickRes.resolved, 1);

      const branchAfter = await pool.query(`SELECT durability, account_id FROM cities WHERE id = $1`, [enemyBranch]);
      assert.ok(Number(branchAfter.rows[0].durability) < 100);
      assert.equal(branchAfter.rows[0].account_id, enemy); // 1 波未归零

      // 每个参战者都收到一份战报，且有返程行军
      const reports = await pool.query(`SELECT account_id FROM battle_reports WHERE kind = 'pvp_conquest' AND account_id = ANY($1::uuid[])`, [[leader, m2, m3]]);
      assert.equal(reports.rowCount, 3);
      const returns = await pool.query(`SELECT account_id FROM marches WHERE purpose = 'return' AND status = 'marching' AND account_id = ANY($1::uuid[])`, [[leader, m2, m3]]);
      assert.equal(returns.rowCount, 3);

      // 11) 整体撤回测试 + 落地易主测试 + 落地失效（盟友）全员 aborted 折返
      const r4Res = await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 35, y: 30, task: 'plunder', cityId: cLeader, troops: { swordsman: 10 } });
      assert.equal(r4Res.ok, true);
      const r4Id = (r4Res.data!.rally as { id: string }).id;
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_LAUNCH, { rallyId: r4Id })).ok, true);
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_RECALL, { rallyId: r4Id })).ok, true);
      const recalled = await pool.query(`SELECT status FROM alliance_rallies WHERE id = $1`, [r4Id]);
      assert.equal(recalled.rows[0].status, 'recalled');

      // 落地易主：把 enemyBranch2 城防设为 20，集结 occupy 一波打爆 -> 易主给 leader
      await pool.query(`UPDATE cities SET durability = 20, truce_until = NULL WHERE id = $1`, [enemyBranch2]);
      const rCap = await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 35, y: 30, task: 'occupy', cityId: cLeader, troops: { swordsman: 20, archer: 20 } });
      assert.equal(rCap.ok, true);
      const rCapId = (rCap.data!.rally as { id: string }).id;
      assert.equal((await send(m2, Op.ALLIANCE_RALLY_JOIN, { rallyId: rCapId, troops: { swordsman: 20 } })).ok, true);
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_LAUNCH, { rallyId: rCapId })).ok, true);
      await pool.query(`UPDATE alliance_rallies SET arrive_at = now() - interval '1 second' WHERE id = $1`, [rCapId]);
      await processAllianceRallies(pool);
      const branch2After = await pool.query(`SELECT account_id FROM cities WHERE id = $1`, [enemyBranch2]);
      assert.equal(branch2After.rows[0].account_id, leader);

      // 落地失效：发起后目标进入免战 -> 全员 aborted 返程
      const rAbort = await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 38, y: 30, task: 'plunder', cityId: cLeader, troops: { swordsman: 10 } });
      assert.equal(rAbort.ok, true);
      const rAbortId = (rAbort.data!.rally as { id: string }).id;
      assert.equal((await send(leader, Op.ALLIANCE_RALLY_LAUNCH, { rallyId: rAbortId })).ok, true);
      await pool.query(`UPDATE cities SET truce_until = now() + interval '1 hour' WHERE id = $1`, [enemyBranch3]);
      await pool.query(`UPDATE alliance_rallies SET arrive_at = now() - interval '1 second' WHERE id = $1`, [rAbortId]);
      await processAllianceRallies(pool);
      const abortedEv = await pool.query(`SELECT detail->>'outcome' AS outcome FROM events WHERE account_id = $1 AND build_id = $2 AND type = 'march_completed'`, [leader, rAbortId]);
      assert.equal(abortedEv.rows[0].outcome, 'aborted');

      // 退盟自动移除待命成员并退兵
      const r5Res = await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 35, y: 30, task: 'plunder' }).catch(() => null);
      void r5Res;
      await pool.query(`UPDATE cities SET truce_until = NULL WHERE id = $1`, [enemyBranch3]);
      const r5 = await send(leader, Op.ALLIANCE_RALLY_CREATE, { x: 38, y: 30, task: 'plunder' });
      assert.equal(r5.ok, true);
      const r5Id = (r5.data!.rally as { id: string }).id;
      assert.equal((await send(m6, Op.ALLIANCE_RALLY_JOIN, { rallyId: r5Id, troops: { swordsman: 10 } })).ok, true);
      const cClient = await pool.connect();
      try {
        await cClient.query('BEGIN');
        await removeMemberFromGatheringRallies(cClient, alId, m6);
        await cleanupRalliesForAllianceDisband(cClient, alId);
        await cClient.query('COMMIT');
      } finally {
        cClient.release();
      }
      const m6Final = await pool.query(`SELECT count FROM city_army WHERE city_id = $1 AND troop = 'swordsman'`, [c6]);
      assert.equal(Number(m6Final.rows[0].count), 50);
    } finally {
      await pool.end();
      await tmp.drop();
    }
  });
});
