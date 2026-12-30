// AISLG-387：迷雾读路径缓存（famous_cities / ownVisionSources）、withFogRequest 稳定态少事务、
// 以及 TILE_SELECT / DETAIL_SELECT 去全表 GROUP BY 扫描的语义与执行计划回归测试。
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { setFogEnabledCache } from '../common/src/fog-config';
import { isCellExplored } from '../common/src/fog';
import { readFogBits } from '../common/src/fog-db';
import { ConnectionRegistry } from '../api/src/connections';
import { handleSeasonNotice } from '../api/src/notify-season';
import { DETAIL_SELECT, TILE_SELECT } from '../api/src/tile-select';
import { loadFogWindow, withFogRequest } from '../api/src/fog-view';
import {
  FAMOUS_CITIES_CACHE_TTL_MS,
  loadOwnVisionSourcesCached,
  loadRegisteredFamous,
  OWN_VISION_CACHE_MAX_ENTRIES,
  OWN_VISION_CACHE_TTL_MS,
  resetFamousCitiesCache,
  resetFogVisionCache,
  resetOwnVisionCache,
} from '../api/src/fog-vision-cache';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;

describe('famous_cities 与 ownVisionSources 进程内短缓存', () => {
  beforeEach(() => {
    resetFogVisionCache();
  });

  afterEach(() => {
    resetFogVisionCache();
  });

  test('famous_cities：60s TTL 内命中、过期回源、singleflight 合并、失败不污染缓存', async () => {
    let queries = 0;
    let failOnce = false;
    let delayMs = 0;
    const rows = [{ name: '洛阳', x: 500, y: 500 }];
    const pool = {
      async query(sql: string) {
        assert.match(sql, /FROM famous_cities/i);
        queries += 1;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        if (failOnce) {
          failOnce = false;
          throw new Error('famous read failed');
        }
        return { rows };
      },
    } as unknown as pg.Pool;

    const t0 = 1_000_000;
    const first = await loadRegisteredFamous(pool, t0);
    const second = await loadRegisteredFamous(pool, t0 + FAMOUS_CITIES_CACHE_TTL_MS - 1);
    assert.equal(queries, 1);
    assert.equal(first.get('500,500'), '洛阳');
    assert.equal(first, second);

    // 过期 + singleflight
    delayMs = 20;
    const concurrent = await Promise.all(
      Array.from({ length: 10 }, () => loadRegisteredFamous(pool, t0 + FAMOUS_CITIES_CACHE_TTL_MS)),
    );
    assert.equal(queries, 2);
    for (const m of concurrent) assert.equal(m.get('500,500'), '洛阳');

    // 失败不污染缓存
    delayMs = 0;
    failOnce = true;
    await assert.rejects(() => loadRegisteredFamous(pool, t0 + FAMOUS_CITIES_CACHE_TTL_MS * 2), /famous read failed/);
    const recovered = await loadRegisteredFamous(pool, t0 + FAMOUS_CITIES_CACHE_TTL_MS * 2 + 1);
    assert.equal(queries, 4);
    assert.equal(recovered.get('500,500'), '洛阳');
  });

  test('famous_cities：reset 与 season_started 立即失效且旧在途回源不覆盖新缓存', async () => {
    let releaseOld!: () => void;
    let calls = 0;
    const pool = {
      async query(sql: string) {
        if (!/FROM famous_cities/i.test(sql)) {
          return { rows: [] };
        }
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((r) => { releaseOld = r; });
          return { rows: [{ name: '旧名城', x: 1, y: 1 }] };
        }
        return { rows: [{ name: '新名城', x: 2, y: 2 }] };
      },
    } as unknown as pg.Pool;

    const pOld = loadRegisteredFamous(pool, 2_000_000);
    resetFamousCitiesCache();
    const fresh = await loadRegisteredFamous(pool, 2_000_001);
    assert.equal(fresh.get('2,2'), '新名城');
    releaseOld();
    assert.equal((await pOld).get('1,1'), '旧名城');
    assert.equal((await loadRegisteredFamous(pool, 2_000_002)).get('2,2'), '新名城');
    assert.equal(calls, 2);

    handleSeasonNotice({ reason: 'season_started', data: { seasonId: 2, endsAt: 'x', remainingSec: 1 } }, new ConnectionRegistry(), pool);
    await loadRegisteredFamous(pool, 2_000_003);
    assert.equal(calls, 3);
  });

  test('ownVisionSources：3s TTL、同账号 singleflight、异账号独立、失败不污染、换季清空', async () => {
    const counts = new Map<string, number>();
    let delayMs = 20;
    let failAcc: string | null = null;
    const pool = {
      async query(sql: string, params: unknown[]) {
        const accountId = params[0] as string;
        if (sql.includes('FROM cities WHERE account_id')) {
          counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          if (failAcc === accountId) {
            failAcc = null;
            throw new Error('vision read failed');
          }
          return { rows: [{ x: 100, y: 100 }] };
        }
        return { rows: [{ x: 105, y: 105, terrain: 'plain', facility_level: null }] };
      },
    } as unknown as pg.Pool;

    const t0 = 5_000_000;
    const res = await Promise.all(Array.from({ length: 8 }, () => loadOwnVisionSourcesCached(pool, 'acc-a', t0)));
    assert.equal(counts.get('acc-a'), 1, '同账号并发合并为 1 次回源');
    assert.equal(res[0].length, 2);

    // 另一账号独立回源
    await loadOwnVisionSourcesCached(pool, 'acc-b', t0 + 10);
    assert.equal(counts.get('acc-b'), 1);

    // TTL 内命中
    delayMs = 0;
    await loadOwnVisionSourcesCached(pool, 'acc-a', t0 + OWN_VISION_CACHE_TTL_MS - 1);
    assert.equal(counts.get('acc-a'), 1);

    // TTL 过期回源
    await loadOwnVisionSourcesCached(pool, 'acc-a', t0 + OWN_VISION_CACHE_TTL_MS);
    assert.equal(counts.get('acc-a'), 2);

    // 失败不污染
    failAcc = 'acc-a';
    await assert.rejects(() => loadOwnVisionSourcesCached(pool, 'acc-a', t0 + OWN_VISION_CACHE_TTL_MS * 2), /vision read failed/);
    await loadOwnVisionSourcesCached(pool, 'acc-a', t0 + OWN_VISION_CACHE_TTL_MS * 2 + 1);
    assert.equal(counts.get('acc-a'), 4);

    // 换季清空
    handleSeasonNotice({ reason: 'season_started', data: { seasonId: 3, endsAt: 'x', remainingSec: 1 } }, new ConnectionRegistry(), pool);
    await loadOwnVisionSourcesCached(pool, 'acc-a', t0 + OWN_VISION_CACHE_TTL_MS * 2 + 2);
    assert.equal(counts.get('acc-a'), 5);
  });

  test('ownVisionSources：超过容量上限时淘汰最久未访问条目', async () => {
    const counts = new Map<string, number>();
    const pool = {
      async query(sql: string, params: unknown[]) {
        const accountId = params[0] as string;
        if (sql.includes('FROM cities WHERE account_id')) {
          counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
          return { rows: [{ x: 1, y: 1 }] };
        }
        return { rows: [] };
      },
    } as unknown as pg.Pool;

    const t0 = 9_000_000;
    for (let i = 0; i < OWN_VISION_CACHE_MAX_ENTRIES; i += 1) {
      await loadOwnVisionSourcesCached(pool, `u-${i}`, t0);
    }
    // 访问 u-0 刷新其 LRU 顺序，使 u-1 成为最久未访问
    await loadOwnVisionSourcesCached(pool, 'u-0', t0 + 10);
    assert.equal(counts.get('u-0'), 1);

    // 插入第 2001 个账号，应淘汰 u-1 而不是 u-0
    await loadOwnVisionSourcesCached(pool, 'u-new', t0 + 20);
    await loadOwnVisionSourcesCached(pool, 'u-0', t0 + 30);
    await loadOwnVisionSourcesCached(pool, 'u-1', t0 + 30);
    assert.equal(counts.get('u-0'), 1, '最近访问的 u-0 仍在缓存');
    assert.equal(counts.get('u-1'), 2, '最久未访问的 u-1 被淘汰后重新回源');
    resetOwnVisionCache();
  });
});

describe('AISLG-387 PG 集成验证（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  let whale: string;
  let whaleMainCity: string;
  let whaleBranchCity: string;
  const tag = `fvperf-${Date.now()}`;

  function recordingPool(target: pg.Pool, sqls: string[]): pg.Pool {
    const wrapClient = (c: pg.PoolClient): pg.PoolClient =>
      new Proxy(c, {
        get(obj, prop) {
          if (prop === 'query') {
            return (...args: unknown[]) => {
              const q = args[0];
              sqls.push(typeof q === 'string' ? q.trim() : String((q as { text?: string }).text ?? '').trim());
              return (obj.query as (...a: unknown[]) => unknown)(...args);
            };
          }
          const v = Reflect.get(obj, prop, obj);
          return typeof v === 'function' ? v.bind(obj) : v;
        },
      });
    return new Proxy(target, {
      get(obj, prop) {
        if (prop === 'connect') return async () => wrapClient(await obj.connect());
        const v = Reflect.get(obj, prop, obj);
        return typeof v === 'function' ? v.bind(obj) : v;
      },
    });
  }

  before(async () => {
    setTimeScaleCache(1);
    setFogEnabledCache(true);
    resetFogVisionCache();
    tmp = await createTempDatabase(dbUrl as string, 'fog_vision_perf');
    pool = new pg.Pool({ connectionString: tmp.url, max: 6 });
    await ensureSchema(pool);

    // 构造 500+ 座城（含 1 个 61 城账号）+ 无主野地
    const accounts: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const r = await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [`${tag}-${i}`]);
      accounts.push(r.rows[0].id as string);
    }
    whale = accounts[0];
    for (let i = 0; i < 61; i += 1) {
      const x = 100 + (i % 10) * 15;
      const y = 100 + Math.floor(i / 10) * 15;
      const c = await pool.query(
        `INSERT INTO cities (account_id, name, gold, wood, food, x, y, created_at)
         VALUES ($1, $2, 1000, 1000, 1000, $3, $4, now() - make_interval(hours => $5)) RETURNING id`,
        [whale, `w-${i}`, x, y, 200 - i],
      );
      const cid = c.rows[0].id as string;
      if (i === 0) whaleMainCity = cid;
      if (i === 1) whaleBranchCity = cid;
      await pool.query(
        `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES ($1, $2, 'plain', 'city', 0, $3)
         ON CONFLICT (x, y) DO UPDATE SET kind = 'city', owner_city_id = $3`,
        [x, y, cid],
      );
    }
    let idx = 0;
    for (let a = 1; a < accounts.length; a += 1) {
      for (let i = 0; i < 12; i += 1) {
        const x = 400 + ((idx * 7) % 500);
        const y = 400 + Math.floor((idx * 7) / 500) * 12;
        const c = await pool.query(
          `INSERT INTO cities (account_id, name, gold, wood, food, x, y, created_at)
           VALUES ($1, $2, 1000, 1000, 1000, $3, $4, now() - make_interval(hours => $5)) RETURNING id`,
          [accounts[a], `o-${idx}`, x, y, 100 - i],
        );
        await pool.query(
          `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES ($1, $2, 'plain', 'city', 0, $3)
           ON CONFLICT (x, y) DO UPDATE SET kind = 'city', owner_city_id = $3`,
          [x, y, c.rows[0].id],
        );
        idx += 1;
      }
    }
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES (500, 500, 'plain', 'wilderness', 2, NULL)
       ON CONFLICT (x, y) DO NOTHING`,
    );
    await pool.query(`INSERT INTO famous_cities (name, x, y) VALUES ('测试名城', 800, 800) ON CONFLICT DO NOTHING`);
    await pool.query(`ANALYZE`);
  });

  after(async () => {
    resetFogVisionCache();
    setFogEnabledCache(null);
    await pool?.end();
    await tmp?.drop();
  });

  beforeEach(() => {
    resetFogVisionCache();
  });

  test('withFogRequest：首次初始化走事务；稳定态零事务、零锁、缓存命中不查 ownVisionSources；新区块正确落库', async () => {
    // 1) 首次初始化（无 fog_explored 行）
    const initSqls: string[] = [];
    await withFogRequest(recordingPool(pool, initSqls), whale, async () => undefined);
    assert.ok(initSqls.some((s) => /^BEGIN$/i.test(s)), '首次初始化应开事务');
    assert.ok(initSqls.some((s) => /^COMMIT$/i.test(s)));
    assert.ok(initSqls.some((s) => /FOR UPDATE/i.test(s)));

    // 2) 稳定态冷缓存：无 BEGIN/COMMIT、无 FOR UPDATE
    const coldSqls: string[] = [];
    await withFogRequest(recordingPool(pool, coldSqls), whale, async () => undefined);
    assert.equal(coldSqls.some((s) => /^(BEGIN|COMMIT|ROLLBACK)$/i.test(s)), false, '稳定态不开事务');
    assert.equal(coldSqls.some((s) => /FOR UPDATE/i.test(s)), false, '稳定态不加锁');
    assert.ok(coldSqls.some((s) => /FROM cities WHERE account_id/i.test(s)), '冷缓存回源一次 ownVisionSources');

    // 3) 稳定态热缓存：跳过 ownVisionSources SQL，仅 readFogBits + tech + march
    const warmSqls: string[] = [];
    await withFogRequest(recordingPool(pool, warmSqls), whale, async () => undefined);
    assert.equal(warmSqls.some((s) => /^(BEGIN|COMMIT|ROLLBACK)$/i.test(s)), false);
    assert.equal(warmSqls.some((s) => /FROM cities WHERE account_id/i.test(s)), false, '热缓存不查 cities');
    assert.equal(warmSqls.some((s) => /FROM world_tiles wt JOIN cities/i.test(s)), false, '热缓存不查领地视野');

    // 4) 稳定态 fn 抛错时不发无谓 ROLLBACK
    const errSqls: string[] = [];
    await assert.rejects(
      () => withFogRequest(recordingPool(pool, errSqls), whale, async () => { throw new Error('boom'); }),
      /boom/,
    );
    assert.equal(errSqls.some((s) => /^ROLLBACK$/i.test(s)), false);

    // 5) 新增远端野地并清空缓存后，withFogRequest 自动起短事务落库新区块
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES (777, 777, 'plain', 'wilderness', 1, $1)
       ON CONFLICT (x, y) DO UPDATE SET kind = 'wilderness', owner_city_id = $1`,
      [whaleMainCity],
    );
    resetOwnVisionCache();
    const growSqls: string[] = [];
    await withFogRequest(recordingPool(pool, growSqls), whale, async () => undefined);
    assert.ok(growSqls.some((s) => /^BEGIN$/i.test(s)), '新区块应开短事务');
    assert.ok(growSqls.some((s) => /^COMMIT$/i.test(s)));
    const stored = await readFogBits(pool, whale);
    assert.equal(isCellExplored(stored as Uint8Array, 777, 777), true, '新区块已写入 fog_explored');

    // 6) loadFogWindow 两次请求仅查询 1 次 famous_cities
    await pool.query(`INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES (800, 800, 'plain', 'npc_city', 5, NULL) ON CONFLICT DO NOTHING`);
    const winSqls: string[] = [];
    await loadFogWindow(recordingPool(pool, winSqls), whale, 770, 770, 40, 40);
    await loadFogWindow(recordingPool(pool, winSqls), whale, 770, 770, 40, 40);
    assert.equal(winSqls.filter((s) => /FROM famous_cities/i.test(s)).length, 1, 'famous_cities 第二次命中缓存');
  });

  test('TILE_SELECT / DETAIL_SELECT：无 HashAggregate，主城/分城/无主野地语义正确', async () => {
    const planText = async (sql: string, params: unknown[]) =>
      (await pool.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params)).rows.map((r) => String(r['QUERY PLAN'])).join('\n');

    const tilePlan = await planText(
      `${TILE_SELECT} WHERE wt.x >= $2 AND wt.x < $3 AND wt.y >= $4 AND wt.y < $5 ORDER BY wt.y, wt.x`,
      [whale, 495, 515, 495, 515],
    );
    assert.equal(/HashAggregate/i.test(tilePlan), false, `TILE_SELECT 不应含 HashAggregate:\n${tilePlan}`);
    assert.match(tilePlan, /Index Searches: 0/, '无主野地应跳过 idx_cities_account 索引查找');

    const detailPlan = await planText(`${DETAIL_SELECT} WHERE wt.x = $2 AND wt.y = $3`, [whale, 100, 100]);
    assert.equal(/HashAggregate/i.test(detailPlan), false, `DETAIL_SELECT 不应含 HashAggregate:\n${detailPlan}`);
    assert.match(detailPlan, /idx_cities_account/, '有主格应走 idx_cities_account');

    // 语义校验：主城、分城、无主野地
    const rows = (await pool.query(
      `${TILE_SELECT} WHERE (wt.x = 100 AND wt.y = 100) OR (wt.x = 115 AND wt.y = 100) OR (wt.x = 500 AND wt.y = 500)`,
      [whale],
    )).rows as Array<{ x: number; y: number; owner_city_id: string | null; owner_is_main_city: boolean | null; owner_main_created_at: Date | null }>;
    const byPos = new Map(rows.map((r) => [`${r.x},${r.y}`, r]));
    const main = byPos.get('100,100')!;
    const branch = byPos.get('115,100')!;
    const wild = byPos.get('500,500')!;
    assert.equal(main.owner_city_id, whaleMainCity);
    assert.equal(main.owner_is_main_city, true);
    assert.ok(main.owner_main_created_at instanceof Date);
    assert.equal(branch.owner_city_id, whaleBranchCity);
    assert.equal(branch.owner_is_main_city, false);
    assert.equal(branch.owner_main_created_at?.getTime(), main.owner_main_created_at?.getTime());
    assert.equal(wild.owner_city_id, null);
    assert.equal(wild.owner_is_main_city, false);
    assert.equal(wild.owner_main_created_at, null);
  });
});
