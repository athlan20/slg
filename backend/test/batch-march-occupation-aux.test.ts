import assert from 'node:assert/strict';
import test from 'node:test';
import { type BatchMarchResponseData } from '../common/src/batch-march';
import { Op } from '../common/src/protocol';
import { createBatchMarchHarness, seedAccountCity, seedWildernessRange } from './batch-march-harness';

test('AISLG-403: 按整批任务加载占领统计，按提交顺序写入行军与事件', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const h = await createBatchMarchHarness('bm_aux');
  try {
    const p = h.setupPool;
    const a = await seedAccountCity(p, 'aux_a', 50, 50, { gov: 3, parade: 10, militia: 30 });
    const b = await seedAccountCity(p, 'aux_b', 60, 51);
    const { rows: [{ id: ownBranch }] } = await p.query<{ id: string }>(
      `INSERT INTO cities (account_id, name, x, y, gold, wood, food) VALUES ($1, 'owned branch', 51, 51, 0, 0, 0) RETURNING id`,
      [a.accountId],
    );
    await seedWildernessRange(p, Array.from({ length: 13 }, (_, i) => ({ x: i + 51, y: 50 })));
    await p.query(
      `INSERT INTO fixed_cities (id, name, tier, x, y)
       VALUES (9001, 'fixed discard', 'A', 52, 50), (9002, 'fixed cooldown', 'A', 53, 50)`,
    );
    await p.query(
      `UPDATE world_tiles SET kind = 'npc_city', npc = jsonb_build_object(
         'name', 'NPC', 'garrison', '{}'::jsonb,
         'famous', jsonb_build_object('name', '旧名城', 'outerGarrison', '{}'::jsonb,
           'outerClearedAt', CASE WHEN x = 55 THEN now() END)),
         plundered_at = CASE WHEN x IN (53, 54, 55) THEN now() END
       WHERE y = 50 AND x BETWEEN 52 AND 55`,
    );
    await p.query(
      `INSERT INTO city_discards (x, y, account_id, until) VALUES (52, 50, $1, now() + interval '1 hour')`,
      [a.accountId],
    );
    const { rows: [{ id: campEvent }] } = await p.query<{ id: string }>(
      `INSERT INTO yt_events (status, started_at, ends_at, total_camps, cleared_camps)
       VALUES ('active', now(), now() + interval '1 hour', 1, 0) RETURNING id`,
    );
    await p.query(`INSERT INTO yt_camps (event_id, x, y, tier, status) VALUES ($1, 56, 50, 'small', 'active')`, [campEvent]);
    await p.query(`UPDATE world_tiles SET owner_city_id = $1 WHERE x = 57 AND y = 50`, [ownBranch]);
    await p.query(`UPDATE world_tiles SET owner_city_id = $1 WHERE x = 58 AND y = 50`, [b.cityId]);
    await p.query(`UPDATE world_tiles SET owner_city_id = $1 WHERE x IN (62, 63) AND y = 50`, [a.cityId]);
    await p.query(
      `UPDATE accounts SET item_truce_city_id = $1, item_truce_until = now() + interval '1 hour' WHERE id = $2`,
      [a.cityId, a.accountId],
    );

    const item = (x: number, task?: 'plunder' | 'occupy', militia = 2) => ({ x, y: 50, task, troops: { militia } });
    const run = async (marches: ReturnType<typeof item>[], expected: string[], hasOccupy: boolean) => {
      h.tracker.reset();
      const response = await h.send(a.accountId, Op.BATCH_MARCH, { cityId: a.cityId, marches });
      assert.equal(response.frame.ok, true);
      const aux = h.tracker.writeQueries.filter((sql) => sql.includes('AS owned_cities'));
      assert.equal(aux.length, 1);
      for (const clause of ['wilderness_count', 'city_wild_count', 'city_buildings', 'city_discards', 'ORDER BY oc.created_at']) {
        assert.equal(aux[0].includes(clause), hasOccupy, clause);
      }
      assert.match(aux[0], /AS fixed_tiles/);

      const { results } = response.frame.data as unknown as BatchMarchResponseData;
      assert.deepEqual(results.map((r) => r.ok ? r.march.purpose : r.error), expected);
      assert.equal(results.length, marches.length);
      assert.equal(response.pushes.length, expected.filter((outcome) => outcome === 'plunder' || outcome === 'occupy').length);

      const actualMarches = await p.query(`SELECT id, x, y, purpose, troops FROM marches WHERE account_id = $1 ORDER BY x`, [a.accountId]);
      const actualEvents = await p.query(
        `SELECT build_id, detail->>'task' AS task, detail->>'purpose' AS purpose, detail->'troops' AS troops
         FROM events WHERE account_id = $1 AND type = 'march_started' ORDER BY detail->>'x'`,
        [a.accountId],
      );
      const successes = results.flatMap((r, i) => {
        assert.equal(r.index, i);
        if (!r.ok) return [];
        const { x, y, troops } = marches[i];
        assert.equal(r.march.x, x);
        assert.equal(r.march.y, y);
        return [{ id: r.march.id, x, y, purpose: r.march.purpose, troops }];
      }).sort((left, right) => left.x - right.x);
      assert.deepEqual(actualMarches.rows, successes);
      assert.deepEqual(actualEvents.rows, successes.map((m) => ({
        build_id: m.id, task: m.purpose, purpose: m.purpose, troops: m.troops,
      })));
      const army = await p.query(`SELECT count FROM city_army WHERE city_id = $1 AND troop = 'militia'`, [a.cityId]);
      assert.equal(Number(army.rows[0].count), 30 - successes.reduce((used, m) => used + m.troops.militia, 0));

      await p.query(`DELETE FROM marches WHERE account_id = $1`, [a.accountId]);
      await p.query(`DELETE FROM events WHERE account_id = $1`, [a.accountId]);
      await p.query(`UPDATE city_army SET count = 30 WHERE city_id = $1 AND troop = 'militia'`, [a.cityId]);
    };

    await run(
      [item(51), item(51), item(52), item(53), item(54), item(55), item(56), item(57), item(58), item(59, 'plunder', 90)],
      ['plunder', 'TARGET_NOT_ATTACKABLE', 'plunder', 'PLUNDER_COOLDOWN', 'plunder', 'PLUNDER_COOLDOWN',
        'TARGET_NOT_ATTACKABLE', 'TARGET_NOT_ATTACKABLE', 'SELF_TRUCE_ACTIVE', 'INSUFFICIENT_TROOPS'],
      false,
    );

    await run(
      [item(52, 'occupy'), item(53, 'occupy'), item(54, 'occupy'), item(55, 'occupy'), item(56, 'occupy'),
        item(58, 'occupy'), item(59, 'occupy'), item(61, 'occupy')],
      ['DISCARD_COOLDOWN', 'occupy', 'NPC_CITY_NOT_OCCUPIABLE', 'NPC_CITY_NOT_OCCUPIABLE', 'TARGET_NOT_ATTACKABLE',
        'SELF_TRUCE_ACTIVE', 'occupy', 'TERRITORY_LIMIT'],
      true,
    );

    await p.query(
      `INSERT INTO cities (account_id, name, x, y, gold, wood, food)
       SELECT $1, 'branch ' || x, x, 70, 0, 0, 0 FROM generate_series(1, 58) AS x`,
      [a.accountId],
    );
    await p.query(`UPDATE world_tiles SET kind = 'npc_city', npc = '{"name":"NPC","garrison":{}}' WHERE x = 61 AND y = 50`);
    await run(
      [item(52, 'occupy'), item(53, 'occupy', 90), item(54), item(53, 'occupy'), item(61, 'occupy'), item(51)],
      ['DISCARD_COOLDOWN', 'INSUFFICIENT_TROOPS', 'plunder', 'occupy', 'BRANCH_LIMIT', 'plunder'],
      true,
    );

    await p.query(
      `WITH branches AS (
         SELECT id, row_number() OVER (ORDER BY x, y) AS n FROM cities WHERE account_id = $1 AND id <> $2
       )
       INSERT INTO world_tiles (x, y, kind, terrain, level, owner_city_id)
       SELECT ground.x, 80, 'wilderness', 'forest', 1, b.id
       FROM generate_series(1, 437) AS ground(x) JOIN branches b ON b.n = (ground.x - 1) % 59 + 1`,
      [a.accountId, a.cityId],
    );
    await run(
      [item(59, 'occupy'), item(61, 'occupy'), item(51)],
      ['occupy', 'TERRITORY_TOTAL_LIMIT', 'plunder'],
      true,
    );

    await p.query(`UPDATE cities SET move_lock_until = now() + interval '1 hour' WHERE id = $1`, [a.cityId]);
    await run(
      [item(54), item(56), item(51)],
      ['MOVE_CITY_ATTACK_LOCK', 'MOVE_CITY_ATTACK_LOCK', 'plunder'],
      false,
    );
    await run(
      [item(54), item(56, 'occupy'), item(51, 'occupy')],
      ['MOVE_CITY_ATTACK_LOCK', 'MOVE_CITY_ATTACK_LOCK', 'occupy'],
      true,
    );
  } finally {
    await h.close();
  }
});
