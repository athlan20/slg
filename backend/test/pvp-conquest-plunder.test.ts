import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { listBattleReports } from '../common/src/battle-db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { armyCarryCapacity } from '../common/src/troops';
import { loadByCarry } from '../common/src/plunder';
import { pvpConquestPartialPlunderPool, pvpPlunderPool } from '../common/src/protection';
import { processDueMarches } from '../worker/src/world-tick';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const url = process.env.TEST_DATABASE_URL;
const MINUTE = 60_000;
const HOUR = 3_600_000;

describe('占领攻破未换主 50% 阶段性掠夺（AISLG-346，需 TEST_DATABASE_URL）', { skip: !url }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;
  let attacker: string;
  let defender: string;
  let fromCity: string;
  let defenderMain: string;
  let nextX = 200;

  async function makeAccount(name: string): Promise<string> {
    return (await pool.query(
      'INSERT INTO accounts(username, password_hash, newbie_until) VALUES ($1, $2, NULL) RETURNING id',
      [name, 'x'],
    )).rows[0].id as string;
  }

  async function makeCity(
    account: string,
    gov: number,
    res = { gold: 0, wood: 0, food: 0, stone: 0, iron: 0 },
    warehouse = 0,
  ): Promise<{ id: string; x: number }> {
    const x = nextX++;
    const city = await pool.query(
      `INSERT INTO cities(account_id, name, gold, wood, food, stone, iron, x, y, created_at, settled_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 120, now() + $8::int * interval '1 second', now() + interval '10 seconds')
       RETURNING id`,
      [account, `城${x}`, res.gold, res.wood, res.food, res.stone, res.iron, x],
    );
    const id = city.rows[0].id as string;
    await pool.query("INSERT INTO city_buildings(city_id, kind, level) VALUES ($1, 'government', $2)", [id, gov]);
    if (warehouse > 0) {
      await pool.query("INSERT INTO city_buildings(city_id, kind, level) VALUES ($1, 'warehouse', $2)", [id, warehouse]);
    }
    await pool.query(
      "INSERT INTO world_tiles(x, y, terrain, kind, level, owner_city_id) VALUES ($1, 120, 'plain', 'city', 0, $2)",
      [x, id],
    );
    return { id, x };
  }

  async function attack(x: number, troops: Record<string, number>, task: 'occupy' | 'plunder' = 'occupy'): Promise<string> {
    const march = await pool.query(
      `INSERT INTO marches(account_id, from_city_id, x, y, troops, purpose, status, initiator, started_at, arrive_at)
       VALUES ($1, $2, $3, 120, $4, $5, 'marching', 'player', now() - interval '2 seconds', now() - interval '1 second')
       RETURNING id`,
      [attacker, fromCity, x, troops, task],
    );
    return march.rows[0].id as string;
  }

  async function cityRes(cityId: string) {
    const row = (await pool.query(
      'SELECT gold, wood, food, stone, iron, durability, truce_until, durability_settled_at, account_id FROM cities WHERE id=$1',
      [cityId],
    )).rows[0];
    return {
      gold: Number(row.gold),
      wood: Number(row.wood),
      food: Number(row.food),
      stone: Number(row.stone),
      iron: Number(row.iron),
      durability: row.durability as number | null,
      truceUntil: row.truce_until as Date | null,
      settledAt: row.durability_settled_at as Date | null,
      accountId: row.account_id as string,
    };
  }

  async function outcome(marchId: string) {
    return (await pool.query(
      "SELECT detail FROM events WHERE type='march_completed' AND build_id=$1",
      [marchId],
    )).rows[0].detail;
  }

  async function plunderTotal(accountId: string): Promise<number> {
    return Number((await pool.query('SELECT plunder_total FROM accounts WHERE id=$1', [accountId])).rows[0].plunder_total);
  }

  before(async () => {
    setTimeScaleCache(1);
    db = await createTempDatabase(url!, 'conquest_plunder');
    pool = new pg.Pool({ connectionString: db.url });
    await ensureSchema(pool);
    attacker = await makeAccount('plunder-a');
    defender = await makeAccount('plunder-d');
    fromCity = (await makeCity(attacker, 10)).id;
    defenderMain = (await makeCity(defender, 10)).id;
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test('未换主：仓库保护、目标扣减、返程携带、返程入账、战报与事件 loot、分档免战不叠加 4h', async () => {
    const startRes = { gold: 20_000, wood: 25_000, food: 25_000, stone: 15_000, iron: 4_000 };
    const branch = await makeCity(defender, 10, startRes, 5);
    await pool.query('UPDATE cities SET gold=0, wood=0, food=0, stone=0, iron=0, settled_at=now() + interval \'10 seconds\' WHERE id=$1', [fromCity]);
    await pool.query('UPDATE accounts SET plunder_total=0 WHERE id=$1', [attacker]);

    const expected = pvpConquestPartialPlunderPool(startRes, 5, 10, 10);
    assert.deepEqual(expected, { gold: 1500, food: 4500, wood: 4500, stone: 2250, iron: 0 });
    assert.equal(expected.gold, Math.floor(pvpPlunderPool(startRes, 5, 10, 10).gold * 0.5));

    const troops = { archer: 500, supply_wagon: 5 };
    const marchId = await attack(branch.x, troops, 'occupy');
    await processDueMarches(pool);

    const afterHit = await cityRes(branch.id);
    assert.equal(afterHit.accountId, defender);
    assert.equal(afterHit.durability, 60);
    assert.equal(afterHit.gold, startRes.gold - expected.gold);
    assert.equal(afterHit.food, startRes.food - expected.food);
    assert.equal(afterHit.wood, startRes.wood - expected.wood);
    assert.equal(afterHit.stone, startRes.stone - expected.stone);
    assert.equal(afterHit.iron, startRes.iron - expected.iron);
    assert.ok(afterHit.truceUntil && afterHit.settledAt);
    assert.equal(afterHit.truceUntil.getTime() - afterHit.settledAt.getTime(), 90 * MINUTE, '10 级分城免战 90 分钟，不叠加 4h');

    // 战前返程未到：出发城尚未入账
    const beforeReturn = await cityRes(fromCity);
    assert.equal(beforeReturn.gold, 0);
    assert.equal(beforeReturn.food, 0);

    // 攻方事件与返程行军 cargo
    const detail = await outcome(marchId);
    assert.equal(detail.occupied, false);
    assert.deepEqual(detail.loot, expected);
    assert.equal(detail.carry, armyCarryCapacity(troops));
    assert.ok(detail.returning, '须创建返程行军携带战利品');
    const retRow = (await pool.query('SELECT purpose, cargo FROM marches WHERE id=$1', [detail.returning])).rows[0];
    assert.equal(retRow.purpose, 'return');
    assert.deepEqual(retRow.cargo, expected);

    // 守方事件与攻守双方战报
    const defEv = (await pool.query(
      "SELECT detail FROM events WHERE account_id=$1 AND city_id=$2 AND type='pvp_raid' ORDER BY id DESC LIMIT 1",
      [defender, branch.id],
    )).rows[0].detail;
    assert.deepEqual(defEv.loot, expected);
    assert.equal(defEv.conquest.protectedUntil, afterHit.truceUntil.toISOString());
    for (const acc of [attacker, defender]) {
      const report = (await listBattleReports(pool, acc, { limit: 50 })).find((r) => r.x === branch.x && r.kind === 'pvp_conquest');
      assert.deepEqual(report?.loot, expected);
      assert.equal(report?.protectedUntil, afterHit.truceUntil.toISOString());
    }

    // 累计掠夺台账（不含金币）
    assert.equal(await plunderTotal(attacker), expected.food + expected.wood + expected.stone + expected.iron);

    // 返程到达 → 资源入账出发城
    await pool.query("UPDATE marches SET arrive_at = now() - interval '1 second' WHERE id=$1", [detail.returning]);
    await processDueMarches(pool);
    const afterReturn = await cityRes(fromCity);
    assert.equal(afterReturn.gold, expected.gold);
    assert.equal(afterReturn.food, expected.food);
    assert.equal(afterReturn.wood, expected.wood);
    assert.equal(afterReturn.stone, expected.stone);
    assert.equal(afterReturn.iron, expected.iron);
  });

  test('等级差衰减与幸存部队负重运力上限生效', async () => {
    await pool.query("UPDATE city_buildings SET level=12 WHERE city_id=$1 AND kind='government'", [fromCity]);
    const startRes = { gold: 10_000, wood: 10_000, food: 10_000, stone: 10_000, iron: 10_000 };
    const branch = await makeCity(defender, 5, startRes, 0);
    // 差 7 级 → 系数 0.7 → 普通池 gold=1050 / 四资源=3150 → 50% 池 gold=525 / 四资源=1575
    const partialPool = pvpConquestPartialPlunderPool(startRes, 0, 12, 5);
    assert.deepEqual(partialPool, { gold: 525, food: 1575, wood: 1575, stone: 1575, iron: 1575 });

    // 低运力：只带少量部队（运力 < 池总量），按 金→粮→木→石→铁 装满即止
    const smallTroops = { archer: 10, porter: 1 };
    const expectedCarry = armyCarryCapacity(smallTroops);
    const expectedSmallLoot = loadByCarry(expectedCarry, partialPool);
    assert.ok(expectedCarry < 525 + 1575 * 4);

    const smallId = await attack(branch.x, smallTroops, 'occupy');
    await processDueMarches(pool);
    const smallDetail = await outcome(smallId);
    assert.deepEqual(smallDetail.loot, expectedSmallLoot);
    assert.equal(smallDetail.carry, expectedCarry);
    const afterSmall = await cityRes(branch.id);
    assert.equal(afterSmall.gold, startRes.gold - expectedSmallLoot.gold);
    assert.equal(afterSmall.food, startRes.food - expectedSmallLoot.food);
    assert.equal(afterSmall.wood, startRes.wood - expectedSmallLoot.wood);
    assert.equal(afterSmall.stone, startRes.stone - expectedSmallLoot.stone);
    assert.equal(afterSmall.iron, startRes.iron - expectedSmallLoot.iron);
    assert.equal(afterSmall.truceUntil!.getTime() - afterSmall.settledAt!.getTime(), 30 * MINUTE, '5 级分城免战 30 分钟');

    // 充足运力：验证完整衰减后 50% 池
    const branchFull = await makeCity(defender, 5, startRes, 0);
    const fullId = await attack(branchFull.x, { archer: 20, supply_wagon: 5 }, 'occupy');
    await processDueMarches(pool);
    assert.deepEqual((await outcome(fullId)).loot, partialPool);
    await pool.query("UPDATE city_buildings SET level=10 WHERE city_id=$1 AND kind='government'", [fromCity]);
  });

  test('城防归零但名额/资格不足未换主时仍触发 50% 掠夺；当场换主不掠夺；战败不掠夺；普通掠夺仍 4h', async () => {
    const startRes = { gold: 10_000, wood: 10_000, food: 10_000, stone: 10_000, iron: 10_000 };
    // 1) 归零但普通分城名额已满（且主城官府 <3）→ 仍 50% 掠夺 + 分档免战，拒绝为 BRANCH_LIMIT
    const denied = await makeCity(defender, 3, startRes, 0);
    await pool.query('UPDATE cities SET durability=1, durability_settled_at=now() WHERE id=$1', [denied.id]);
    await pool.query("UPDATE city_buildings SET level=1 WHERE city_id=$1 AND kind='government'", [fromCity]);
    const fullBranches: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      fullBranches.push((await makeCity(attacker, 1)).id);
    }
    const deniedId = await attack(denied.x, { archer: 50, supply_wagon: 5 }, 'occupy');
    await processDueMarches(pool);
    const deniedDetail = await outcome(deniedId);
    assert.equal(deniedDetail.denial, 'BRANCH_LIMIT');
    assert.equal(deniedDetail.occupied, false);
    const expectedDenied = pvpConquestPartialPlunderPool(startRes, 0, 1, 3);
    assert.deepEqual(deniedDetail.loot, expectedDenied);
    const deniedState = await cityRes(denied.id);
    assert.equal(deniedState.durability, 0);
    assert.equal(deniedState.gold, startRes.gold - expectedDenied.gold);
    assert.equal(deniedState.truceUntil!.getTime() - deniedState.settledAt!.getTime(), 15 * MINUTE);
    await pool.query('DELETE FROM city_buildings WHERE city_id = ANY($1::uuid[])', [fullBranches]);
    await pool.query('DELETE FROM world_tiles WHERE owner_city_id = ANY($1::uuid[])', [fullBranches]);
    await pool.query('DELETE FROM cities WHERE id = ANY($1::uuid[])', [fullBranches]);

    // 2) 当场换主 → 不发生返程掠夺，整城剩余资源归新主人，战报与事件无 loot
    await pool.query("UPDATE city_buildings SET level=10 WHERE city_id=$1 AND kind='government'", [fromCity]);
    const capture = await makeCity(defender, 3, startRes, 0);
    await pool.query('UPDATE cities SET durability=1, durability_settled_at=now() WHERE id=$1', [capture.id]);
    const captureId = await attack(capture.x, { archer: 50, supply_wagon: 5 }, 'occupy');
    await processDueMarches(pool);
    const capDetail = await outcome(captureId);
    assert.equal(capDetail.occupied, true);
    assert.equal(capDetail.loot, undefined);
    assert.equal(capDetail.returning, undefined);
    const capState = await cityRes(capture.id);
    assert.equal(capState.accountId, attacker);
    assert.equal(capState.gold, startRes.gold);
    assert.equal(capState.food, startRes.food);
    assert.equal(capState.truceUntil!.getTime() - capState.settledAt!.getTime(), 6 * HOUR);
    for (const acc of [attacker, defender]) {
      const report = (await listBattleReports(pool, acc, { limit: 50 })).find((r) => r.x === capture.x && r.kind === 'pvp_conquest');
      assert.equal(report?.loot, undefined);
    }

    // 3) 攻方战败 → 不掠夺，无免战
    const held = await makeCity(defender, 3, startRes, 0);
    await pool.query("INSERT INTO city_army(city_id, troop, count) VALUES ($1, 'archer', 5000)", [held.id]);
    const lostId = await attack(held.x, { militia: 1 }, 'occupy');
    await processDueMarches(pool);
    const lostDetail = await outcome(lostId);
    assert.equal(lostDetail.outcome, 'battle_lost');
    assert.equal(lostDetail.loot, undefined);
    const heldState = await cityRes(held.id);
    assert.equal(heldState.gold, startRes.gold);
    assert.equal(heldState.truceUntil, null);

    // 4) 普通 pvp_raid 仍保持 100% 掠夺口径与 4 小时免战
    const raidCity = await makeCity(defender, 3, startRes, 0);
    const raidId = await attack(raidCity.x, { archer: 50, supply_wagon: 5 }, 'plunder');
    await processDueMarches(pool);
    const raidDetail = await outcome(raidId);
    assert.equal(raidDetail.outcome, 'plunder_won');
    assert.deepEqual(raidDetail.loot, pvpPlunderPool(startRes, 0, 10, 3));
    const raidState = await cityRes(raidCity.id);
    assert.ok(raidState.truceUntil);
    assert.ok(raidState.truceUntil.getTime() - Date.now() > 4 * HOUR - 10_000);
    assert.ok(raidState.truceUntil.getTime() - Date.now() <= 4 * HOUR + 10_000);
    void defenderMain;
  });
});
