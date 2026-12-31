import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { EventType, Op } from '../common/src/protocol';
import { setFogEnabledCache } from '../common/src/fog-config';
import { isCellExplored, markSquare, newFogBits } from '../common/src/fog';
import { readFogBits } from '../common/src/fog-db';
import type { BatchMarchResponseData } from '../common/src/batch-march';
import { processDueMarches } from '../worker/src/world-tick';
import { createBatchMarchHarness, seedAccountCity, seedWildernessRange } from './batch-march-harness';

const endpoint = (x: number, y: number, militia = 1) => ({ x, y, troops: { militia }, task: 'plunder' });
const isMarchVisionQuery = (sql: string) => sql.includes('SELECT m.x AS tx, m.y AS ty');
const isRelationsQuery = (sql: string) => sql.includes('AS can_assist');

test('AISLG-404: 迷雾开关、冷却、友方及移动视野、迁城锁、混合批次和到达结算', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const h = await createBatchMarchHarness('bm_fog');
  const { setupPool: pool, tracker } = h;
  try {
    const a = await seedAccountCity(pool, 'fog_a', 100, 100, { gov: 20, parade: 20, militia: 5000 });
    const ally = await seedAccountCity(pool, 'fog_ally', 700, 700);
    const friendly = await seedAccountCity(pool, 'fog_friendly', 701, 701);
    const alliance = await pool.query(`INSERT INTO alliances (name, leader_id) VALUES ('友方', $1) RETURNING id`, [a.accountId]);
    const friendlyAlliance = await pool.query(`INSERT INTO alliances (name, leader_id) VALUES ('友盟', $1) RETURNING id`, [friendly.accountId]);
    await pool.query(
      `INSERT INTO alliance_members (account_id, alliance_id, role)
       VALUES ($1, $3, 'leader'), ($2, $3, 'member'), ($4, $5, 'leader')`,
      [a.accountId, ally.accountId, alliance.rows[0].id, friendly.accountId, friendlyAlliance.rows[0].id],
    );
    await pool.query(
      `INSERT INTO alliance_relations (a_id, b_id, relation) VALUES (LEAST($1::uuid, $2::uuid), GREATEST($1::uuid, $2::uuid), 'friendly')`,
      [alliance.rows[0].id, friendlyAlliance.rows[0].id],
    );
    await seedWildernessRange(pool, [
      { x: 101, y: 100 }, { x: 102, y: 100 }, { x: 125, y: 100 },
      { x: 500, y: 500 }, { x: 800, y: 800 }, { x: 801, y: 800 }, { x: 802, y: 800 },
    ]);
    await pool.query(`UPDATE world_tiles SET plundered_at = now() WHERE x IN (102, 125, 500, 800, 802)`);
    await pool.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, started_at, arrive_at)
       VALUES ($1, $2, 900, 900, '{"scout":1}', 'scout', 'marching', 'agent', now() - interval '1 hour', now() + interval '1 hour')`,
      [a.accountId, a.cityId],
    );

    const send = async (marches: ReturnType<typeof endpoint>[]) => {
      tracker.reset();
      const { frame, pushes } = await h.send(a.accountId, Op.BATCH_MARCH, { cityId: a.cityId, marches });
      assert.equal(frame.ok, true);
      const results = (frame.data as unknown as BatchMarchResponseData).results;
      assert.equal(pushes.length, results.filter((r) => r.ok).length);
      assert.deepEqual(results.map((r) => r.index), marches.map((_, index) => index));
      return results.map((result) => {
        if (!result.ok) {
          if (result.error === 'PLUNDER_COOLDOWN') assert.ok(result.retryAfterSeconds && result.retryAfterSeconds > 0);
          return result.error;
        }
        assert.equal(result.march.purpose, 'plunder');
        assert.equal('fogDenied' in result.march, false);
        assert.equal('fog_denied' in result.march, false);
        return 'ok';
      });
    };

    assert.deepEqual(await send([endpoint(800, 800)]), ['PLUNDER_COOLDOWN']);
    assert.equal(await readFogBits(pool, a.accountId), null);
    assert.equal(tracker.writeQueries.filter(isMarchVisionQuery).length, 0);

    setFogEnabledCache(true);
    assert.deepEqual(await send([endpoint(101, 100, 1500)]), ['ok']);
    assert.equal(tracker.writeQueries.filter(isMarchVisionQuery).length, 0);
    const opening = await readFogBits(pool, a.accountId);
    assert.ok(opening && isCellExplored(opening, 125, 100));
    assert.equal(isCellExplored(opening, 800, 800), false);
    assert.equal((await pool.query(`SELECT 1 FROM fog_seen WHERE account_id = $1 AND x = 100 AND y = 100`, [a.accountId])).rowCount, 1);

    assert.deepEqual(await send([endpoint(102, 100), endpoint(125, 100), endpoint(700, 700), endpoint(701, 701)]),
      ['PLUNDER_COOLDOWN', 'PLUNDER_COOLDOWN', 'TARGET_NOT_ATTACKABLE', 'TARGET_NOT_ATTACKABLE']);
    assert.equal(tracker.writeQueries.filter(isMarchVisionQuery).length, 0);
    assert.equal(tracker.writeQueries.filter(isRelationsQuery).length, 1);

    assert.deepEqual(await send([endpoint(800, 800), endpoint(500, 500), endpoint(801, 800, 1500), endpoint(802, 800)]),
      ['ok', 'PLUNDER_COOLDOWN', 'ok', 'ok']);
    assert.equal(tracker.writeQueries.filter(isMarchVisionQuery).length, 1);

    await pool.query(`UPDATE cities SET move_lock_until = now() + interval '1 hour' WHERE id = $1`, [a.cityId]);
    assert.deepEqual(await send([endpoint(900, 900), endpoint(700, 700), endpoint(125, 100), endpoint(102, 100)]),
      ['ok', 'MOVE_CITY_ATTACK_LOCK', 'ok', 'PLUNDER_COOLDOWN']);
    assert.equal(tracker.writeQueries.filter(isMarchVisionQuery).length, 1);
    const flags = await pool.query(
      `SELECT x, fog_denied, move_locked_pve FROM marches WHERE account_id = $1 AND purpose = 'plunder' ORDER BY x`,
      [a.accountId],
    );
    assert.deepEqual(flags.rows, [
      { x: 101, fog_denied: false, move_locked_pve: false },
      { x: 125, fog_denied: true, move_locked_pve: true },
      { x: 800, fog_denied: true, move_locked_pve: false },
      { x: 801, fog_denied: false, move_locked_pve: false },
      { x: 802, fog_denied: true, move_locked_pve: false },
      { x: 900, fog_denied: true, move_locked_pve: true },
    ]);

    // 即使冷却消失，已盲派的拒绝项也只返程，合法远端目标照常结算掠夺。
    await pool.query(`UPDATE world_tiles SET plundered_at = NULL WHERE x IN (125, 800, 802)`);
    await pool.query(`UPDATE marches SET arrive_at = now() - interval '1 second' WHERE account_id = $1 AND purpose = 'plunder'`, [a.accountId]);
    assert.equal(await processDueMarches(pool), flags.rowCount);
    const arrival = await pool.query(
      `SELECT (detail->>'x')::int AS x, detail->>'outcome' AS outcome,
              detail ? 'reportId' AS report, detail->>'returning' IS NOT NULL AS returning
       FROM events WHERE type = $1 AND account_id = $2 ORDER BY x`,
      [EventType.MARCH_COMPLETED, a.accountId],
    );
    assert.deepEqual(arrival.rows.map(({ x, report, returning }) => ({ x, report, returning })), [
      { x: 101, report: true, returning: true },
      { x: 125, report: false, returning: true },
      { x: 800, report: false, returning: true },
      { x: 801, report: true, returning: true },
      { x: 802, report: false, returning: true },
      { x: 900, report: false, returning: true },
    ]);
    assert.deepEqual(arrival.rows.filter((r) => !r.report).map((r) => r.outcome), Array(4).fill('aborted'));
    const plundered = await pool.query(`SELECT x FROM world_tiles WHERE x IN (101, 125, 800, 801, 802) AND plundered_at IS NOT NULL ORDER BY x`);
    assert.deepEqual(plundered.rows.map((r) => r.x), [101, 801]);
  } finally {
    setFogEnabledCache(null);
    await h.close();
  }
});

test('AISLG-404: 无需实时视野时仍记录新区块，失败回滚且并发追加不会丢失', {
  skip: !process.env.TEST_DATABASE_URL,
  timeout: 15_000,
}, async () => {
  const h = await createBatchMarchHarness('bm_fog_concurrent');
  const { setupPool: pool, tracker } = h;
  try {
    const a = await seedAccountCity(pool, 'fog_concurrent', 100, 100, { militia: 100 });
    await seedWildernessRange(pool, [{ x: 101, y: 100 }, { x: 102, y: 100 }, { x: 300, y: 300 }]);
    await pool.query(`UPDATE world_tiles SET plundered_at = now() WHERE x = 102 AND y = 100`);
    await pool.query(`UPDATE world_tiles SET owner_city_id = $1 WHERE x = 300 AND y = 300`, [a.cityId]);
    const original = newFogBits();
    markSquare(original, 100, 100, 30);
    await pool.query(`INSERT INTO fog_explored (account_id, bits) VALUES ($1, $2)`, [a.accountId, Buffer.from(original)]);
    setFogEnabledCache(true);

    const failed = await h.send(a.accountId, Op.BATCH_MARCH, { marches: [endpoint(102, 100)] });
    assert.equal((failed.frame.data as unknown as BatchMarchResponseData).results[0].ok, false);
    assert.deepEqual(await readFogBits(pool, a.accountId), original);
    assert.equal((await pool.query(`SELECT 1 FROM fog_seen WHERE account_id = $1`, [a.accountId])).rowCount, 0);

    tracker.reset();
    const concurrent = await pool.connect();
    let request: ReturnType<typeof h.send> | undefined;
    try {
      await concurrent.query('BEGIN');
      const newer = original.slice();
      markSquare(newer, 600, 600, 0);
      await concurrent.query(`UPDATE fog_explored SET bits = $2 WHERE account_id = $1`, [a.accountId, Buffer.from(newer)]);
      request = h.send(a.accountId, Op.BATCH_MARCH, { marches: [endpoint(101, 100)] });
      // 等待请求从无锁预读进入锁后重读，然后提交另一事务的区块。
      for (let attempt = 0; ; attempt++) {
        const waiting = await pool.query(
          `SELECT 1 FROM pg_stat_activity
           WHERE datname = current_database() AND query LIKE 'SELECT bits FROM fog_explored%FOR UPDATE'
             AND cardinality(pg_blocking_pids(pid)) > 0`,
        );
        if (waiting.rowCount) break;
        assert.ok(attempt < 200, 'batch must wait on the exploration row');
        await setTimeout(5);
      }
      await concurrent.query('COMMIT');
      const { frame } = await request;
      assert.equal((frame.data as unknown as BatchMarchResponseData).results[0].ok, true);
    } finally {
      await concurrent.query('ROLLBACK');
      concurrent.release();
      await request;
    }

    assert.equal(tracker.writeQueries.filter(isMarchVisionQuery).length, 0);
    const merged = await readFogBits(pool, a.accountId);
    assert.ok(merged && isCellExplored(merged, 300, 300) && isCellExplored(merged, 600, 600));
    const seen = await pool.query(`SELECT kind, owner_city_id FROM fog_seen WHERE account_id = $1 AND x = 300 AND y = 300`, [a.accountId]);
    assert.deepEqual(seen.rows, [{ kind: 'wilderness', owner_city_id: a.cityId }]);
  } finally {
    setFogEnabledCache(null);
    await h.close();
  }
});
