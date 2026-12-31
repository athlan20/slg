// AISLG-381：loadTerritory / TILE_SELECT / fetchRawCitiesData 驻军统计语义与索引回归测试。
// 需 TEST_DATABASE_URL（一次性临时库）。验证：
// - 无野地、有野地无驻军（返回 0）、多兵种驻军求和、排除城池格与他人野地、按 (y, x) 排序；
// - 普通城、存量旧名城、固定城（编号优先覆盖旧 famous_name）加成名映射；
// - TILE_SELECT 与 fetchRawCitiesData 的 garrison 与 loadTerritory 口径完全一致；
// - 8,100+ 行 tile_army 场景下 loadTerritory 不再对 tile_army 做 Seq Scan。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { loadTerritory } from '../common/src/world-db';
import { fixedCitySpecialtyName } from '../common/src/fixed-cities';
import { TILE_SELECT } from '../api/src/tile-select';
import { fetchRawCitiesData } from '../api/src/cities-state-data';
import { createTempDatabase, type TempDatabase } from './season-test-db';

describe('loadTerritory 与驻军统计索引（数据库，AISLG-381）', { skip: !process.env.TEST_DATABASE_URL }, () => {
  let tmp: TempDatabase;
  let pool: pg.Pool;
  let accountId: string;
  let emptyCityId: string;
  let normalCityId: string;
  let legacyFamousCityId: string;
  let fixedCityId: string;

  before(async () => {
    tmp = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'aislg381');
    pool = new pg.Pool({ connectionString: tmp.url });
    await ensureSchema(pool);

    accountId = (
      await pool.query(
        `INSERT INTO accounts (username, password_hash) VALUES ('aislg381_u', 'hash') RETURNING id`,
      )
    ).rows[0].id as string;

    const mkCity = async (name: string, x: number, y: number, famousName: string | null = null): Promise<string> => {
      const id = (
        await pool.query(
          `INSERT INTO cities (account_id, name, x, y, gold, wood, food, stone, iron, famous_name)
           VALUES ($1, $2, $3, $4, 1000, 1000, 1000, 1000, 1000, $5) RETURNING id`,
          [accountId, name, x, y, famousName],
        )
      ).rows[0].id as string;
      return id;
    };

    emptyCityId = await mkCity('empty', 10, 10);
    normalCityId = await mkCity('normal', 20, 20);
    legacyFamousCityId = await mkCity('legacy_famous', 30, 30, '洛阳');
    // 固定城编号 12（许昌），同时写入旧 famous_name 验证固定城编号优先映射
    fixedCityId = await mkCity('fixed_xuchang', 40, 40, '洛阳');
    await pool.query(
      `INSERT INTO fixed_cities (id, name, tier, x, y) VALUES (12, '许昌', 'S', 40, 40)`,
    );

    // 城池格 + 归属野地
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES
         (10, 10, 'plain', 'city', 0, $1),
         (20, 20, 'plain', 'city', 0, $2),
         (22, 21, 'grass', 'wilderness', 3, $2),
         (20, 21, 'forest', 'wilderness', 2, $2),
         (21, 20, 'hill', 'wilderness', 4, $2),
         (30, 30, 'plain', 'city', 0, $3),
         (30, 31, 'plain', 'wilderness', 5, $3),
         (40, 40, 'plain', 'city', 0, $4),
         (40, 41, 'mountain', 'wilderness', 6, $4)`,
      [emptyCityId, normalCityId, legacyFamousCityId, fixedCityId],
    );

    // 仅给 (22, 21) 与 (30, 31) 写入多兵种驻军；(20, 21)、(21, 20)、(40, 41) 无驻军；
    // (20, 20) 为城池格，即使存在 tile_army 行也不应出现在 loadTerritory 结果中。
    await pool.query(
      `INSERT INTO tile_army (x, y, troop, count) VALUES
         (22, 21, 'militia', 15),
         (22, 21, 'pikeman', 25),
         (22, 21, 'archer', 60),
         (30, 31, 'swordsman', 42),
         (30, 31, 'cavalry', 8),
         (20, 20, 'militia', 99)`,
    );
  });

  after(async () => {
    await pool?.end();
    await tmp?.drop();
  });

  test('无野地城池返回空数组', async () => {
    assert.deepEqual(await loadTerritory(pool, emptyCityId), []);
  });

  test('有野地无驻军返回 0、多兵种驻军正确求和、排除城池格并按 (y, x) 排序', async () => {
    const rows = await loadTerritory(pool, normalCityId);
    assert.equal(rows.length, 3);
    assert.deepEqual(
      rows.map((r) => ({ x: r.x, y: r.y, garrison: r.garrison, famous_name: r.famous_name })),
      [
        { x: 21, y: 20, garrison: 0, famous_name: null },
        { x: 20, y: 21, garrison: 0, famous_name: null },
        { x: 22, y: 21, garrison: 100, famous_name: null },
      ],
    );
  });

  test('旧名城与固定城特色加成名映射正确（固定城编号优先）', async () => {
    const legacyRows = await loadTerritory(pool, legacyFamousCityId);
    assert.equal(legacyRows.length, 1);
    assert.equal(legacyRows[0].garrison, 50);
    assert.equal(legacyRows[0].famous_name, '洛阳');

    const fixedRows = await loadTerritory(pool, fixedCityId);
    assert.equal(fixedRows.length, 1);
    assert.equal(fixedRows[0].garrison, 0);
    assert.equal(fixedRows[0].famous_name, fixedCitySpecialtyName(12));
    assert.equal(fixedRows[0].famous_name, '许昌');
  });

  test('TILE_SELECT 与 fetchRawCitiesData 驻军统计口径一致', async () => {
    const tileRes = await pool.query<{ x: number; y: number; garrison: number }>(
      `${TILE_SELECT} WHERE wt.x IN (20, 21, 22, 30, 40) AND wt.y IN (20, 21, 31, 41) ORDER BY wt.y, wt.x`,
      [accountId],
    );
    const byKey = new Map(tileRes.rows.map((r) => [`${r.x},${r.y}`, r.garrison]));
    assert.equal(byKey.get('21,20'), 0);
    assert.equal(byKey.get('20,21'), 0);
    assert.equal(byKey.get('22,21'), 100);
    assert.equal(byKey.get('30,31'), 50);
    assert.equal(byKey.get('40,41'), 0);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const raw = await fetchRawCitiesData(client, accountId, {
        kind: 'ids',
        ids: [emptyCityId, normalCityId, legacyFamousCityId, fixedCityId],
      });
      await client.query('COMMIT');
      assert.equal(raw.kind, 'ok');
      assert.equal((raw.data.territoryByCity.get(emptyCityId) ?? []).length, 0);
      assert.deepEqual(
        (raw.data.territoryByCity.get(normalCityId) ?? []).map((r) => [r.x, r.y, r.garrison]),
        [[21, 20, 0], [20, 21, 0], [22, 21, 100]],
      );
      assert.deepEqual(
        (raw.data.territoryByCity.get(legacyFamousCityId) ?? []).map((r) => [r.x, r.y, r.garrison, r.famous_name]),
        [[30, 31, 50, '洛阳']],
      );
      assert.deepEqual(
        (raw.data.territoryByCity.get(fixedCityId) ?? []).map((r) => [r.x, r.y, r.garrison, r.famous_name]),
        [[40, 41, 0, '许昌']],
      );
    } finally {
      client.release();
    }
  });

  test('8,100+ 行 tile_army 下 loadTerritory 走 tile_army_pkey 且不出现 Seq Scan on tile_army', async () => {
    await pool.query(
      `INSERT INTO tile_army (x, y, troop, count)
       SELECT 500 + (g / 3), 500 + (g % 300),
              CASE g % 3 WHEN 0 THEN 'militia' WHEN 1 THEN 'pikeman' ELSE 'archer' END,
              1 + (g % 50)
       FROM generate_series(0, 8199) g
       ON CONFLICT DO NOTHING`,
    );
    await pool.query(`ANALYZE tile_army; ANALYZE world_tiles;`);

    let capturedSql = '';
    let capturedParams: unknown[] = [];
    const spyClient = {
      query(sql: string, params?: unknown[]) {
        capturedSql = sql;
        capturedParams = params ?? [];
        return pool.query(sql, params);
      },
    } as unknown as pg.PoolClient;
    await loadTerritory(spyClient, normalCityId);
    assert.ok(capturedSql.includes('tile_army'), `loadTerritory SQL unexpected: ${capturedSql}`);

    const planRes = await pool.query(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${capturedSql}`,
      capturedParams,
    );
    const planText = planRes.rows.map((r) => String((r as Record<string, unknown>)['QUERY PLAN'])).join('\n');
    assert.equal(planText.includes('Seq Scan on tile_army'), false, planText);
    assert.equal(planText.includes('tile_army_pkey'), true, planText);
  });
});
