// AISLG-369：玩家之间占领分城（普通分城、固定城、存量旧名城）取消全部官府等级限制；
// 无主 NPC 城（含固定城）保留主城官府 ≥ 3 与出发城官府 ≥ 目标城等级。
// 覆盖出征预览、单人 / 联盟集结发起与到达复核、实际换主保留真实等级、主城 <3 + 名额满组合与 NPC 负例。
// 需要 TEST_DATABASE_URL（一次性临时库，不连共享库）。

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { FIXED_CITIES } from '../common/src/fixed-cities';
import { loadBuildingLevels } from '../common/src/production';
import { loadFixedCityByCityId } from '../common/src/fixed-city-db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { resolveMarchTarget } from '../api/src/march-target';
import { checkRallyTarget } from '../common/src/alliance-rally-target';
import { loadTileDetail } from '../api/src/views-world';
import { processDueMarches } from '../worker/src/world-tick';
import { processAllianceRallies } from '../worker/src/rally-tick';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const url = process.env.TEST_DATABASE_URL;
const STRONG = { archer: 10_000, militia: 1_000 };
const FIXED = FIXED_CITIES.find((city) => city.id === 4)!; // 邺城
const NPC_FIXED = FIXED_CITIES.find((city) => city.id === 5)!; // 另一座固定城（无主 NPC 负例）
const NPC_SNAPSHOT = {
  level: 25,
  garrison: {},
  stock: { gold: 0, wood: 0, food: 0, stone: 0, iron: 0 },
  buildings: {},
};

describe('AISLG-369 玩家分城占领取消官府等级限制（需 TEST_DATABASE_URL）', { skip: !url }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;
  let defender: { id: string; mainId: string };
  let low: { id: string; mainId: string };
  let lowFull: { id: string; mainId: string };
  let lv19: { id: string; mainId: string };
  let legacyOwner: { id: string; mainId: string };
  let banned: { id: string; mainId: string };
  let fixedCityId: string;
  let ordinaryCityId: string;
  let legacyCityId: string;
  let npcFixed = { x: NPC_FIXED.x, y: NPC_FIXED.y };
  let npcOrdinary = { x: 0, y: 0 };
  let nextX = 1000;
  let createdSeq = 0;

  async function makeAccount(name: string): Promise<string> {
    return (await pool.query(
      `INSERT INTO accounts (username, password_hash, newbie_until, self_truce_until)
       VALUES ($1, 'x', NULL, NULL) RETURNING id`,
      [name],
    )).rows[0].id as string;
  }

  async function makeCity(
    accountId: string,
    name: string,
    gov: number,
    x?: number,
    y?: number,
    famousName: string | null = null,
  ): Promise<string> {
    const cx = x ?? nextX++;
    const cy = y ?? 100;
    const seq = createdSeq++;
    const res = await pool.query(
      `INSERT INTO cities
         (account_id, name, gold, wood, food, stone, iron, x, y, durability, durability_settled_at,
          created_at, settled_at, famous_name)
       VALUES ($1, $2, 1000, 1000, 10000, 1000, 1000, $3, $4, 100, now(),
               now() + $5::int * interval '1 second', now(), $6)
       RETURNING id`,
      [accountId, name, cx, cy, seq, famousName],
    );
    const id = res.rows[0].id as string;
    await pool.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', $2)`, [id, gov]);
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

  async function resetBranch(cityId: string, ownerAccountId: string, gov: number): Promise<void> {
    await pool.query(`DELETE FROM city_army WHERE city_id = $1`, [cityId]);
    await pool.query(`DELETE FROM city_assist WHERE city_id = $1`, [cityId]);
    await pool.query(
      `UPDATE cities SET account_id = $2, guard_hero_id = NULL, durability = 1,
              durability_settled_at = now(), truce_until = NULL, settled_at = now(),
              mutiny_next_at = NULL, starve_warned_at = NULL,
              created_at = GREATEST(clock_timestamp(), (SELECT max(created_at) FROM cities WHERE account_id = $2) + interval '1 millisecond')
       WHERE id = $1`,
      [cityId, ownerAccountId],
    );
    await setGov(cityId, gov);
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

  async function insertRally(
    creatorId: string,
    fromCityId: string,
    target: { x: number; y: number; kind: 'player_branch' | 'npc_city'; cityId: string | null; accountId: string | null; name: string },
  ): Promise<string> {
    let allianceId = (await pool.query(`SELECT alliance_id FROM alliance_members WHERE account_id = $1`, [creatorId])).rows[0]
      ?.alliance_id as string | undefined;
    if (!allianceId) {
      allianceId = (await pool.query(
        `INSERT INTO alliances (name, leader_id) VALUES ($1, $2) RETURNING id`,
        [`rally-${creatorId.slice(0, 8)}`, creatorId],
      )).rows[0].id as string;
      await pool.query(
        `INSERT INTO alliance_members (account_id, alliance_id, role) VALUES ($1, $2, 'leader')`,
        [creatorId, allianceId],
      );
    }
    const from = (await pool.query(`SELECT x, y FROM cities WHERE id = $1`, [fromCityId])).rows[0] as { x: number; y: number };
    const rallyId = (await pool.query(
      `INSERT INTO alliance_rallies
         (alliance_id, creator_id, rally_city_id, rally_x, rally_y, rally_city_name,
          x, y, target_kind, target_city_id, target_account_id, target_name, task, status,
          expires_at, launched_at, arrive_at)
       VALUES ($1, $2, $3, $4, $5, 'rally', $6, $7, $8, $9, $10, $11, 'occupy', 'marching',
               now() + interval '1 hour', now() - interval '5 minutes', now())
       RETURNING id`,
      [allianceId, creatorId, fromCityId, from.x, from.y, target.x, target.y, target.kind, target.cityId, target.accountId, target.name],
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

  async function tileAt(x: number, y: number) {
    return (await pool.query(`SELECT * FROM world_tiles WHERE x = $1 AND y = $2`, [x, y])).rows[0];
  }

  async function resolveAs(accountId: string, mainId: string, x: number, y: number) {
    const client = await pool.connect();
    try {
      const fromGov = (await loadBuildingLevels(client, mainId)).government;
      return await resolveMarchTarget(client, accountId, mainId, await tileAt(x, y), 'occupy', fromGov, new Date());
    } finally {
      client.release();
    }
  }

  before(async () => {
    setTimeScaleCache(1);
    db = await createTempDatabase(url!, 'player_branch_occupy');
    pool = new pg.Pool({ connectionString: db.url, max: 6 });
    await ensureSchema(pool);
    for (const city of [FIXED, NPC_FIXED]) {
      await pool.query(
        `INSERT INTO fixed_cities (id, name, tier, x, y) VALUES ($1, $2, $3, $4, $5)`,
        [city.id, city.name, city.tier, city.x, city.y],
      );
    }
    defender = { id: await makeAccount('occ-def'), mainId: '' };
    defender.mainId = await makeCity(defender.id, '守方主城', 20);
    fixedCityId = await makeCity(defender.id, FIXED.name, 25, FIXED.x, FIXED.y);
    ordinaryCityId = await makeCity(defender.id, '守方普通分城', 20);
    legacyCityId = await makeCity(defender.id, '守方旧名城', 20, undefined, undefined, '襄阳');

    low = { id: await makeAccount('occ-low2'), mainId: '' };
    low.mainId = await makeCity(low.id, '低主城2', 2);
    lv19 = { id: await makeAccount('occ-lv19'), mainId: '' };
    lv19.mainId = await makeCity(lv19.id, '攻方19主城', 19);
    lowFull = { id: await makeAccount('occ-lowfull'), mainId: '' };
    lowFull.mainId = await makeCity(lowFull.id, '低主城满名额', 2);
    for (let i = 0; i < 60; i += 1) {
      await makeCity(lowFull.id, `满名额分城${i + 1}`, 1);
    }
    legacyOwner = { id: await makeAccount('occ-legacy-owner'), mainId: '' };
    legacyOwner.mainId = await makeCity(legacyOwner.id, '已有名城者主城', 5);
    await makeCity(legacyOwner.id, '已有旧名城', 5, undefined, undefined, '长安');
    banned = { id: await makeAccount('occ-banned'), mainId: '' };
    banned.mainId = await makeCity(banned.id, '封禁者主城', 5);
    await pool.query(
      `INSERT INTO famous_expiry_bans (famous_name, account_id, until) VALUES ('襄阳', $1, now() + interval '48 hours')`,
      [banned.id],
    );

    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, npc)
       VALUES ($1, $2, 'plain', 'npc_city', 25, NULL, $3::jsonb)`,
      [npcFixed.x, npcFixed.y, JSON.stringify(NPC_SNAPSHOT)],
    );
    npcOrdinary = { x: nextX++, y: 500 };
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, npc)
       VALUES ($1, $2, 'plain', 'npc_city', 20, NULL, $3::jsonb)`,
      [npcOrdinary.x, npcOrdinary.y, JSON.stringify({ ...NPC_SNAPSHOT, level: 20 })],
    );
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test('初核与预览：玩家分城不看任何官府等级；名额满只报 BRANCH_LIMIT；NPC 两项等级限制保留', async () => {
    const now = new Date();
    const client = await pool.connect();
    const rally = (account: { id: string }, x: number, y: number, fromGov: number) =>
      checkRallyTarget(client, {
        actorAccountId: account.id, creatorAccountId: account.id,
        occupyFromGovernment: fromGov, x, y, task: 'occupy', now,
      });
    const preview = (account: { id: string }, x: number, y: number) => loadTileDetail(pool, x, y, account.id);
    try {
      // 25 级邺城（玩家固定城）：主城 2 级 / 19 级攻方均不得因等级被挡
      for (const [account, gov] of [[low, 2], [lv19, 19]] as const) {
        const verdict = await resolveAs(account.id, account.mainId, FIXED.x, FIXED.y);
        assert.equal(verdict.purpose, 'occupy', `${gov} 级攻方对 25 级玩家邺城初核应通过`);
        const r = await rally(account, FIXED.x, FIXED.y, gov);
        assert.equal(r.ok, true, `${gov} 级攻方集结对 25 级玩家邺城应通过`);
        const detail = await preview(account, FIXED.x, FIXED.y);
        assert.equal(detail?.cityOccupy?.kind, 'fixed');
        assert.equal(detail?.cityOccupy?.targetGovernment, 25);
        assert.equal(detail?.cityOccupy?.denial, null, `${gov} 级攻方预览 25 级玩家固定城无拒绝`);
      }

      // 玩家普通分城：主城 2 级且名额未满放行；主城 2 级 + 名额已满返回 BRANCH_LIMIT（不是 GOVERNMENT_TOO_LOW）
      const ordX = (await pool.query(`SELECT x FROM cities WHERE id = $1`, [ordinaryCityId])).rows[0].x;
      const ordY = (await pool.query(`SELECT y FROM cities WHERE id = $1`, [ordinaryCityId])).rows[0].y;
      assert.equal((await resolveAs(low.id, low.mainId, ordX, ordY)).purpose, 'occupy');
      assert.equal((await rally(low, ordX, ordY, 2)).ok, true);
      const fullVerdict = await resolveAs(lowFull.id, lowFull.mainId, ordX, ordY);
      assert.equal(fullVerdict.reason, 'BRANCH_LIMIT');
      const fullRally = await rally(lowFull, ordX, ordY, 2);
      assert.equal(!fullRally.ok && fullRally.code, 'BRANCH_LIMIT');
      const fullDetail = await preview(lowFull, ordX, ordY);
      assert.equal(fullDetail?.cityOccupy?.kind, 'ordinary');
      assert.equal(fullDetail?.cityOccupy?.denial, 'BRANCH_LIMIT');
      // AISLG-370：固定城与普通分城共用 60 座上限，满额后同样拒绝为 BRANCH_LIMIT
      assert.equal((await resolveAs(lowFull.id, lowFull.mainId, FIXED.x, FIXED.y)).reason, 'BRANCH_LIMIT');
      assert.equal(await rally(lowFull, FIXED.x, FIXED.y, 2).then((r) => (!r.ok ? r.code : null)), 'BRANCH_LIMIT');

      // 存量旧名城：低级可占；已有一名前 1 座名城 / 封禁中保留原有拒绝
      const legX = (await pool.query(`SELECT x FROM cities WHERE id = $1`, [legacyCityId])).rows[0].x;
      const legY = (await pool.query(`SELECT y FROM cities WHERE id = $1`, [legacyCityId])).rows[0].y;
      assert.equal((await resolveAs(low.id, low.mainId, legX, legY)).purpose, 'occupy');
      assert.equal((await rally(low, legX, legY, 2)).ok, true);
      assert.equal((await preview(low, legX, legY))?.cityOccupy?.denial, null);
      assert.equal((await resolveAs(legacyOwner.id, legacyOwner.mainId, legX, legY)).reason, 'FAMOUS_LIMIT');
      assert.equal(
        await rally(legacyOwner, legX, legY, 5).then((r) => (!r.ok ? r.code : null)),
        'FAMOUS_LIMIT',
      );
      assert.equal((await preview(legacyOwner, legX, legY))?.cityOccupy?.denial, 'FAMOUS_LIMIT');
      assert.equal((await resolveAs(banned.id, banned.mainId, legX, legY)).reason, 'FAMOUS_BANNED');
      assert.equal(
        await rally(banned, legX, legY, 5).then((r) => (!r.ok ? r.code : null)),
        'FAMOUS_BANNED',
      );
      assert.equal((await preview(banned, legX, legY))?.cityOccupy?.denial, 'FAMOUS_BANNED');

      // 主城不可占领保留
      const defMainX = (await pool.query(`SELECT x FROM cities WHERE id = $1`, [defender.mainId])).rows[0].x;
      const defMainY = (await pool.query(`SELECT y FROM cities WHERE id = $1`, [defender.mainId])).rows[0].y;
      assert.equal((await resolveAs(low.id, low.mainId, defMainX, defMainY)).reason, 'TASK_INVALID_FOR_TARGET');
      assert.equal((await rally(low, defMainX, defMainY, 2)).ok, false);
      assert.equal((await preview(low, defMainX, defMainY))?.cityOccupy?.kind, 'main');

      // 无主 NPC 固定城（25 级）：主城 <3 返回 GOVERNMENT_TOO_LOW；19 级攻打 25 级返回 TARGET_LEVEL_TOO_HIGH
      assert.equal((await resolveAs(low.id, low.mainId, npcFixed.x, npcFixed.y)).reason, 'GOVERNMENT_TOO_LOW');
      assert.equal(
        await rally(low, npcFixed.x, npcFixed.y, 2).then((r) => (!r.ok ? r.code : null)),
        'GOVERNMENT_TOO_LOW',
      );
      assert.equal((await preview(low, npcFixed.x, npcFixed.y))?.cityOccupy?.denial, 'GOVERNMENT_TOO_LOW');
      assert.equal((await resolveAs(lv19.id, lv19.mainId, npcFixed.x, npcFixed.y)).reason, 'TARGET_LEVEL_TOO_HIGH');
      assert.equal(
        await rally(lv19, npcFixed.x, npcFixed.y, 19).then((r) => (!r.ok ? r.code : null)),
        'TARGET_LEVEL_TOO_HIGH',
      );
      assert.equal((await preview(lv19, npcFixed.x, npcFixed.y))?.cityOccupy?.denial, null);
      // 无主 NPC 普通城同样保留两项限制
      assert.equal((await resolveAs(low.id, low.mainId, npcOrdinary.x, npcOrdinary.y)).reason, 'GOVERNMENT_TOO_LOW');
      assert.equal((await resolveAs(lv19.id, lv19.mainId, npcOrdinary.x, npcOrdinary.y)).reason, 'TARGET_LEVEL_TOO_HIGH');
    } finally {
      client.release();
    }
  });

  test('单人到达：2 级主城 / 19 级攻方均可夺取 25 级邺城并保留官府 25；主城 <3 + 名额满被拒；旧名城资格保留', async () => {
    // 19 级攻方实际换主 25 级邺城
    await resetBranch(fixedCityId, defender.id, 25);
    const m19 = await insertMarch(lv19.id, lv19.mainId, FIXED.x, FIXED.y);
    await processDueMarches(pool);
    assert.equal(await ownerOf(fixedCityId), lv19.id);
    assert.equal((await loadBuildingLevels(pool, fixedCityId)).government, 25);
    assert.equal((await marchOutcome(m19)).occupied, true);

    // 主城 2 级（<3）+ 出发城 2 级实际换主 25 级邺城，城名 / 固定城身份 / 官府 25 保留
    await resetBranch(fixedCityId, defender.id, 25);
    const mLow = await insertMarch(low.id, low.mainId, FIXED.x, FIXED.y);
    await processDueMarches(pool);
    assert.equal(await ownerOf(fixedCityId), low.id);
    assert.equal((await loadBuildingLevels(pool, fixedCityId)).government, 25);
    const fixedRow = (await pool.query(`SELECT name FROM cities WHERE id = $1`, [fixedCityId])).rows[0] as { name: string };
    assert.equal(fixedRow.name, FIXED.name);
    assert.equal((await loadFixedCityByCityId(pool, fixedCityId))?.id, FIXED.id, '换主后固定城身份与经济档位不变');
    assert.equal((await marchOutcome(mLow)).occupied, true);
    await resetBranch(fixedCityId, defender.id, 25);

    // 主城 2 级实际换主 20 级普通分城
    await resetBranch(ordinaryCityId, defender.id, 20);
    const ordX = (await pool.query(`SELECT x FROM cities WHERE id = $1`, [ordinaryCityId])).rows[0].x;
    const ordY = (await pool.query(`SELECT y FROM cities WHERE id = $1`, [ordinaryCityId])).rows[0].y;
    const mOrd = await insertMarch(low.id, low.mainId, ordX, ordY);
    await processDueMarches(pool);
    assert.equal(await ownerOf(ordinaryCityId), low.id);
    assert.equal((await loadBuildingLevels(pool, ordinaryCityId)).government, 20);
    assert.equal((await marchOutcome(mOrd)).occupied, true);

    // 主城 2 级 + 名额已满：到达复核只降城防不换主，拒绝原因是 BRANCH_LIMIT
    await resetBranch(ordinaryCityId, defender.id, 20);
    const mFull = await insertMarch(lowFull.id, lowFull.mainId, ordX, ordY);
    await processDueMarches(pool);
    assert.equal(await ownerOf(ordinaryCityId), defender.id);
    const fullOutcome = await marchOutcome(mFull);
    assert.equal(fullOutcome.occupied, false);
    assert.equal(fullOutcome.denial, 'BRANCH_LIMIT');

    // 旧名城资格到达复核：已有 1 座 -> FAMOUS_LIMIT；无名城低级攻方 -> 换主并保留 famous_name / 等级
    await resetBranch(legacyCityId, defender.id, 20);
    const legX = (await pool.query(`SELECT x FROM cities WHERE id = $1`, [legacyCityId])).rows[0].x;
    const legY = (await pool.query(`SELECT y FROM cities WHERE id = $1`, [legacyCityId])).rows[0].y;
    const mLegacyDenied = await insertMarch(legacyOwner.id, legacyOwner.mainId, legX, legY);
    await processDueMarches(pool);
    assert.equal(await ownerOf(legacyCityId), defender.id);
    assert.equal((await marchOutcome(mLegacyDenied)).denial, 'FAMOUS_LIMIT');
    // 被拒一击仍会降城防并进入被动免战，重新布置目标城再让低级攻方夺取
    await resetBranch(legacyCityId, defender.id, 20);
    const mLegacyOk = await insertMarch(low.id, low.mainId, legX, legY);
    await processDueMarches(pool);
    assert.equal(await ownerOf(legacyCityId), low.id);
    assert.equal((await loadBuildingLevels(pool, legacyCityId)).government, 20);
    const legacyName = (await pool.query(`SELECT famous_name FROM cities WHERE id = $1`, [legacyCityId])).rows[0]
      .famous_name as string;
    assert.equal(legacyName, '襄阳');
    assert.equal((await marchOutcome(mLegacyOk)).occupied, true);
  });

  test('联盟集结到达：低级发起人夺取 25 级邺城保留等级；主城 <3 + 名额满被拒', async () => {
    await resetBranch(fixedCityId, defender.id, 25);
    const okRally = await insertRally(low.id, low.mainId, {
      x: FIXED.x, y: FIXED.y, kind: 'player_branch', cityId: fixedCityId, accountId: defender.id, name: FIXED.name,
    });
    await processAllianceRallies(pool);
    assert.equal(await ownerOf(fixedCityId), low.id, '主城 2 级发起人集结应可占下 25 级邺城');
    assert.equal((await loadBuildingLevels(pool, fixedCityId)).government, 25, '集结换主后真实等级不变');
    assert.equal(
      (await pool.query(`SELECT status FROM alliance_rallies WHERE id = $1`, [okRally])).rows[0].status,
      'resolved',
    );

    await resetBranch(ordinaryCityId, defender.id, 20);
    const ordX = (await pool.query(`SELECT x FROM cities WHERE id = $1`, [ordinaryCityId])).rows[0].x;
    const ordY = (await pool.query(`SELECT y FROM cities WHERE id = $1`, [ordinaryCityId])).rows[0].y;
    const deniedRally = await insertRally(lowFull.id, lowFull.mainId, {
      x: ordX, y: ordY, kind: 'player_branch', cityId: ordinaryCityId, accountId: defender.id, name: '守方普通分城',
    });
    await processAllianceRallies(pool);
    assert.equal(await ownerOf(ordinaryCityId), defender.id, '主城 <3 且名额已满的集结不能换主');
    assert.equal(
      (await pool.query(`SELECT status FROM alliance_rallies WHERE id = $1`, [deniedRally])).rows[0].status,
      'resolved',
    );
    const defenderEvent = (await pool.query(
      `SELECT detail FROM events WHERE account_id = $1 AND city_id = $2 AND type = 'pvp_raid' ORDER BY id DESC LIMIT 1`,
      [defender.id, ordinaryCityId],
    )).rows[0].detail as { conquest?: { denial?: string } };
    assert.equal(defenderEvent.conquest?.denial, 'BRANCH_LIMIT');
  });

  test('无主 NPC 城到达复核仍拒：主城 <3 报 GOVERNMENT_TOO_LOW，出发城等级不足报 TARGET_LEVEL_TOO_HIGH', async () => {
    const lowMarch = await insertMarch(low.id, low.mainId, npcFixed.x, npcFixed.y);
    await processDueMarches(pool);
    assert.equal((await tileAt(npcFixed.x, npcFixed.y)).kind, 'npc_city');
    const lowEvent = await marchOutcome(lowMarch);
    assert.equal(lowEvent.occupied, false);
    assert.equal(lowEvent.denial, 'GOVERNMENT_TOO_LOW');

    const lv19March = await insertMarch(lv19.id, lv19.mainId, npcFixed.x, npcFixed.y);
    await processDueMarches(pool);
    assert.equal((await tileAt(npcFixed.x, npcFixed.y)).kind, 'npc_city');
    const lv19Event = await marchOutcome(lv19March);
    assert.equal(lv19Event.occupied, false);
    assert.equal(lv19Event.denial, 'TARGET_LEVEL_TOO_HIGH');

    const rallyId = await insertRally(lv19.id, lv19.mainId, {
      x: npcFixed.x, y: npcFixed.y, kind: 'npc_city', cityId: null, accountId: null, name: NPC_FIXED.name,
    });
    await processAllianceRallies(pool);
    assert.equal((await tileAt(npcFixed.x, npcFixed.y)).kind, 'npc_city');
    assert.equal(
      (await pool.query(`SELECT status FROM alliance_rallies WHERE id = $1`, [rallyId])).rows[0].status,
      'resolved',
    );
  });
});
