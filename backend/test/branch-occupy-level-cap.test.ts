// AISLG-369：玩家分城（含固定城）占领资格的目标官府等级按普通建筑上限 20 级封顶比较。
// 覆盖前端预览口径（cityOccupy 真实等级 + 前端封顶已单测）、单人出征初核、联盟集结初核、
// 单人到达复核换主 / 拒绝、联盟集结到达复核换主 / 拒绝；同时确认 NPC 城、普通分城与主城规则不变。
// 需要 TEST_DATABASE_URL（一次性临时库，不连共享库）。

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { FIXED_CITIES } from '../common/src/fixed-cities';
import { loadBuildingLevels } from '../common/src/production';
import { setTimeScaleCache } from '../common/src/time-scale';
import { resolveMarchTarget } from '../api/src/march-target';
import { checkRallyTarget } from '../common/src/alliance-rally-target';
import { loadTileDetail } from '../api/src/views-world';
import { processDueMarches } from '../worker/src/world-tick';
import { processAllianceRallies } from '../worker/src/rally-tick';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const url = process.env.TEST_DATABASE_URL;
const STRONG = { archer: 10_000, militia: 1_000 };
const FIXED = FIXED_CITIES.find((city) => city.id === 4)!;

describe('AISLG-369 玩家分城占领资格等级封顶（需 TEST_DATABASE_URL）', { skip: !url }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;
  let attacker20: { id: string; mainId: string };
  let attacker19: { id: string; mainId: string };
  let defender: { id: string; mainId: string };
  let fixedCityId: string;
  let ordinaryCityId: string;
  let nextX = 1000;

  async function makeAccount(name: string): Promise<string> {
    return (await pool.query(
      `INSERT INTO accounts (username, password_hash, newbie_until, self_truce_until)
       VALUES ($1, 'x', NULL, NULL) RETURNING id`,
      [name],
    )).rows[0].id as string;
  }

  async function makeCity(accountId: string, name: string, gov: number, x?: number, y?: number): Promise<string> {
    const cx = x ?? nextX++;
    const cy = y ?? 100;
    const res = await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron, x, y, durability, durability_settled_at)
       VALUES ($1, $2, 1000, 1000, 10000, 1000, 1000, $3, $4, 100, now()) RETURNING id`,
      [accountId, name, cx, cy],
    );
    const id = res.rows[0].id as string;
    await pool.query(
      `INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', $2)`,
      [id, gov],
    );
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id)
       VALUES ($1, $2, 'plain', 'city', 0, $3)`,
      [cx, cy, id],
    );
    return id;
  }

  async function setGov(cityId: string, level: number): Promise<void> {
    await pool.query(
      `UPDATE city_buildings SET level = $2 WHERE city_id = $1 AND kind = 'government'`,
      [cityId, level],
    );
  }

  async function resetFixedBranch(ownerAccountId: string, gov: number): Promise<void> {
    await pool.query(`DELETE FROM city_army WHERE city_id = $1`, [fixedCityId]);
    await pool.query(`DELETE FROM city_assist WHERE city_id = $1`, [fixedCityId]);
    await pool.query(
      `UPDATE cities SET account_id = $2, guard_hero_id = NULL, durability = 1,
              durability_settled_at = now(), truce_until = NULL, settled_at = now(),
              mutiny_next_at = NULL, starve_warned_at = NULL
       WHERE id = $1`,
      [fixedCityId, ownerAccountId],
    );
    await setGov(fixedCityId, gov);
  }

  async function insertMarch(accountId: string, fromCityId: string, x: number, y: number): Promise<string> {
    const res = await pool.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, started_at, arrive_at)
       VALUES ($1, $2, $3, $4, $5, 'occupy', 'marching', 'player', now() - interval '2 seconds', now())
       RETURNING id`,
      [accountId, fromCityId, x, y, STRONG],
    );
    return res.rows[0].id as string;
  }

  async function insertRally(creatorId: string, fromCityId: string): Promise<string> {
    const allianceId = (await pool.query(`SELECT alliance_id FROM alliance_members WHERE account_id = $1`, [creatorId])).rows[0]
      ?.alliance_id as string | undefined;
    let alId = allianceId;
    if (!alId) {
      alId = (await pool.query(
        `INSERT INTO alliances (name, leader_id) VALUES ($1, $2) RETURNING id`,
        [`rally-${creatorId.slice(0, 8)}`, creatorId],
      )).rows[0].id as string;
      await pool.query(
        `INSERT INTO alliance_members (account_id, alliance_id, role) VALUES ($1, $2, 'leader')`,
        [creatorId, alId],
      );
    }
    const from = (await pool.query(`SELECT x, y FROM cities WHERE id = $1`, [fromCityId])).rows[0] as { x: number; y: number };
    const rallyId = (await pool.query(
      `INSERT INTO alliance_rallies
         (alliance_id, creator_id, rally_city_id, rally_x, rally_y, rally_city_name,
          x, y, target_kind, target_city_id, target_account_id, target_name, task, status,
          expires_at, launched_at, arrive_at)
       VALUES ($1, $2, $3, $4, $5, 'rally', $6, $7, 'player_branch', $8, $9, $10, 'occupy', 'marching',
               now() + interval '1 hour', now() - interval '5 minutes', now())
       RETURNING id`,
      [alId, creatorId, fromCityId, from.x, from.y, FIXED.x, FIXED.y, fixedCityId, defender.id, FIXED.name],
    )).rows[0].id as string;
    await pool.query(
      `INSERT INTO alliance_rally_members
         (rally_id, account_id, from_city_id, from_x, from_y, troops, initiator, status, joined_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'player', 'arrived', now())`,
      [rallyId, creatorId, fromCityId, from.x, from.y, JSON.stringify(STRONG)],
    );
    return rallyId;
  }

  async function ownerOf(cityId: string): Promise<string> {
    return (await pool.query(`SELECT account_id FROM cities WHERE id = $1`, [cityId])).rows[0].account_id as string;
  }

  async function marchOutcome(marchId: string): Promise<Record<string, unknown>> {
    return (await pool.query(
      `SELECT detail FROM events WHERE type = 'march_completed' AND build_id = $1 ORDER BY id DESC LIMIT 1`,
      [marchId],
    )).rows[0].detail as Record<string, unknown>;
  }

  before(async () => {
    setTimeScaleCache(1);
    db = await createTempDatabase(url!, 'branch_level_cap');
    pool = new pg.Pool({ connectionString: db.url, max: 6 });
    await ensureSchema(pool);
    await pool.query(
      `INSERT INTO fixed_cities (id, name, tier, x, y) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO NOTHING`,
      [FIXED.id, FIXED.name, FIXED.tier, FIXED.x, FIXED.y],
    );
    attacker20 = { id: await makeAccount('cap-atk20'), mainId: '' };
    attacker20.mainId = await makeCity(attacker20.id, '攻方20主城', 20);
    attacker19 = { id: await makeAccount('cap-atk19'), mainId: '' };
    attacker19.mainId = await makeCity(attacker19.id, '攻方19主城', 19);
    defender = { id: await makeAccount('cap-def'), mainId: '' };
    defender.mainId = await makeCity(defender.id, '守方主城', 20);
    fixedCityId = await makeCity(defender.id, FIXED.name, 25, FIXED.x, FIXED.y);
    ordinaryCityId = await makeCity(defender.id, '守方普通分城', 20);
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test('初核：20 级攻方对 20/21/25 级玩家固定城均通过，19 级均拒；NPC 城不封顶', async () => {
    const client = await pool.connect();
    try {
      const npcX = nextX++;
      const npcY = 200;
      await pool.query(
        `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, npc)
         VALUES ($1, $2, 'plain', 'npc_city', 21, NULL, $3::jsonb)`,
        [npcX, npcY, JSON.stringify({
          level: 21,
          garrison: {},
          stock: { gold: 0, wood: 0, food: 0, stone: 0, iron: 0 },
          buildings: {},
        })],
      );
      const now = new Date();
      for (const level of [20, 21, 25]) {
        await setGov(fixedCityId, level);
        const tile = (await client.query(`SELECT * FROM world_tiles WHERE x = $1 AND y = $2`, [FIXED.x, FIXED.y])).rows[0];
        const okVerdict = await resolveMarchTarget(client, attacker20.id, attacker20.mainId, tile, 'occupy', 20, now);
        assert.equal(okVerdict.purpose, 'occupy', `20 级攻方对 ${level} 级固定城应可占领`);
        const lowVerdict = await resolveMarchTarget(client, attacker19.id, attacker19.mainId, tile, 'occupy', 19, now);
        assert.equal(lowVerdict.reason, 'TARGET_LEVEL_TOO_HIGH', `19 级攻方对 ${level} 级固定城应被拒`);

        const rallyOk = await checkRallyTarget(client, {
          actorAccountId: attacker20.id, creatorAccountId: attacker20.id,
          occupyFromGovernment: 20, x: FIXED.x, y: FIXED.y, task: 'occupy', now,
        });
        assert.equal(rallyOk.ok, true, `20 级攻方集结对 ${level} 级固定城应通过`);
        const rallyLow = await checkRallyTarget(client, {
          actorAccountId: attacker19.id, creatorAccountId: attacker19.id,
          occupyFromGovernment: 19, x: FIXED.x, y: FIXED.y, task: 'occupy', now,
        });
        assert.equal(rallyLow.ok, false);
        assert.equal(!rallyLow.ok && rallyLow.code, 'TARGET_LEVEL_TOO_HIGH');

        const detail = await loadTileDetail(pool, FIXED.x, FIXED.y, attacker20.id);
        assert.equal(detail?.cityOccupy?.kind, 'fixed');
        assert.equal(detail?.cityOccupy?.targetGovernment, level, '预览保留固定城真实官府等级');
        assert.equal(detail?.cityOccupy?.denial, null);
      }

      // NPC 城 21 级：不享受玩家分城封顶，20 级攻方仍被拒
      const npcTile = (await client.query(`SELECT * FROM world_tiles WHERE x = $1 AND y = $2`, [npcX, npcY])).rows[0];
      const npcVerdict = await resolveMarchTarget(client, attacker20.id, attacker20.mainId, npcTile, 'occupy', 20, now);
      assert.equal(npcVerdict.reason, 'TARGET_LEVEL_TOO_HIGH');
      const npcRally = await checkRallyTarget(client, {
        actorAccountId: attacker20.id, creatorAccountId: attacker20.id,
        occupyFromGovernment: 20, x: npcX, y: npcY, task: 'occupy', now,
      });
      assert.equal(!npcRally.ok && npcRally.code, 'TARGET_LEVEL_TOO_HIGH');

      // 普通分城 20 级规则不变；主城仍不可占领
      await setGov(ordinaryCityId, 20);
      const ordinaryTile = (await client.query(
        `SELECT * FROM world_tiles WHERE x = (SELECT x FROM cities WHERE id = $1) AND y = (SELECT y FROM cities WHERE id = $1)`,
        [ordinaryCityId],
      )).rows[0];
      assert.equal(
        (await resolveMarchTarget(client, attacker20.id, attacker20.mainId, ordinaryTile, 'occupy', 20, now)).purpose,
        'occupy',
      );
      assert.equal(
        (await resolveMarchTarget(client, attacker19.id, attacker19.mainId, ordinaryTile, 'occupy', 19, now)).reason,
        'TARGET_LEVEL_TOO_HIGH',
      );
      const mainTile = (await client.query(
        `SELECT * FROM world_tiles WHERE x = (SELECT x FROM cities WHERE id = $1) AND y = (SELECT y FROM cities WHERE id = $1)`,
        [defender.mainId],
      )).rows[0];
      assert.equal(
        (await resolveMarchTarget(client, attacker20.id, attacker20.mainId, mainTile, 'occupy', 20, now)).reason,
        'TASK_INVALID_FOR_TARGET',
      );
    } finally {
      client.release();
    }
  });

  test('单人到达复核：20 级攻方打赢 25 级固定城换主且真实等级保留；19 级攻方对 21 级城只降城防不换主', async () => {
    // 20 对 25：城防归零后换主，官府真实等级保持 25
    await resetFixedBranch(defender.id, 25);
    const transferMarch = await insertMarch(attacker20.id, attacker20.mainId, FIXED.x, FIXED.y);
    await processDueMarches(pool);
    assert.equal(await ownerOf(fixedCityId), attacker20.id, '20 级攻方应可占下 25 级固定城');
    assert.equal((await loadBuildingLevels(pool, fixedCityId)).government, 25, '换主后真实等级不变');
    const transferEvent = await marchOutcome(transferMarch);
    assert.equal(transferEvent.outcome, 'battle_won');
    assert.equal(transferEvent.occupied, true);

    // 19 对 21：守方官府 21 封顶比较仍高于 19，拒绝换主
    await resetFixedBranch(defender.id, 21);
    const deniedMarch = await insertMarch(attacker19.id, attacker19.mainId, FIXED.x, FIXED.y);
    await processDueMarches(pool);
    assert.equal(await ownerOf(fixedCityId), defender.id, '19 级攻方不能占领 21 级固定城');
    assert.equal((await loadBuildingLevels(pool, fixedCityId)).government, 21);
    const deniedEvent = await marchOutcome(deniedMarch);
    assert.equal(deniedEvent.outcome, 'battle_won');
    assert.equal(deniedEvent.occupied, false);
    assert.equal(deniedEvent.denial, 'TARGET_LEVEL_TOO_HIGH');
  });

  test('联盟集结到达复核：20 级发起人可占 25 级固定城并换主；19 级对 21 级被拒', async () => {
    await resetFixedBranch(defender.id, 25);
    const okRally = await insertRally(attacker20.id, attacker20.mainId);
    await processAllianceRallies(pool);
    assert.equal(await ownerOf(fixedCityId), attacker20.id, '20 级集结应可占下 25 级固定城');
    assert.equal((await loadBuildingLevels(pool, fixedCityId)).government, 25, '集结换主后真实等级不变');
    assert.equal((await pool.query(`SELECT status FROM alliance_rallies WHERE id = $1`, [okRally])).rows[0].status, 'resolved');

    await resetFixedBranch(defender.id, 21);
    const deniedRally = await insertRally(attacker19.id, attacker19.mainId);
    await processAllianceRallies(pool);
    assert.equal(await ownerOf(fixedCityId), defender.id, '19 级集结不能占领 21 级固定城');
    assert.equal((await loadBuildingLevels(pool, fixedCityId)).government, 21);
    assert.equal((await pool.query(`SELECT status FROM alliance_rallies WHERE id = $1`, [deniedRally])).rows[0].status, 'resolved');
    const defenderEvent = (await pool.query(
      `SELECT detail FROM events WHERE account_id = $1 AND city_id = $2 AND type = 'pvp_raid' ORDER BY id DESC LIMIT 1`,
      [defender.id, fixedCityId],
    )).rows[0].detail as { conquest?: { denial?: string } };
    assert.equal(defenderEvent.conquest?.denial, 'TARGET_LEVEL_TOO_HIGH');
  });
});
