// AISLG-397：消除 world_tiles 关联 cities 的全扫 Merge Join 陷阱。
// 在临时 PostgreSQL 集群上构造逼近生产规模（1,000 城、7,500 有主地块、100,000 背景地块、2,500 在途行军），
// 同时验证：
// 1. 语义边界与等价性（61 城大户、0 城/0 野地、来袭/战乱/丰收令/迷雾视野/分城统计/批量出征/联盟详情与势力）；
// 2. 实际下发 SQL 的 EXPLAIN (ANALYZE, BUFFERS) 全部命中精确 owner_city_id = ANY，不再扫全服有主地块。

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { loadCapitalSwapFlags, loadIncomingAttack } from '../common/src/capital-swap-db';
import { loadMoveCityView } from '../common/src/move-city-db';
import { loadHarvestOrderExtras, loadHarvestOrderState } from '../common/src/harvest-order-db';
import { ownVisionSources } from '../common/src/fog-db';
import { FOG_VISION, wildernessVisionRadius } from '../common/src/fog';
import { loadBranchStanding, loadWildernessCount } from '../common/src/branch-city-db';
import { computeAlliancePowers, loadDetail } from '../common/src/alliance-db';
import { emptyItems } from '../common/src/items';
import { setFogEnabledCache } from '../common/src/fog-config';
import { loadBatchMarchAux } from '../api/src/batch-march-preload';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;

interface CapturedQuery {
  sql: string;
  params: unknown[];
}

function capturePool(pool: pg.Pool): { proxy: pg.Pool; queries: CapturedQuery[] } {
  const queries: CapturedQuery[] = [];
  const origQuery = pool.query.bind(pool);
  const proxy = Object.create(pool) as pg.Pool;
  (proxy as unknown as { query: typeof pool.query }).query = ((sqlOrConfig: unknown, values?: unknown[]) => {
    const sql = typeof sqlOrConfig === 'string'
      ? sqlOrConfig
      : (sqlOrConfig as { text?: string })?.text ?? '';
    const params = Array.isArray(values)
      ? values
      : (sqlOrConfig as { values?: unknown[] })?.values ?? [];
    queries.push({ sql, params });
    return (origQuery as (...args: unknown[]) => Promise<pg.QueryResult>)(sqlOrConfig, values);
  }) as typeof pool.query;
  return { proxy, queries };
}

function captureClient(client: pg.PoolClient): { proxy: pg.PoolClient; queries: CapturedQuery[] } {
  const queries: CapturedQuery[] = [];
  const origQuery = client.query.bind(client);
  const proxy = Object.create(client) as pg.PoolClient;
  (proxy as unknown as { query: typeof client.query }).query = ((sqlOrConfig: unknown, values?: unknown[]) => {
    const sql = typeof sqlOrConfig === 'string'
      ? sqlOrConfig
      : (sqlOrConfig as { text?: string })?.text ?? '';
    const params = Array.isArray(values)
      ? values
      : (sqlOrConfig as { values?: unknown[] })?.values ?? [];
    queries.push({ sql, params });
    return (origQuery as (...args: unknown[]) => Promise<pg.QueryResult>)(sqlOrConfig, values);
  }) as typeof client.query;
  return { proxy, queries };
}

async function explainPlan(pool: pg.Pool, sql: string, params: unknown[]): Promise<string> {
  const res = await pool.query<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params);
  return res.rows.map((r) => r['QUERY PLAN']).join('\n');
}

function assertExactOwnerAnyPlan(plan: string, label: string): void {
  assert.match(
    plan,
    /Index Cond: \(owner_city_id = ANY/,
    `${label}: 预期命中精确 Index Cond: (owner_city_id = ANY (...))，实际计划:\n${plan}`,
  );
  assert.doesNotMatch(
    plan,
    /Index Scan using idx_world_tiles_owner[^\n]*rows=\d{5,}/,
    `${label}: 不应全量扫描 idx_world_tiles_owner，实际计划:\n${plan}`,
  );
  assert.doesNotMatch(
    plan,
    /Merge Join[\s\S]{0,400}idx_world_tiles_owner[\s\S]{0,200}actual[^\n]*rows=([5-9]\d{3}|\d{5,})/,
    `${label}: 不应出现大范围 Merge Join 扫全服有主地块，实际计划:\n${plan}`,
  );
}

describe('AISLG-397 world_tiles owner_city_id Merge Join 优化（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let tmp: TempDatabase;
  let pool: pg.Pool;
  let whaleId: string;
  let enemyId: string;
  let zeroCityId: string;
  let zeroWildId: string;
  let allianceId: string;
  let whaleCityIds: string[] = [];
  let otherCityIds: string[] = [];
  let whaleCityNames = new Map<string, string>();
  let targetWild: { x: number; y: number; ownerCityId: string; terrain: string };
  let attackWild: { x: number; y: number; ownerCityId: string };
  let watchtowerWild: { x: number; y: number; terrain: string; level: number };

  before(async () => {
    setFogEnabledCache(false);
    tmp = await createTempDatabase(dbUrl!, 'aislg397');
    pool = new pg.Pool({ connectionString: tmp.url });
    await ensureSchema(pool);

    // 200 个基础账号 + 1 个 0 城账号 + 1 个 1 城 0 野地账号
    const accts = await pool.query<{ id: string }>(
      `INSERT INTO accounts (username, password_hash)
       SELECT 'p_' || g, 'h' FROM generate_series(1, 200) g RETURNING id`,
    );
    const ids = accts.rows.map((r) => r.id);
    whaleId = ids[0];
    enemyId = ids[1];
    const extras = await pool.query<{ id: string }>(
      `INSERT INTO accounts (username, password_hash) VALUES ('zero_city', 'h'), ('zero_wild', 'h') RETURNING id`,
    );
    zeroCityId = extras.rows[0].id;
    zeroWildId = extras.rows[1].id;

    // 1,000 座城（61 座归大户，939 座分散归其他账号）+ 1 座归 zeroWildId
    const wcRes = await pool.query<{ id: string; name: string }>(
      `INSERT INTO cities (account_id, name, level, x, y, gold, wood, food, stone, iron, created_at)
       SELECT $1, 'Whale_' || g, 1, (g - 1) % 500, (g - 1) / 500,
              1000, 1000, 1000, 1000, 1000,
              now() - interval '10 days' + (g || ' seconds')::interval
       FROM generate_series(1, 61) g
       RETURNING id, name`,
      [whaleId],
    );
    whaleCityIds = wcRes.rows.map((r) => r.id);
    whaleCityNames = new Map(wcRes.rows.map((r) => [r.id, r.name]));

    const others = ids.slice(1);
    const ocRes = await pool.query<{ id: string }>(
      `INSERT INTO cities (account_id, name, level, x, y, gold, wood, food, stone, iron, created_at)
       SELECT ($1::uuid[])[1 + ((g - 1) % $2)], 'Other_' || g, 1,
              (g + 60) % 500, (g + 60) / 500,
              1000, 1000, 1000, 1000, 1000,
              now() - interval '10 days' + (g || ' seconds')::interval
       FROM generate_series(1, 939) g
       RETURNING id`,
      [others, others.length],
    );
    otherCityIds = ocRes.rows.map((r) => r.id);

    await pool.query(
      `INSERT INTO cities (account_id, name, level, x, y, gold, wood, food, stone, iron)
       VALUES ($1, 'Lonely', 1, 499, 199, 1000, 1000, 1000, 1000, 1000)`,
      [zeroWildId],
    );

    // 100,000 背景地块 (500 x 200)
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level)
       SELECT x, y,
              (ARRAY['plain','forest','hill','mountain','lake'])[1 + ((x + y) % 5)],
              'wilderness', 1 + ((x + y) % 10)
       FROM generate_series(0, 499) x
       CROSS JOIN generate_series(0, 199) y`,
    );
    await pool.query(
      `UPDATE world_tiles wt SET kind = 'city', owner_city_id = c.id
       FROM cities c WHERE wt.x = c.x AND wt.y = c.y`,
    );
    // 分配 440 块野地给大户 61 座城，6,060 块给其他玩家（含城池共 ~7,501 块有主地块）
    await pool.query(
      `WITH targets AS (
         SELECT x, y, row_number() OVER (ORDER BY y, x) AS rn
         FROM world_tiles WHERE y >= 10 AND y < 30 AND owner_city_id IS NULL LIMIT 6500
       )
       UPDATE world_tiles wt
       SET owner_city_id = CASE
         WHEN t.rn <= 440 THEN ($1::uuid[])[1 + ((t.rn - 1) % $2)]
         ELSE ($3::uuid[])[1 + ((t.rn - 441) % $4)]
       END
       FROM targets t WHERE wt.x = t.x AND wt.y = t.y`,
      [whaleCityIds, whaleCityIds.length, otherCityIds, otherCityIds.length],
    );

    // 取大户前两块不同所属城的野地用于行军边界测试
    const wtRes = await pool.query<{ x: number; y: number; owner_city_id: string; terrain: string }>(
      `SELECT x, y, owner_city_id, terrain FROM world_tiles
       WHERE owner_city_id = ANY($1::uuid[]) AND kind = 'wilderness'
       ORDER BY owner_city_id, y, x`,
      [whaleCityIds],
    );
    targetWild = {
      x: wtRes.rows[0].x,
      y: wtRes.rows[0].y,
      ownerCityId: wtRes.rows[0].owner_city_id,
      terrain: wtRes.rows[0].terrain,
    };
    const diff = wtRes.rows.find((r) => r.owner_city_id !== targetWild.ownerCityId)!;
    attackWild = { x: diff.x, y: diff.y, ownerCityId: diff.owner_city_id };

    // 在一块大户野地上建 2 级望楼
    watchtowerWild = { x: wtRes.rows[2].x, y: wtRes.rows[2].y, terrain: wtRes.rows[2].terrain, level: 2 };
    await pool.query(
      `INSERT INTO wilderness_facilities (x, y, kind, level, city_id) VALUES ($1, $2, 'watchtower', 2, $3)`,
      [watchtowerWild.x, watchtowerWild.y, wtRes.rows[2].owner_city_id],
    );

    // 2,500 条在途背景行军（指向非大户地块）
    await pool.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, purpose, troops, status, initiator, arrive_at)
       SELECT ($1::uuid[])[1 + (g % $2)], ($3::uuid[])[1 + (g % $4)],
              g % 500, 80 + ((g / 500) % 100),
              (ARRAY['plunder','occupy','scout','return'])[1 + (g % 4)],
              '{"infantry": 100}'::jsonb, 'marching', 'player', now() + interval '10 minutes'
       FROM generate_series(1, 2500) g`,
      [others, others.length, otherCityIds, otherCityIds.length],
    );

    // 联盟（含大户与 29 个其他成员）
    const al = await pool.query<{ id: string }>(
      `INSERT INTO alliances (name, leader_id) VALUES ('BigAl', $1) RETURNING id`,
      [whaleId],
    );
    allianceId = al.rows[0].id;
    await pool.query(
      `INSERT INTO alliance_members (account_id, alliance_id, role)
       SELECT ($1::uuid[])[g], $2, CASE WHEN g = 1 THEN 'leader' ELSE 'member' END
       FROM generate_series(1, 30) g`,
      [ids, allianceId],
    );
    await pool.query(`INSERT INTO city_buildings (city_id, kind, level) SELECT id, 'government', 10 FROM cities`);
    await pool.query(`VACUUM ANALYZE`);
  });

  after(async () => {
    setFogEnabledCache(false);
    await pool?.end();
    await tmp?.drop();
  });

  it('边界语义：capitalSwap.underAttack 与 moveCity.in_battle 口径准确', async () => {
    // 无来袭时
    assert.equal((await loadCapitalSwapFlags(pool, whaleId)).underAttack, false);
    assert.equal(await loadIncomingAttack(pool, whaleId), false);
    assert.equal((await loadCapitalSwapFlags(pool, zeroCityId)).underAttack, false);
    assert.equal((await loadCapitalSwapFlags(pool, zeroWildId)).underAttack, false);

    // 己方 plunder/occupy 打自己城/野地：不算 capitalSwap.underAttack
    const ownCity = await pool.query<{ x: number; y: number }>(`SELECT x, y FROM cities WHERE id = $1`, [whaleCityIds[0]]);
    await pool.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, purpose, troops, status, initiator, arrive_at)
       VALUES ($1, $2, $3, $4, 'plunder', '{"infantry":10}'::jsonb, 'marching', 'player', now() + interval '5 min'),
              ($1, $2, $5, $6, 'occupy', '{"infantry":10}'::jsonb, 'marching', 'player', now() + interval '5 min')`,
      [whaleId, whaleCityIds[1], ownCity.rows[0].x, ownCity.rows[0].y, targetWild.x, targetWild.y],
    );
    assert.equal((await loadCapitalSwapFlags(pool, whaleId)).underAttack, false);
    assert.equal(await loadIncomingAttack(pool, whaleId), false);
    await pool.query(`DELETE FROM marches WHERE account_id = $1`, [whaleId]);

    // 他人 scout 打大户野地：不算 capitalSwap.underAttack，但算对应分城的 MOVE_CITY_IN_BATTLE
    const scoutRes = await pool.query<{ id: string }>(
      `INSERT INTO marches (account_id, from_city_id, x, y, purpose, troops, status, initiator, arrive_at)
       VALUES ($1, $2, $3, $4, 'scout', '{"scout":10}'::jsonb, 'marching', 'player', now() + interval '5 min')
       RETURNING id`,
      [enemyId, otherCityIds[0], targetWild.x, targetWild.y],
    );
    assert.equal((await loadCapitalSwapFlags(pool, whaleId)).underAttack, false);
    assert.equal(await loadIncomingAttack(pool, whaleId), false);
    const mcScout = await loadMoveCityView(pool, whaleId, emptyItems());
    assert.equal(mcScout.cities.length, 61);
    const hitCity = mcScout.cities.find((c) => c.cityId === targetWild.ownerCityId)!;
    assert.ok(hitCity.reasons.includes('MOVE_CITY_IN_BATTLE'));
    const untouched = mcScout.cities.find((c) => c.cityId === attackWild.ownerCityId)!;
    assert.ok(!untouched.reasons.includes('MOVE_CITY_IN_BATTLE'));
    await pool.query(`DELETE FROM marches WHERE id = $1`, [scoutRes.rows[0].id]);

    // 他人 plunder 打大户野地：算 capitalSwap.underAttack
    const plunderRes = await pool.query<{ id: string }>(
      `INSERT INTO marches (account_id, from_city_id, x, y, purpose, troops, status, initiator, arrive_at)
       VALUES ($1, $2, $3, $4, 'plunder', '{"infantry":10}'::jsonb, 'marching', 'player', now() + interval '5 min')
       RETURNING id`,
      [enemyId, otherCityIds[0], attackWild.x, attackWild.y],
    );
    assert.equal((await loadCapitalSwapFlags(pool, whaleId)).underAttack, true);
    assert.equal(await loadIncomingAttack(pool, whaleId), true);
    await pool.query(`DELETE FROM marches WHERE id = $1`, [plunderRes.rows[0].id]);

    // 他人 occupy 打大户城池：算 capitalSwap.underAttack
    const occRes = await pool.query<{ id: string }>(
      `INSERT INTO marches (account_id, from_city_id, x, y, purpose, troops, status, initiator, arrive_at)
       VALUES ($1, $2, $3, $4, 'occupy', '{"infantry":10}'::jsonb, 'marching', 'player', now() + interval '5 min')
       RETURNING id`,
      [enemyId, otherCityIds[0], ownCity.rows[0].x, ownCity.rows[0].y],
    );
    assert.equal((await loadCapitalSwapFlags(pool, whaleId)).underAttack, true);
    assert.equal(await loadIncomingAttack(pool, whaleId), true);
    await pool.query(`DELETE FROM marches WHERE id = $1`, [occRes.rows[0].id]);

    // 0 城账号迁城视图为空
    assert.deepEqual((await loadMoveCityView(pool, zeroCityId, emptyItems())).cities, []);
  });

  it('等价性：harvestOrder / ownVisionSources / branchStanding / batchMarchAux / alliance', async () => {
    // harvestOrder 可选野地与 city_name
    const hoExtras = await loadHarvestOrderExtras(pool, whaleId, new Date(), false);
    assert.equal(hoExtras.tiles.length, 440);
    for (const tile of hoExtras.tiles) {
      assert.equal(tile.city_name, whaleCityNames.get(tile.city_id));
    }
    assert.equal((await loadHarvestOrderState(pool, zeroCityId)).targets.tiles.length, 0);
    assert.equal((await loadHarvestOrderState(pool, zeroWildId)).targets.tiles.length, 0);

    // ownVisionSources 含主城/分城半径与望楼野地半径；0 城跳过 world_tiles 查询
    const zeroCap = capturePool(pool);
    assert.deepEqual(await ownVisionSources(zeroCap.proxy, zeroCityId), []);
    assert.equal(zeroCap.queries.length, 1, '0 城账号不应查询 world_tiles');
    const vision = await ownVisionSources(pool, whaleId);
    assert.equal(vision.length, 61 + 440);
    assert.equal(vision[0].radius, FOG_VISION.mainCity);
    assert.equal(vision[1].radius, FOG_VISION.branchCity);
    const wtVision = vision.find((s) => s.x === watchtowerWild.x && s.y === watchtowerWild.y)!;
    assert.equal(wtVision.radius, wildernessVisionRadius(watchtowerWild.level, watchtowerWild.terrain));

    // loadBranchStanding / loadWildernessCount
    const standing = await loadBranchStanding(pool, whaleId);
    assert.equal(standing.branchCount, 60);
    assert.equal(standing.wildernessCount, 440);
    assert.equal(standing.totalHoldingCount, 500);
    assert.equal(await loadWildernessCount(pool, zeroCityId), 0);
    assert.equal(await loadWildernessCount(pool, zeroWildId), 0);

    // batch-march AUX_SQL
    const client = await pool.connect();
    try {
      const aux = await loadBatchMarchAux(client, whaleId, whaleCityIds[0], new Map(), [], new Date(), 0, false);
      assert.equal(aux.totalHoldingCount, standing.totalHoldingCount);
    } finally {
      client.release();
    }

    // alliance-db computeAlliancePowers & loadDetail
    const expectedTerr = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM alliance_members am
       JOIN cities c ON c.account_id = am.account_id
       JOIN world_tiles wt ON wt.owner_city_id = c.id AND wt.kind = 'wilderness'
       WHERE am.alliance_id = $1`,
      [allianceId],
    );
    const onePower = await computeAlliancePowers(pool, [allianceId]);
    assert.equal(onePower.get(allianceId)?.territory, expectedTerr.rows[0].n);
    const allPower = await computeAlliancePowers(pool, null);
    assert.equal(allPower.get(allianceId)?.territory, expectedTerr.rows[0].n);
    const detail = await loadDetail(pool, allianceId, new Set());
    assert.ok(detail);
    assert.equal(detail.members.reduce((sum, m) => sum + m.territoryCount, 0), expectedTerr.rows[0].n);
  });

  it('EXPLAIN 断言：全部目标查询命中精确 owner_city_id = ANY，无全扫 Merge Join', async () => {
    const cap = capturePool(pool);
    await loadCapitalSwapFlags(cap.proxy, whaleId);
    const csQuery = cap.queries.pop()!;
    assertExactOwnerAnyPlan(await explainPlan(pool, csQuery.sql, csQuery.params), 'loadCapitalSwapFlags');

    await loadIncomingAttack(cap.proxy, whaleId);
    const iaQuery = cap.queries.pop()!;
    assertExactOwnerAnyPlan(await explainPlan(pool, iaQuery.sql, iaQuery.params), 'loadIncomingAttack');

    await loadMoveCityView(cap.proxy, whaleId, emptyItems());
    const mcQuery = cap.queries.pop()!;
    assertExactOwnerAnyPlan(await explainPlan(pool, mcQuery.sql, mcQuery.params), 'loadMoveCityView');

    cap.queries.length = 0;
    await loadHarvestOrderExtras(cap.proxy, whaleId, new Date(), false);
    const hoQuery = cap.queries.find((q) => q.sql.includes('world_tiles') && q.sql.includes('my_cities'))!;
    assertExactOwnerAnyPlan(await explainPlan(pool, hoQuery.sql, hoQuery.params), 'loadHarvestOrderExtras.runTiles');

    cap.queries.length = 0;
    await ownVisionSources(cap.proxy, whaleId);
    const fogQuery = cap.queries.find((q) => q.sql.includes('world_tiles'))!;
    assertExactOwnerAnyPlan(await explainPlan(pool, fogQuery.sql, fogQuery.params), 'ownVisionSources');

    cap.queries.length = 0;
    await loadWildernessCount(cap.proxy, whaleId);
    const bcQuery = cap.queries.pop()!;
    assertExactOwnerAnyPlan(await explainPlan(pool, bcQuery.sql, bcQuery.params), 'loadWildernessCount');

    const client = await pool.connect();
    try {
      const cCap = captureClient(client);
      await loadBatchMarchAux(cCap.proxy, whaleId, whaleCityIds[0], new Map(), [], new Date(), 0, false);
      const auxQuery = cCap.queries.find((q) => q.sql.includes('wilderness_count'))!;
      assertExactOwnerAnyPlan(await explainPlan(pool, auxQuery.sql, auxQuery.params), 'batch-march AUX_SQL');
    } finally {
      client.release();
    }

    cap.queries.length = 0;
    await computeAlliancePowers(cap.proxy, [allianceId]);
    const alPowQuery = cap.queries.pop()!;
    assertExactOwnerAnyPlan(await explainPlan(pool, alPowQuery.sql, alPowQuery.params), 'computeAlliancePowers([one])');
  });
});
