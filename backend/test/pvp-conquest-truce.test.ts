import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { listBattleReports } from '../common/src/battle-db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { resolveMarchTarget } from '../api/src/march-target';
import { loadWorldWindow, loadTileDetail } from '../api/src/views-world';
import { loadCityState } from '../api/src/views';
import { processDueMarches } from '../worker/src/world-tick';
import { processDueBuilds } from '../worker/src/queue-tick';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const url = process.env.TEST_DATABASE_URL;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const STRONG = { archer: 10_000, militia: 1_000 };

describe('玩家攻破分城后的分档免战（AISLG-340 / AISLG-346，需 TEST_DATABASE_URL）', { skip: !url }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;
  let attacker: string;
  let fromCity: string;
  let defender: string;
  let mainCity: string;
  let nextX = 100;

  async function makeAccount(name: string): Promise<string> {
    return (await pool.query(
      'INSERT INTO accounts(username, password_hash, newbie_until) VALUES ($1, $2, NULL) RETURNING id', [name, 'x'],
    )).rows[0].id;
  }

  async function makeCity(account: string, gov: number): Promise<{ id: string; x: number }> {
    const x = nextX++;
    const city = await pool.query(
      `INSERT INTO cities(account_id, name, gold, wood, food, stone, iron, x, y, created_at)
       VALUES ($1, $2, 1000, 1000, 10000, 1000, 1000, $3, 100, now() + $3::int * interval '1 second')
       RETURNING id`,
      [account, '城' + x, x],
    );
    const id = city.rows[0].id as string;
    await pool.query("INSERT INTO city_buildings(city_id, kind, level) VALUES ($1, 'government', $2)", [id, gov]);
    await pool.query("INSERT INTO world_tiles(x, y, terrain, kind, level, owner_city_id) VALUES ($1, 100, 'plain', 'city', 0, $2)", [x, id]);
    return { id, x };
  }

  async function attack(x: number, task: 'occupy' | 'plunder' = 'occupy', troops = STRONG): Promise<string> {
    const march = await pool.query(
      `INSERT INTO marches(account_id, from_city_id, x, y, troops, purpose, status, initiator, started_at, arrive_at)
       VALUES ($1, $2, $3, 100, $4, $5, 'marching', 'player', now() - interval '2 seconds', clock_timestamp())
       RETURNING id`, [attacker, fromCity, x, troops, task],
    );
    return march.rows[0].id;
  }

  async function outcome(marchId: string) {
    return (await pool.query(
      "SELECT detail FROM events WHERE type='march_completed' AND build_id=$1", [marchId],
    )).rows[0].detail;
  }

  async function state(cityId: string) {
    return (await pool.query(
      'SELECT account_id, durability, durability_settled_at, truce_until FROM cities WHERE id=$1', [cityId],
    )).rows[0] as { account_id: string; durability: number | null; durability_settled_at: Date; truce_until: Date | null };
  }

  async function verdict(x: number, now: Date, task: 'occupy' | 'plunder' = 'occupy') {
    const client = await pool.connect();
    try {
      const tile = (await client.query('SELECT * FROM world_tiles WHERE x=$1 AND y=100', [x])).rows[0];
      return await resolveMarchTarget(client, attacker, fromCity, tile, task, 20, now);
    } finally {
      client.release();
    }
  }

  before(async () => {
    db = await createTempDatabase(url!, 'conquest_truce');
    pool = new pg.Pool({ connectionString: db.url });
    await ensureSchema(pool);
    attacker = await makeAccount('truce-a');
    defender = await makeAccount('truce-d');
    fromCity = (await makeCity(attacker, 20)).id;
    mainCity = (await makeCity(defender, 20)).id;
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test('每档边界正常倍速与 50 倍速真实结算，战报/事件/地图/单城状态共享截止时间', async () => {
    const tiers = [[1, 15], [3, 15], [4, 30], [6, 30], [7, 60], [9, 60], [10, 90], [12, 90], [13, 120], [20, 120]];
    for (const scale of [1, 50]) {
      setTimeScaleCache(scale);
      for (const [gov, mins] of tiers) {
        const city = await makeCity(defender, gov);
        const march = await attack(city.x);
        await processDueMarches(pool);
        const actual = await state(city.id);
        assert.equal(actual.durability, 60);
        assert.equal(actual.account_id, defender);
        assert.ok(actual.truce_until);
        assert.equal(actual.truce_until.getTime() - actual.durability_settled_at.getTime(), mins * MINUTE / scale, `Lv${gov}, x${scale}`);
        const expected = actual.truce_until.toISOString();
        const result = await outcome(march);
        assert.deepEqual(result.conquest, { before: 100, damage: 40, ramBonus: 0, after: 60, protectedUntil: expected });
        assert.equal(result.occupied, false);
        assert.ok(result.loot && typeof result.loot === 'object');
        const defenseEvent = (await pool.query(
          "SELECT detail FROM events WHERE account_id=$1 AND city_id=$2 AND type='pvp_raid' ORDER BY id DESC LIMIT 1",
          [defender, city.id],
        )).rows[0].detail;
        assert.equal(defenseEvent.conquest.protectedUntil, expected);
        assert.deepEqual(defenseEvent.loot, result.loot);
        for (const account of [attacker, defender]) {
          const report = (await listBattleReports(pool, account, { limit: 50 })).find(r => r.x === city.x && r.kind === 'pvp_conquest');
          assert.equal(report?.protectedUntil, expected);
          assert.deepEqual(report?.loot, result.loot);
        }
        assert.equal((await loadWorldWindow(pool, city.x, 100, 1, 1, attacker))[0].protection?.truceUntil, expected);
        assert.equal((await loadTileDetail(pool, city.x, 100, attacker))?.protection?.truceUntil, expected);
        assert.equal((await loadCityState(pool, defender, city.id))?.truceUntil, expected);
        const beforeExpiry = new Date(actual.truce_until.getTime() - 1);
        const denied = await verdict(city.x, beforeExpiry);
        assert.equal(denied.reason, 'TARGET_IN_TRUCE');
        assert.equal(denied.protectedUntil?.toISOString(), expected);
        assert.equal((await verdict(city.x, actual.truce_until)).purpose, 'occupy');
      }
    }
    setTimeScaleCache(1);
  });

  test('在建官府不提前算，第二队在途复核，官府完工不重算，其他分城仍可独立交战', async () => {
    const branch = await makeCity(defender, 3);
    const other = await makeCity(defender, 3);
    await pool.query(
      `INSERT INTO builds(account_id, city_id, kind, status, level, initiator, due_at)
       VALUES ($1, $2, 'government', 'building', 4, 'player', now() + interval '10 minutes')`,
      [defender, branch.id],
    );
    const first = await attack(branch.x);
    const second = await attack(branch.x);
    const third = await attack(other.x);
    await processDueMarches(pool);
    assert.equal((await outcome(first)).conquest.after, 60);
    const initial = await state(branch.id);
    const expiry = initial.truce_until!;
    assert.equal(expiry.getTime() - initial.durability_settled_at.getTime(), 15 * MINUTE);
    const blocked = await outcome(second);
    assert.equal(blocked.outcome, 'aborted');
    assert.equal(blocked.cause, 'TARGET_IN_TRUCE');
    assert.equal(blocked.until, expiry.toISOString());
    assert.equal((await outcome(third)).conquest.after, 60);
    assert.equal((await state(branch.id)).durability, 60);
    await pool.query("UPDATE builds SET due_at=now() WHERE city_id=$1", [branch.id]);
    await processDueBuilds(pool);
    assert.equal((await state(branch.id)).truce_until!.getTime(), expiry.getTime());
    assert.equal((await pool.query("SELECT level FROM city_buildings WHERE city_id=$1 AND kind='government'", [branch.id])).rows[0].level, 4);
    await pool.query(
      `UPDATE cities SET durability_settled_at = now() - interval '40 minutes',
       truce_until = now() - interval '10 minutes' WHERE id=$1`, [branch.id],
    );
    const march = await attack(branch.x);
    await processDueMarches(pool);
    const resolved = await state(branch.id);
    assert.equal((await outcome(march)).conquest.before, 60);
    assert.equal(resolved.durability, 20);
    assert.equal(resolved.truce_until!.getTime() - resolved.durability_settled_at.getTime(), 30 * MINUTE);
  });

  test('归零不能易主继续按档，成功易主用 6 小时，防守获胜和历史免战不改动', async () => {
    const denied = await makeCity(defender, 3);
    const capture = await makeCity(defender, 3);
    const held = await makeCity(defender, 3);
    const legacy = await makeCity(defender, 1);
    await pool.query('UPDATE cities SET durability=1, durability_settled_at=now() WHERE id=ANY($1::uuid[])', [[denied.id, capture.id]]);
    // 发起后攻方普通分城名额已满（且主城官府 <3）：归零也不能换主，拒绝为 BRANCH_LIMIT。
    await pool.query("UPDATE city_buildings SET level=1 WHERE city_id=$1 AND kind='government'", [fromCity]);
    const fullBranches: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      fullBranches.push((await makeCity(attacker, 1)).id);
    }
    const failed = await attack(denied.x);
    await processDueMarches(pool);
    assert.equal((await outcome(failed)).denial, 'BRANCH_LIMIT');
    const partial = await state(denied.id);
    assert.equal(partial.durability, 0);
    assert.equal(partial.account_id, defender);
    assert.equal(partial.truce_until!.getTime() - partial.durability_settled_at.getTime(), 15 * MINUTE);
    await pool.query('DELETE FROM city_buildings WHERE city_id = ANY($1::uuid[])', [fullBranches]);
    await pool.query('DELETE FROM world_tiles WHERE owner_city_id = ANY($1::uuid[])', [fullBranches]);
    await pool.query('DELETE FROM cities WHERE id = ANY($1::uuid[])', [fullBranches]);
    await pool.query("UPDATE city_buildings SET level=20 WHERE city_id=$1 AND kind='government'", [fromCity]);
    const transfer = await attack(capture.x);
    await processDueMarches(pool);
    const captured = await state(capture.id);
    assert.equal(captured.account_id, attacker);
    assert.equal(captured.durability, 100);
    assert.equal(captured.truce_until!.getTime() - captured.durability_settled_at.getTime(), 6 * HOUR);
    const transferDetail = await outcome(transfer);
    assert.equal(transferDetail.conquest.protectedUntil, captured.truce_until!.toISOString());
    assert.equal(transferDetail.loot, undefined, '当场换主不发生阶段性掠夺');

    await pool.query("INSERT INTO city_army(city_id,troop,count) VALUES ($1,'archer',10000)", [held.id]);
    const loss = await attack(held.x, 'occupy', { archer: 0, militia: 1 });
    const original = new Date(Date.now() + 4 * HOUR);
    await pool.query('UPDATE cities SET truce_until=$2 WHERE id=$1', [legacy.id, original]);
    const existing = await attack(legacy.x);
    await processDueMarches(pool);
    assert.equal((await outcome(loss)).outcome, 'battle_lost');
    assert.equal((await state(held.id)).truce_until, null);
    assert.equal((await outcome(existing)).cause, 'TARGET_IN_TRUCE');
    assert.equal((await state(legacy.id)).truce_until!.getTime(), original.getTime());
  });

  test('主城仍不能占领，普通掠夺仍为 4 小时；新手保护和主动免战仍先于攻城分档', async () => {
    const mainX = (await pool.query('SELECT x FROM cities WHERE id=$1', [mainCity])).rows[0].x;
    assert.equal((await verdict(mainX, new Date())).reason, 'TASK_INVALID_FOR_TARGET');
    const city = await makeCity(defender, 1);
    const raid = await attack(city.x, 'plunder');
    await processDueMarches(pool);
    const result = await outcome(raid);
    assert.equal(result.outcome, 'plunder_won');
    const row = await state(city.id);
    assert.ok(row.truce_until);
    assert.ok(row.truce_until.getTime() - Date.now() <= 4 * HOUR);
    assert.ok(row.truce_until.getTime() - Date.now() > 4 * HOUR - 10_000);
    const protectedCity = await makeCity(defender, 3);
    await pool.query("UPDATE accounts SET newbie_until = now() + interval '1 hour' WHERE id=$1", [defender]);
    const newbie = await attack(protectedCity.x);
    await processDueMarches(pool);
    assert.equal((await outcome(newbie)).cause, 'NEWBIE_PROTECTED');
    await pool.query("UPDATE accounts SET newbie_until = NULL, self_truce_until = now() + interval '1 hour' WHERE id=$1", [defender]);
    const shield = await attack(protectedCity.x);
    await processDueMarches(pool);
    assert.equal((await outcome(shield)).cause, 'TARGET_IN_TRUCE');
    assert.equal((await state(protectedCity.id)).truce_until, null);
  });
});
