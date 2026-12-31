import test from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import {
  DEFAULT_API_POOL_MAX,
  DEFAULT_API_READ_POOL_MAX,
  readApiPoolMax,
  readApiReadPoolMax,
  readPoolOf,
} from '../api/src/pool-config';
import { lockCityForMarch } from '../api/src/march-city-lock';

test('pool-config: readApiReadPoolMax 解析与边界回落', () => {
  assert.equal(readApiPoolMax({}), DEFAULT_API_POOL_MAX);
  assert.equal(readApiReadPoolMax({}), DEFAULT_API_READ_POOL_MAX);
  assert.equal(readApiReadPoolMax({ DB_READ_POOL_MAX: '24' }), 24);
  assert.equal(readApiReadPoolMax({ DB_READ_POOL_MAX: '0' }), DEFAULT_API_READ_POOL_MAX);
  assert.equal(readApiReadPoolMax({ DB_READ_POOL_MAX: '201' }), DEFAULT_API_READ_POOL_MAX);
  assert.equal(readApiReadPoolMax({ DB_READ_POOL_MAX: 'abc' }), DEFAULT_API_READ_POOL_MAX);
});

test('pool-config: readPoolOf 优先返回独立只读池，未配置时回退主池', () => {
  const mainPool = { tag: 'main' } as unknown as pg.Pool;
  const readPool = { tag: 'read' } as unknown as pg.Pool;
  assert.equal(readPoolOf({ pool: mainPool }), mainPool);
  assert.equal(readPoolOf({ pool: mainPool, readPool }), readPool);
});

test('lockCityForMarch: AISLG-391 合并锁城与快照为 2 条命名查询并跳过无关表', async () => {
  const executedSql: string[] = [];
  const executedNames: Array<string | undefined> = [];
  const now = new Date('2026-12-15T02:00:00.000Z');
  const truceUntil = new Date(now.getTime() + 60_000);
  const decreeUntil = new Date(now.getTime() + 3_600_000);
  const ambushUntil = new Date(now.getTime() + 15_000);

  const fakeClient = {
    async query(arg: string | { name?: string; text: string }) {
      const sql = typeof arg === 'string' ? arg : arg.text;
      executedSql.push(sql);
      executedNames.push(typeof arg === 'string' ? undefined : arg.name);
      if (sql.includes('FROM cities c') && sql.includes('FOR UPDATE OF c')) {
        return {
          rowCount: 1,
          rows: [{
            id: 'city-1',
            x: 100,
            y: 200,
            gold: 1000,
            wood: 1000,
            food: 1000,
            stone: 1000,
            iron: 1000,
            settled_at: now,
            gold_rem: 0,
            food_rem: 0,
            wood_rem: 0,
            stone_rem: 0,
            iron_rem: 0,
            population: 5000,
            population_rem: 0,
            famous_name: null,
            fixed_id: 12,
            main_city_id: 'city-main',
            move_lock_until: new Date(now.getTime() + 1200),
            db_now: now,
            item_truce_city_id: 'city-1',
            item_truce_until: truceUntil,
            guard_wit: 80,
            luoyang_holder: true,
            decree_kind: 'march',
            decree_until: decreeUntil,
            ambush_until: ambushUntil,
          }],
        };
      }
      if (sql.includes('json_agg(b)') && sql.includes('AS buildings')) {
        return {
          rowCount: 1,
          rows: [{
            buildings: [{ kind: 'government', level: 10 }, { kind: 'parade_ground', level: 10 }],
            techs: [{ tech: 'marching', level: 5 }],
            territory: [],
            tile_army: [],
            city_army: [{ troop: 'swordsman', count: 500 }],
            marches: [
              { purpose: 'plunder', troops: { swordsman: 10 } },
              { purpose: 'occupy', troops: { swordsman: 10 } },
              { purpose: 'scout', troops: { scout: 5 } },
              { purpose: 'caravan', troops: { swordsman: 1 } },
            ],
            assists: [{ troops: { swordsman: 20 } }],
            rallies: [{ troops: { archer: 5 } }],
            harvest_orders: [],
            fixed_cities: [{ id: 'city-1', tier: 'S' }],
          }],
        };
      }
      return { rowCount: 0, rows: [] };
    },
  } as unknown as pg.PoolClient;

  const snap = await lockCityForMarch(fakeClient, 'acc-1', 'city-1');
  assert.ok(snap);
  assert.equal(snap.cityId, 'city-1');
  assert.equal(snap.x, 100);
  assert.equal(snap.y, 200);
  assert.equal(snap.army.swordsman, 500);
  assert.equal(snap.deployCount, 5); // 3 条非商队行军 + 1 条协防 + 1 条集结（caravan 不计入）
  assert.equal(snap.dbNow.getTime(), now.getTime());
  assert.equal(snap.effectName, '许昌');
  assert.equal(snap.moveLock?.retryAfterSeconds, 2);
  assert.equal(snap.itemTruceUntil?.getTime(), truceUntil.getTime());
  assert.deepEqual(snap.activeDecree, { kind: 'march', until: decreeUntil });
  assert.equal(snap.ambushLeftSeconds, 15);
  assert.equal(snap.techs.marching, 5);

  // 仅 3 条 SQL：1 锁城联表 + 1 合并快照 + 1 结算 UPDATE cities
  assert.equal(executedSql.length, 3, `应仅执行 3 条 SQL，实际 ${executedSql.length}`);
  assert.equal(executedNames[0], 'slg_march_lock_v1');
  assert.equal(executedNames[1], 'slg_march_snapshot_v1');
  assert.ok(executedSql[0].includes('FOR UPDATE OF c'), '应仅锁定 cities 行，不锁联表副表');
  assert.ok(executedSql[2].startsWith('UPDATE cities'), 'settlement 应透传全部字段，仅执行 UPDATE cities');

  const joined = executedSql.join('\n');
  for (const forbidden of [
    'FROM builds',
    'FROM recruits',
    'city_defenses',
    'defense_crafts',
    'city_troop_pools',
    'wilderness_facilities',
    'npc_attacks',
    'SELECT h.* FROM cities',
  ]) {
    assert.equal(joined.includes(forbidden), false, `lockCityForMarch 不应查询 ${forbidden}`);
  }
});
