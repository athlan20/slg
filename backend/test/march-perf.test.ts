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

test('lockCityForMarch: 仅查询出征必需表，跳过 builds / recruits / city_troop_pools 等无关表', async () => {
  const executedSql: string[] = [];
  const now = new Date('2026-12-15T02:00:00.000Z');
  const fakeClient = {
    async query(sql: string) {
      executedSql.push(sql);
      if (sql.includes('FROM cities WHERE account_id')) {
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
            move_lock_until: new Date(now.getTime() + 1200),
            db_now: now,
          }],
        };
      }
      if (sql.includes('FROM city_buildings')) {
        return { rowCount: 2, rows: [{ kind: 'government', level: 10 }, { kind: 'parade_ground', level: 10 }] };
      }
      if (sql.includes('FROM account_techs')) {
        return { rowCount: 1, rows: [{ tech: 'marching', level: 5 }] };
      }
      if (sql.includes('FROM world_tiles')) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('FROM city_army')) {
        return { rowCount: 1, rows: [{ troop: 'swordsman', count: 500 }] };
      }
      if (sql.includes('FROM marches')) {
        return {
          rowCount: 4,
          rows: [
            { purpose: 'plunder', troops: { swordsman: 10 } },
            { purpose: 'occupy', troops: { swordsman: 10 } },
            { purpose: 'scout', troops: { scout: 5 } },
            { purpose: 'caravan', troops: { swordsman: 1 } },
          ],
        };
      }
      if (sql.includes('FROM city_assist')) {
        return { rowCount: 1, rows: [{ troops: { swordsman: 20 } }] };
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
  assert.equal(snap.deployCount, 4); // 3 条非商队行军 + 1 条协防（caravan 不计入）
  assert.equal(snap.dbNow, now);
  assert.equal(snap.effectName, '许昌');
  assert.equal(snap.moveLock?.retryAfterSeconds, 2);
  assert.ok(executedSql[0].includes('move_lock_until') && executedSql[0].includes('FROM fixed_cities'));
  assert.ok(!executedSql.slice(1).some(sql => sql.includes('SELECT f.id, f.name, f.tier')));

  const countSql = (needle: string): number => executedSql.filter((sql) => sql.includes(needle)).length;
  assert.equal(countSql('account_techs'), 1, 'account_techs 应仅查询 1 次并透传复用');
  assert.equal(countSql('FROM city_army'), 1, 'city_army 应仅查询 1 次并复用');
  assert.equal(countSql('FROM marches'), 1, 'marches 应仅查询 1 次并复用');
  assert.equal(countSql('FROM city_assist'), 1, 'city_assist 应仅查询 1 次并复用');
  assert.equal(countSql('FROM tile_army'), 1, '无占领野地时应跳过耗粮侧的 tile_army 查询（仅 loadTerritory 一次）');

  const joined = executedSql.join('\n');
  for (const forbidden of [
    'FROM builds',
    'FROM recruits',
    'city_defenses',
    'defense_crafts',
    'city_troop_pools',
    'city_stratagem_effects',
    'wilderness_facilities',
    'npc_attacks',
  ]) {
    assert.equal(joined.includes(forbidden), false, `lockCityForMarch 不应查询 ${forbidden}`);
  }
});
