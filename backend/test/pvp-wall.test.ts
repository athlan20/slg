import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { pvpWallDefensePercent, wallDefensePercent } from '../common/src/battle';
import { listBattleReports, loadScoutIntel } from '../common/src/battle-db';
import { ensureSchema } from '../common/src/db';
import { famousWallExtraPercent } from '../common/src/famous-effects';
import { setTimeScaleCache } from '../common/src/time-scale';
import { npcSnapshot } from '../common/src/world';
import { resolveNpcCityRaid } from '../worker/src/city-raid';
import { processDueMarches } from '../worker/src/world-tick';
import { createTempDatabase, type TempDatabase } from './season-test-db';

test('玩家攻城的城墙调整在 Lv11 至 Lv20 递增，保留城防科技和洛阳加成', () => {
  for (let level = 0; level <= 10; level += 1) {
    assert.equal(pvpWallDefensePercent(level, 4), wallDefensePercent(level, 4));
  }
  assert.deepEqual(Array.from({ length: 10 }, (_, i) => pvpWallDefensePercent(11 + i)),
    [51.5, 53, 54.5, 56, 57.5, 59, 60.5, 62, 63.5, 65]);
  const extra = 10 + famousWallExtraPercent('洛阳');
  assert.equal(wallDefensePercent(25, extra), 90);
  assert.equal(pvpWallDefensePercent(25, extra), 85);
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('玩家攻城减伤的 Worker 路径（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let database: TempDatabase | undefined;
  let pool: pg.Pool;
  let attacker: string;
  let attackerCity: string;
  let defender: string;
  let mainCity: string;

  async function makeAccount(name: string): Promise<string> {
    return (await pool.query(`INSERT INTO accounts (username, password_hash, newbie_until) VALUES ($1, 'x', NULL) RETURNING id`, [name])).rows[0].id;
  }

  async function makeCity(owner: string, x: number, wall: number): Promise<string> {
    const res = await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, x, y, created_at)
       VALUES ($1, $2, 1000, 1000, 1000, $3, 100, now() + $3::int * interval '1 second') RETURNING id`,
      [owner, `城 ${x}`, x],
    );
    const cityId = res.rows[0].id as string;
    await pool.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', 5), ($1, 'wall', $2), ($1, 'arrow_tower', 10)`, [cityId, wall]);
    await pool.query(`INSERT INTO city_army (city_id, troop, count) VALUES ($1, 'archer', 500)`, [cityId]);
    await pool.query(`INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES ($1, 100, 'plain', 'city', 0, $2)`, [x, cityId]);
    return cityId;
  }

  async function arrive(purpose: 'scout' | 'plunder' | 'occupy', x: number): Promise<void> {
    const troops = purpose === 'scout' ? { scout: 10 } : { swordsman: 750, archer: 200, siege_ram: 50 };
    await pool.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, started_at, arrive_at)
       VALUES ($1, $2, $3, 100, $4, $5, 'marching', 'player', now() - interval '2 seconds', now())`,
      [attacker, attackerCity, x, troops, purpose],
    );
    await processDueMarches(pool);
  }

  before(async () => {
    setTimeScaleCache(1);
    database = await createTempDatabase(dbUrl as string, 'pvp_wall');
    pool = new pg.Pool({ connectionString: database.url });
    await ensureSchema(pool);
    attacker = await makeAccount('attacker');
    defender = await makeAccount('defender');
    attackerCity = await makeCity(attacker, 100, 10);
    mainCity = await makeCity(defender, 101, 11);
    const branch = await makeCity(defender, 102, 20);
    await pool.query(`INSERT INTO account_techs (account_id, tech, level) VALUES ($1, 'defense', 4)`, [defender]);
    await pool.query(`INSERT INTO city_defenses (city_id, kind, count) VALUES ($1, 'trap', 10)`, [branch]);
  });

  after(async () => {
    await pool?.end();
    await database?.drop();
  });

  test('侦察与两方的掠夺、征服战报和引擎开战破墙取值一致', async () => {
    for (const [x, purpose, kind, wall, afterRam] of [
      [101, 'plunder', 'pvp_raid', 55.5, 11.1],
      [102, 'occupy', 'pvp_conquest', 69, 13.8],
    ] as const) {
      await arrive('scout', x);
      assert.equal((await loadScoutIntel(pool, attacker, x, 100))?.wallDefensePercent, wall);
      await arrive(purpose, x);
      for (const [account, role] of [[attacker, 'attacker'], [defender, 'defender']]) {
        const report = (await listBattleReports(pool, account, { limit: 10 })).find((item) => item.kind === kind);
        assert.equal(report?.role, role);
        assert.equal(report.wallDefensePercent, wall);
        assert.deepEqual(report.wallBreak, { from: wall, to: afterRam });
        assert.ok((report.towerDamage ?? 0) > 0);
        if (kind === 'pvp_conquest') assert.equal(report.defenses?.find((item) => item.kind === 'trap')?.used, 10);
      }
    }
  });

  test('NPC 袭击玩家高墙、玩家打 NPC 高墙与玩家抢野地继续用原减伤', async () => {
    await pool.query(`UPDATE city_buildings SET level = 20 WHERE city_id = $1 AND kind = 'wall'`, [mainCity]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await resolveNpcCityRaid(client, { cityId: mainCity, accountId: defender, x: 101, y: 100, govLevel: 5 }, []);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const raid = (await listBattleReports(pool, defender, { limit: 10 })).find((report) => report.kind === 'city_raid');
    assert.equal(raid?.wallDefensePercent, 74);

    const npc = npcSnapshot(3);
    npc.buildings.wall = 20;
    await pool.query(`INSERT INTO world_tiles (x, y, terrain, kind, level, npc) VALUES (103, 100, 'plain', 'npc_city', 3, $1)`, [npc]);
    await pool.query(`INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES (104, 100, 'plain', 'wilderness', 2, $1)`, [mainCity]);
    await pool.query(`INSERT INTO tile_army (x, y, troop, count) VALUES (104, 100, 'archer', 100)`);
    for (const [x, purpose, kind, wall] of [
      [103, 'plunder', 'npc_city', 70],
      [104, 'occupy', 'pvp_wilderness', 0],
    ] as const) {
      await arrive('scout', x);
      assert.equal((await loadScoutIntel(pool, attacker, x, 100))?.wallDefensePercent, wall);
      await arrive(purpose, x);
      const report = (await listBattleReports(pool, attacker, { limit: 10 })).find((item) => item.kind === kind);
      assert.equal(report?.wallDefensePercent, wall);
    }
  });
});
