// AISLG-386：伤兵 / 俘虏 / 逃兵池历史碎片分批合桶脚本单元测试与隔离 PG 实测。
// 纯参数解析测试无需数据库；集成测试需 TEST_DATABASE_URL 指向临时 PostgreSQL（切勿指向开发/生产库）。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { setTimeScaleCache } from '../common/src/time-scale';
import {
  consumePoolTroops,
  loadAccountTroopPools,
  loadCityTroopPools,
  recordPoolTroops,
} from '../common/src/troop-pools-db';
import { TROOP_KINDS, type TroopPoolKind, type TroopPoolView } from '../common/src/protocol';
import {
  compactCityTroopPools,
  compactTroopPools,
  parseArgs,
} from '../scripts/compact-troop-pools';
import { createTempDatabase, type TempDatabase } from './season-test-db';

describe('compact-troop-pools parseArgs', () => {
  test('默认 dry-run 与缺省参数', () => {
    assert.deepEqual(parseArgs([]), {
      apply: false,
      pauseMs: 20,
      batchCities: null,
      cityId: null,
    });
    assert.equal(parseArgs(['--dry-run']).apply, false);
  });

  test('解析 --apply / --pause-ms / --batch-cities / --city-id（含 = 写法）', () => {
    const id = '123e4567-e89b-12d3-a456-426614174000';
    assert.deepEqual(
      parseArgs(['--apply', '--pause-ms', '0', '--batch-cities=15', `--city-id=${id}`]),
      {
        apply: true,
        pauseMs: 0,
        batchCities: 15,
        cityId: id,
      },
    );
    assert.equal(parseArgs(['--pause-ms=75', '--batch-cities', '3']).pauseMs, 75);
  });

  test('拒绝冲突、未知或非法参数', () => {
    assert.throws(() => parseArgs(['--dry-run', '--apply']), /不能同时指定/);
    assert.throws(() => parseArgs(['--unknown']), /未知参数/);
    assert.throws(() => parseArgs(['--pause-ms', '-1']), /整数/);
    assert.throws(() => parseArgs(['--batch-cities', '0']), />= 1/);
    assert.throws(() => parseArgs(['--city-id', 'not-a-uuid']), /UUID/);
    assert.throws(() => parseArgs(['--pause-ms']), /缺少取值/);
  });
});

const dbUrl = process.env.TEST_DATABASE_URL;

interface PoolRowSnap {
  id: string;
  city_id: string;
  pool: string;
  troops: Record<string, number>;
  expires_at_ms: number;
}

describe(
  'compact-troop-pools 数据库集成与 10,000 行压测（需 TEST_DATABASE_URL）',
  { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' },
  () => {
    let tmp: TempDatabase | undefined;
    let pool: pg.Pool;
    let accountId: string;
    let cityMainId: string;
    let citySmallId: string;
    let citySingleOnlyId: string;
    let cityExpiredOnlyId: string;
    let cityDirtyId: string;
    let cityBenchId: string;
    let baseHourMs: number;

    const noopLog = () => {};

    async function snapshotCityRows(cityId: string): Promise<PoolRowSnap[]> {
      const res = await pool.query(
        `SELECT id, city_id, pool, troops, (extract(epoch FROM expires_at) * 1000)::double precision AS expires_at_ms
         FROM city_troop_pools
         WHERE city_id = $1
         ORDER BY id`,
        [cityId],
      );
      return (res.rows as Array<{ id: string; city_id: string; pool: string; troops: Record<string, number>; expires_at_ms: number }>).map(
        (r) => ({ ...r, expires_at_ms: Math.round(Number(r.expires_at_ms)) }),
      );
    }

    async function insertRow(
      cityId: string,
      poolKind: TroopPoolKind,
      troops: Record<string, number>,
      expiresAtMs: number,
      createdAtMs?: number,
    ): Promise<string> {
      const res = await pool.query(
        `INSERT INTO city_troop_pools (city_id, pool, troops, expires_at, created_at)
         VALUES ($1, $2, $3::jsonb, to_timestamp($4::double precision / 1000),
                 COALESCE(to_timestamp($5::double precision / 1000), now()))
         RETURNING id`,
        [cityId, poolKind, JSON.stringify(troops), expiresAtMs, createdAtMs ?? null],
      );
      return res.rows[0].id as string;
    }

    function assertPoolRecordsEqual(
      before: Record<TroopPoolKind, TroopPoolView>,
      after: Record<TroopPoolKind, TroopPoolView>,
      label: string,
    ): void {
      for (const pk of ['wounded', 'captive', 'deserter'] as TroopPoolKind[]) {
        for (const kind of TROOP_KINDS) {
          assert.equal(after[pk].troops[kind], before[pk].troops[kind], `${label} ${pk}.${kind} 数量不一致`);
        }
        if (before[pk].earliestExpireAt === null) {
          assert.equal(after[pk].earliestExpireAt, null, `${label} ${pk}.earliestExpireAt 应为 null`);
        } else {
          assert.ok(after[pk].earliestExpireAt !== null, `${label} ${pk}.earliestExpireAt 不应为 null`);
          const bMs = Date.parse(before[pk].earliestExpireAt as string);
          const aMs = Date.parse(after[pk].earliestExpireAt as string);
          assert.ok(aMs >= bMs, `${label} ${pk}.earliestExpireAt 提前过期（before=${bMs} after=${aMs}）`);
          assert.ok(aMs - bMs < 3_600_000, `${label} ${pk}.earliestExpireAt 偏移超出 1 小时（diff=${aMs - bMs}ms）`);
        }
      }
    }

    async function mkCity(name: string, x: number, y: number): Promise<string> {
      const id = (
        await pool.query(
          `INSERT INTO cities (account_id, name, gold, wood, food, x, y)
           VALUES ($1, $2, 10000, 10000, 10000, $3, $4) RETURNING id`,
          [accountId, name, x, y],
        )
      ).rows[0].id as string;
      await pool.query(
        `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, npc)
         VALUES ($1, $2, 'plain', 'city', 0, $3, NULL)
         ON CONFLICT (x, y) DO UPDATE SET kind = EXCLUDED.kind, owner_city_id = EXCLUDED.owner_city_id`,
        [x, y, id],
      );
      return id;
    }

    before(async () => {
      setTimeScaleCache(1);
      tmp = await createTempDatabase(dbUrl as string, 'compactpools');
      pool = new pg.Pool({ connectionString: tmp.url, max: 4 });
      await ensureSchema(pool);
      const dbNow = (
        await pool.query(`SELECT (extract(epoch FROM date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') * 1000)::double precision AS h`)
      ).rows[0].h as number;
      // 基于未来第 5 个整点 UTC 构造测试桶，彻底避免运行期间跨整点
      baseHourMs = Math.round(Number(dbNow)) + 5 * 3_600_000;

      accountId = (
        await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [
          `compact-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
        ])
      ).rows[0].id as string;
      cityMainId = await mkCity('合桶主城', 701, 701);
      citySmallId = await mkCity('合桶小城', 702, 702);
      citySingleOnlyId = await mkCity('单行桶城', 703, 703);
      cityExpiredOnlyId = await mkCity('过期桶城', 704, 704);
      cityDirtyId = await mkCity('脏数据城', 705, 705);
      cityBenchId = await mkCity('万行压测城', 706, 706);
    });

    after(async () => {
      await pool?.end();
      await tmp?.drop();
    });

    test('dry-run 零写入 + 预测精准 + apply 合桶/幂等/单行与过期行不动/FIFO 正常', async () => {
      await pool.query(`DELETE FROM city_troop_pools`);
      const h = baseHourMs;
      const MIN = 60_000;
      const HR = 3_600_000;

      // cityMainId: 活跃 9 行（含 3 池、UTC 整点边界、单行桶、全 0 碎片桶）+ 2 行已过期
      // 桶 A (wounded, ceil=h+1h): 3 行 -> 1 行
      await insertRow(cityMainId, 'wounded', { pikeman: 10, militia: 3 }, h + 5 * MIN, h - 10 * MIN);
      await insertRow(cityMainId, 'wounded', { pikeman: 25, archer: 7 }, h + 30 * MIN, h - 5 * MIN);
      await insertRow(cityMainId, 'wounded', { militia: 4 }, h + HR, h - 2 * MIN); // 正好整点 h+1h，同桶！
      // 整点边界测试：h+1h+1ms 向上取整到 h+2h，与上面的 h+1h 绝对不在同桶（单行桶，应不动）
      const boundarySingleId = await insertRow(cityMainId, 'wounded', { cavalry: 8 }, h + HR + 1);
      // 桶 B (captive, ceil=h+3h): 2 行 -> 1 行
      await insertRow(cityMainId, 'captive', { swordsman: 12 }, h + 2 * HR + 10 * MIN);
      await insertRow(cityMainId, 'captive', { swordsman: 5, archer: 2 }, h + 2 * HR + 55 * MIN);
      // 桶 C (deserter, ceil=h+4h): 2 行 -> 1 行
      await insertRow(cityMainId, 'deserter', { militia: 6 }, h + 3 * HR + 1 * MIN);
      await insertRow(cityMainId, 'deserter', { militia: 9, pikeman: 1 }, h + 3 * HR + 59 * MIN);
      // 全 0 碎片桶 (wounded, ceil=h+6h): 2 行 -> 0 行
      await insertRow(cityMainId, 'wounded', {}, h + 5 * HR + 10 * MIN);
      await insertRow(cityMainId, 'wounded', { pikeman: 0 }, h + 5 * HR + 20 * MIN);
      // 已过期 2 行（同桶，但 expires_at <= now()，绝不应被改动或删除）
      const expired1 = await insertRow(cityMainId, 'wounded', { pikeman: 99 }, h - 8 * HR + 10 * MIN);
      const expired2 = await insertRow(cityMainId, 'wounded', { pikeman: 88 }, h - 8 * HR + 20 * MIN);

      // citySmallId: 2 行碎片（wounded） -> 1 行
      await insertRow(citySmallId, 'wounded', { archer: 4 }, h + 2 * HR + 5 * MIN);
      await insertRow(citySmallId, 'wounded', { archer: 6 }, h + 2 * HR + 40 * MIN);

      // citySingleOnlyId: 每个桶仅 1 行，不应被列入待处理，也不应被修改
      const singleOnlyId = await insertRow(citySingleOnlyId, 'wounded', { pikeman: 11 }, h + HR + 17 * MIN);

      // cityExpiredOnlyId: 仅过期行，不应被列入待处理
      const expiredOnly1 = await insertRow(cityExpiredOnlyId, 'captive', { pikeman: 3 }, h - 7 * HR + 10 * MIN);
      const expiredOnly2 = await insertRow(cityExpiredOnlyId, 'captive', { pikeman: 4 }, h - 7 * HR + 20 * MIN);

      const allBefore = {
        main: await snapshotCityRows(cityMainId),
        small: await snapshotCityRows(citySmallId),
        single: await snapshotCityRows(citySingleOnlyId),
        expired: await snapshotCityRows(cityExpiredOnlyId),
      };
      const poolsBefore = {
        main: await loadCityTroopPools(pool, cityMainId),
        small: await loadCityTroopPools(pool, citySmallId),
        account: await loadAccountTroopPools(pool, accountId),
      };

      // 1) --dry-run 严格零写入
      const drySummary = await compactTroopPools(pool, { apply: false, pauseMs: 0, batchCities: null, cityId: null }, noopLog);
      assert.equal(drySummary.mode, 'dry-run');
      assert.equal(drySummary.targetCities, 2, '只应命中 cityMainId 和 citySmallId');
      assert.equal(drySummary.plans[0].cityId, cityMainId, '应按活跃行数降序先处理大户城');
      assert.equal(drySummary.compactedBuckets, 5); // main 4 桶（含 1 个全 0 桶）+ small 1 桶
      assert.equal(drySummary.beforeRows, 12); // main 10 活跃行 + small 2 活跃行
      assert.equal(drySummary.afterRows, 5); // main 3 合并桶 + 1 边界单行桶 + small 1 合并桶
      assert.equal(drySummary.deletedRows, 7);

      assert.deepEqual(await snapshotCityRows(cityMainId), allBefore.main, 'dry-run 不得改动 main');
      assert.deepEqual(await snapshotCityRows(citySmallId), allBefore.small, 'dry-run 不得改动 small');
      assert.deepEqual(await snapshotCityRows(citySingleOnlyId), allBefore.single, 'dry-run 不得改动 single');
      assert.deepEqual(await snapshotCityRows(cityExpiredOnlyId), allBefore.expired, 'dry-run 不得改动 expired');

      // 2) --batch-cities 1 灰度只处理行数最多的 cityMainId
      const batchSummary = await compactTroopPools(pool, { apply: true, pauseMs: 0, batchCities: 1, cityId: null }, noopLog);
      assert.equal(batchSummary.processedCities, 1);
      assert.equal(batchSummary.results[0].cityId, cityMainId);
      assert.equal(batchSummary.beforeRows, 10);
      assert.equal(batchSummary.afterRows, 4);
      assert.equal(batchSummary.deletedRows, 6);
      assert.equal((await snapshotCityRows(citySmallId)).length, 2, 'batch-cities=1 不得提前动 small');

      // 3) 再跑全量 --apply（剩余 citySmallId）
      const applySummary = await compactTroopPools(pool, { apply: true, pauseMs: 0, batchCities: null, cityId: null }, noopLog);
      assert.equal(applySummary.processedCities, 1);
      assert.equal(applySummary.results[0].cityId, citySmallId);
      assert.equal(applySummary.beforeRows, 2);
      assert.equal(applySummary.afterRows, 1);
      assert.equal(applySummary.deletedRows, 1);

      // 校验汇总与 dry-run 预测完全一致
      assert.equal(batchSummary.beforeRows + applySummary.beforeRows, drySummary.beforeRows);
      assert.equal(batchSummary.afterRows + applySummary.afterRows, drySummary.afterRows);
      assert.equal(batchSummary.deletedRows + applySummary.deletedRows, drySummary.deletedRows);

      // 4) loadCityTroopPools & loadAccountTroopPools 100% 一致，earliestExpireAt 不提前过期
      const mainAfterPools = await loadCityTroopPools(pool, cityMainId);
      const smallAfterPools = await loadCityTroopPools(pool, citySmallId);
      const accountAfterPools = await loadAccountTroopPools(pool, accountId);
      assertPoolRecordsEqual(poolsBefore.main, mainAfterPools, 'main');
      assertPoolRecordsEqual(poolsBefore.small, smallAfterPools, 'small');
      assertPoolRecordsEqual(poolsBefore.account.get(cityMainId)!, accountAfterPools.get(cityMainId)!, 'account.main');
      assertPoolRecordsEqual(poolsBefore.account.get(citySmallId)!, accountAfterPools.get(citySmallId)!, 'account.small');

      // 5) 单行桶与过期行严格 untouched
      const mainSnapAfter = await snapshotCityRows(cityMainId);
      assert.deepEqual(
        mainSnapAfter.find((r) => r.id === boundarySingleId),
        allBefore.main.find((r) => r.id === boundarySingleId),
        '整点边界单行桶不得改动',
      );
      assert.deepEqual(
        mainSnapAfter.filter((r) => r.id === expired1 || r.id === expired2),
        allBefore.main.filter((r) => r.id === expired1 || r.id === expired2),
        '过期行不得改动或删除',
      );
      assert.deepEqual(await snapshotCityRows(citySingleOnlyId), allBefore.single, '单行桶城不得改动');
      assert.equal(allBefore.single[0].id, singleOnlyId);
      assert.deepEqual(
        (await snapshotCityRows(cityExpiredOnlyId)).map((r) => r.id).sort(),
        [expiredOnly1, expiredOnly2].sort(),
        '仅过期城不得改动',
      );

      // 6) 再次 --apply 完全幂等
      const rerun = await compactTroopPools(pool, { apply: true, pauseMs: 0, batchCities: null, cityId: null }, noopLog);
      assert.equal(rerun.targetCities, 0);
      assert.equal(rerun.processedCities, 0);
      assert.equal(rerun.deletedRows, 0);

      // 7) 城池不存在时安全跳过
      const missing = await compactCityTroopPools(pool, '00000000-0000-4000-8000-000000000000');
      assert.equal(missing.skipped, true);

      // 8) 合桶后 FIFO 扣减正常（先扣桶 A 的 h+1h，再扣边界桶 h+2h）
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await consumePoolTroops(client, cityMainId, 'wounded', { pikeman: 35, cavalry: 3 });
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      const afterConsume = await loadCityTroopPools(pool, cityMainId);
      assert.equal(afterConsume.wounded.troops.pikeman, 0);
      assert.equal(afterConsume.wounded.troops.militia, 7);
      assert.equal(afterConsume.wounded.troops.archer, 7);
      assert.equal(afterConsume.wounded.troops.cavalry, 5);
    });

    test('合桶后与 AISLG-379 recordPoolTroops 写入对齐同一整点桶（不再产生重复行）', async () => {
      await pool.query(`DELETE FROM city_troop_pools WHERE city_id = $1`, [citySmallId]);
      // 先用 recordPoolTroops 计算当前时间写入应落的桶过期时间
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT id FROM cities WHERE id = $1 FOR UPDATE`, [citySmallId]);
        await recordPoolTroops(client, citySmallId, 'wounded', { pikeman: 10 });
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      const [existing] = await snapshotCityRows(citySmallId);
      // 在同一个整点桶内人为塞入 2 条未对齐碎片行
      await insertRow(citySmallId, 'wounded', { pikeman: 3 }, existing.expires_at_ms - 15 * 60_000);
      await insertRow(citySmallId, 'wounded', { archer: 2 }, existing.expires_at_ms - 5 * 60_000);
      assert.equal((await snapshotCityRows(citySmallId)).length, 3);

      const res = await compactCityTroopPools(pool, citySmallId);
      assert.equal(res.beforeRows, 3);
      assert.equal(res.afterRows, 1);
      assert.equal(res.deletedRows, 2);

      // 再次通过 recordPoolTroops 入账，应直接命中合并后的唯一桶并 UPDATE
      const client2 = await pool.connect();
      try {
        await client2.query('BEGIN');
        await client2.query(`SELECT id FROM cities WHERE id = $1 FOR UPDATE`, [citySmallId]);
        await recordPoolTroops(client2, citySmallId, 'wounded', { pikeman: 7 });
        await client2.query('COMMIT');
      } finally {
        client2.release();
      }
      const afterInsert = await snapshotCityRows(citySmallId);
      assert.equal(afterInsert.length, 1, '新入账必须直接命中合并后的桶行');
      assert.equal(afterInsert[0].troops.pikeman, 20);
      assert.equal(afterInsert[0].troops.archer, 2);
    });

    test('零误差硬断言触发 ROLLBACK（脏负值导致净总量变化时绝不提交）', async () => {
      await pool.query(`DELETE FROM city_troop_pools WHERE city_id = $1`, [cityDirtyId]);
      await insertRow(cityDirtyId, 'wounded', { pikeman: 5 }, baseHourMs + 10 * 60_000);
      await insertRow(cityDirtyId, 'wounded', { pikeman: -10 }, baseHourMs + 20 * 60_000);
      const before = await snapshotCityRows(cityDirtyId);

      await assert.rejects(
        () => compactCityTroopPools(pool, cityDirtyId),
        /零误差断言失败/,
      );
      const after = await snapshotCityRows(cityDirtyId);
      assert.deepEqual(after, before, '断言失败后事务必须完整回滚');
    });

    test('10,000 行碎片单城合桶压测（记录耗时、压缩比与零误差校验）', async () => {
      await pool.query(`DELETE FROM city_troop_pools WHERE city_id = $1`, [cityBenchId]);
      const TOTAL_ROWS = 10_000;
      await pool.query(
        `INSERT INTO city_troop_pools (city_id, pool, troops, expires_at)
         SELECT
           $1::uuid,
           (ARRAY['wounded', 'captive', 'deserter'])[1 + (g % 3)],
           jsonb_build_object(
             'pikeman', 1 + (g % 7),
             'archer', g % 5,
             'militia', 1 + (g % 3)
           ),
           to_timestamp($2::double precision / 1000)
             + make_interval(hours => (((g - 1) / 3) % 24), mins => 1 + (g % 58))
         FROM generate_series(1, $3) g`,
        [cityBenchId, baseHourMs, TOTAL_ROWS],
      );

      const poolsBefore = await loadCityTroopPools(pool, cityBenchId);
      const dry = await compactTroopPools(pool, { apply: false, pauseMs: 0, batchCities: null, cityId: cityBenchId }, noopLog);
      assert.equal(dry.beforeRows, TOTAL_ROWS);
      assert.equal(dry.afterRows, 72, '24 小时 × 3 池 = 72 桶');

      const result = await compactCityTroopPools(pool, cityBenchId);
      const poolsAfter = await loadCityTroopPools(pool, cityBenchId);
      assertPoolRecordsEqual(poolsBefore, poolsAfter, 'bench-10k');
      assert.equal(result.beforeRows, TOTAL_ROWS);
      assert.equal(result.afterRows, 72);
      assert.equal(result.deletedRows, TOTAL_ROWS - 72);

      const ratio = result.beforeRows / result.afterRows;
      console.log(
        `[bench] 10,000 行碎片单城合桶：${result.beforeRows} -> ${result.afterRows} 行（净减 ${result.deletedRows} 行，压缩比 ${ratio.toFixed(2)}x，耗时 ${result.elapsedMs}ms）`,
      );
      const second = await compactTroopPools(pool, { apply: true, pauseMs: 0, batchCities: null, cityId: cityBenchId }, noopLog);
      assert.equal(second.targetCities, 0);
    });
  },
);
