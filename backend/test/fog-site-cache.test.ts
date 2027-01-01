// AISLG-410：地图站点视图静态坐标索引缓存与按需查首探验证。
// 覆盖：
// 1) loadRelicCoordsCached / loadHeroSiteCoordsCached：60s TTL、singleflight、失败不污染、空集不锁死、换季失效；
// 2) applySiteViews：普通已知地块跳过 3 条站点查询；未探索地块零查询；命中坐标时实时查库（零脏读）；
// 3) 真实 PostgreSQL 端到端：验证普通查图 SQL 次数下降、遗迹领取后立刻消失、名将认领立刻反映。
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { setFogEnabledCache } from '../common/src/fog-config';
import { chunkIndexOf, newFogBits, setChunkExplored } from '../common/src/fog';
import { readFogBits } from '../common/src/fog-db';
import type { TileView } from '../common/src/protocol';
import { ConnectionRegistry } from '../api/src/connections';
import { handleSeasonNotice } from '../api/src/notify-season';
import { applySiteViews } from '../api/src/fog-site-view';
import { loadFogTileDetails, withFogRequest, type FogRequest } from '../api/src/fog-view';
import {
  loadHeroSiteCoordsCached,
  loadRelicCoordsCached,
  resetFogVisionCache,
  resetHeroSiteCoordsCache,
  resetRelicCoordsCache,
  SITE_COORDS_CACHE_TTL_MS,
} from '../api/src/fog-vision-cache';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;

function makeTile(x: number, y: number, opts: { fog?: 'visible' | 'explored'; famous?: string } = {}): TileView {
  return {
    x,
    y,
    terrain: 'plain',
    kind: opts.famous ? 'npc_city' : 'wilderness',
    level: 3,
    owner: null,
    npc: null,
    camp: null,
    famous: opts.famous ? { name: opts.famous, stage: null, bonusPercent: 20, recoversAt: null, effect: null } : null,
    relic: null,
    heroSite: null,
    fog: opts.fog ?? 'visible',
  } as unknown as TileView;
}

describe('AISLG-410 静态站点坐标缓存与 applySiteViews 按需跳过（无需数据库）', () => {
  beforeEach(() => resetFogVisionCache());
  afterEach(() => resetFogVisionCache());

  test('loadRelicCoordsCached：TTL 命中、singleflight 合并、空集不缓存、失败不污染、换季失效', async () => {
    let calls = 0;
    let delayMs = 0;
    let failOnce = false;
    let rows: Array<{ x: number; y: number }> = [];
    const pool = {
      async query(sql: string) {
        assert.match(sql, /FROM\s+fog_relics/i);
        calls += 1;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        if (failOnce) {
          failOnce = false;
          throw new Error('relic coords failed');
        }
        return { rows };
      },
    } as unknown as pg.Pool;

    // 空结果不缓存
    const t0 = 1_000_000;
    assert.equal((await loadRelicCoordsCached(pool, t0)).size, 0);
    assert.equal(calls, 1);
    rows = [{ x: 10, y: 20 }];
    assert.equal((await loadRelicCoordsCached(pool, t0 + 1)).has('10,20'), true);
    assert.equal(calls, 2);

    // TTL 内命中
    assert.equal((await loadRelicCoordsCached(pool, t0 + SITE_COORDS_CACHE_TTL_MS)).has('10,20'), true);
    assert.equal(calls, 2);

    // 过期 + singleflight
    delayMs = 15;
    const batch = await Promise.all(
      Array.from({ length: 6 }, () => loadRelicCoordsCached(pool, t0 + SITE_COORDS_CACHE_TTL_MS + 1)),
    );
    assert.equal(calls, 3);
    for (const set of batch) assert.equal(set.has('10,20'), true);

    // 失败不污染
    delayMs = 0;
    failOnce = true;
    await assert.rejects(() => loadRelicCoordsCached(pool, t0 + SITE_COORDS_CACHE_TTL_MS * 3), /relic coords failed/);
    assert.equal((await loadRelicCoordsCached(pool, t0 + SITE_COORDS_CACHE_TTL_MS * 3 + 1)).has('10,20'), true);
    assert.equal(calls, 5);

    // season_started 立即失效
    handleSeasonNotice({ reason: 'season_started', data: { seasonId: 2, endsAt: 'x', remainingSec: 1 } }, new ConnectionRegistry(), pool);
    await loadRelicCoordsCached(pool, t0 + SITE_COORDS_CACHE_TTL_MS * 3 + 2);
    assert.equal(calls, 6);
  });

  test('loadHeroSiteCoordsCached：TTL 命中、reset 失效且旧在途回源不覆盖新缓存', async () => {
    let releaseOld!: () => void;
    let calls = 0;
    const pool = {
      async query(sql: string) {
        assert.match(sql, /FROM\s+world_tiles\s+WHERE\s+wild_hero/i);
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((r) => { releaseOld = r; });
          return { rows: [{ x: 1, y: 1 }] };
        }
        return { rows: [{ x: 9, y: 9 }] };
      },
    } as unknown as pg.Pool;

    const pOld = loadHeroSiteCoordsCached(pool, 2_000_000);
    resetHeroSiteCoordsCache();
    const fresh = await loadHeroSiteCoordsCached(pool, 2_000_001);
    assert.equal(fresh.has('9,9'), true);
    releaseOld();
    assert.equal((await pOld).has('1,1'), true);
    assert.equal((await loadHeroSiteCoordsCached(pool, 2_000_002)).has('9,9'), true);
    assert.equal(calls, 2);
  });

  test('applySiteViews：普通地块热身后 0 次站点 SQL；命中遗迹/名将/名城时各自精确按需查库', async () => {
    const sqlLog: string[] = [];
    const client = {
      async query(sql: string) {
        sqlLog.push(sql);
        if (/SELECT\s+x,\s*y\s+FROM\s+fog_relics\s*$/i.test(sql.trim())) {
          return { rows: [{ x: 100, y: 100 }] };
        }
        if (/SELECT\s+x,\s*y\s+FROM\s+world_tiles\s+WHERE\s+wild_hero/i.test(sql)) {
          return { rows: [{ x: 200, y: 200 }] };
        }
        if (/FROM\s+fog_relics\s+WHERE\s+claimed_by\s+IS\s+NULL/i.test(sql)) {
          return { rows: [{ x: 100, y: 100, tier: 'common', kind: 'granary' }] };
        }
        if (/FROM\s+world_tiles\s+wt\s+WHERE\s+wt\.wild_hero/i.test(sql)) {
          return { rows: [{ x: 200, y: 200, hero: '诸葛亮', claimed: true }] };
        }
        if (/FROM\s+fog_first_explores/i.test(sql)) {
          return { rows: [{ target_key: 'famous:洛阳', username: '首探王' }] };
        }
        throw new Error(`unexpected sql: ${sql}`);
      },
    } as unknown as pg.PoolClient;

    const req: FogRequest = {
      client,
      accountId: 'acc-1',
      bits: newFogBits(),
      sources: [],
      enabled: true,
      now: new Date(),
    };

    // 第 1 次查普通地块：仅预热 2 条静态坐标缓存 SQL，不发 unclaimedRelics / heroSites / firstExplorers
    const plain1 = [makeTile(50, 50), makeTile(51, 50)];
    await applySiteViews(req, plain1, plain1);
    assert.equal(sqlLog.length, 2);
    assert.equal(plain1[0].relic, null);
    assert.equal(plain1[0].heroSite, null);

    // 第 2 次查普通地块：0 条 SQL！
    sqlLog.length = 0;
    const plain2 = [makeTile(52, 50), makeTile(53, 50)];
    await applySiteViews(req, plain2, plain2);
    assert.equal(sqlLog.length, 0, '缓存热身后普通地块应完全跳过站点查询');

    // 命中遗迹坐标：仅发 1 条 unclaimedRelicsInWindow
    sqlLog.length = 0;
    const relicTiles = [makeTile(100, 100)];
    await applySiteViews(req, relicTiles, relicTiles);
    assert.equal(sqlLog.length, 1);
    assert.match(sqlLog[0], /FROM\s+fog_relics/i);
    assert.deepEqual(relicTiles[0].relic, { tier: 'common', kind: 'granary' });

    // 命中名将处所坐标：仅发 1 条 heroSitesInWindow
    sqlLog.length = 0;
    const heroTiles = [makeTile(200, 200)];
    await applySiteViews(req, heroTiles, heroTiles);
    assert.equal(sqlLog.length, 1);
    assert.match(sqlLog[0], /FROM\s+world_tiles\s+wt/i);
    assert.equal(heroTiles[0].heroSite?.hero, '诸葛亮');
    assert.equal(heroTiles[0].heroSite?.claimed, true);

    // 命中名城：仅发 1 条 famousFirstExplorers
    sqlLog.length = 0;
    const famousTiles = [makeTile(300, 300, { famous: '洛阳' })];
    await applySiteViews(req, famousTiles, famousTiles);
    assert.equal(sqlLog.length, 1);
    assert.match(sqlLog[0], /FROM\s+fog_first_explores/i);
    assert.equal(famousTiles[0].famous?.firstExplorer, '首探王');

    resetRelicCoordsCache();
  });
});

describe('AISLG-410 真实 PostgreSQL 端到端零脏读验证（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  let A: string;
  let cityA: string;

  before(async () => {
    setTimeScaleCache(1);
    setFogEnabledCache(true);
    resetFogVisionCache();
    tmp = await createTempDatabase(dbUrl as string, 'fog_site_cache');
    pool = new pg.Pool({ connectionString: tmp.url, max: 6 });
    await ensureSchema(pool);
    A = (await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [`sc-${Date.now()}`])).rows[0].id as string;
    cityA = (await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, x, y) VALUES ($1, '主城', 1000, 1000, 1000, 500, 500) RETURNING id`,
      [A],
    )).rows[0].id as string;
    for (const [x, y, wildHero] of [[500, 500, null], [501, 500, null], [502, 500, null], [503, 500, '诸葛亮']] as const) {
      await pool.query(
        `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, wild_hero)
         VALUES ($1, $2, 'plain', $3, 3, $4, $5)
         ON CONFLICT (x, y) DO UPDATE SET kind = EXCLUDED.kind, owner_city_id = EXCLUDED.owner_city_id, wild_hero = EXCLUDED.wild_hero`,
        [x, y, x === 500 ? 'city' : 'wilderness', x === 500 ? cityA : null, wildHero],
      );
    }
    await pool.query(`INSERT INTO fog_relics (x, y, tier, kind) VALUES (502, 500, 'common', 'granary')`);
    // 初始化探索位图，覆盖 (500..503, 500)
    await withFogRequest(pool, A, async () => undefined);
    const bits = (await readFogBits(pool, A)) ?? newFogBits();
    setChunkExplored(bits, chunkIndexOf(502, 500));
    await pool.query(`UPDATE fog_explored SET bits = $2 WHERE account_id = $1`, [A, Buffer.from(bits)]);
  });

  after(async () => {
    resetFogVisionCache();
    setFogEnabledCache(null);
    await pool?.end();
    await tmp?.drop();
  });

  test('普通格跳过 3 条站点查询；遗迹被领取后下一次查询立即消失（零脏读）', async () => {
    // 1) 首次查 (502,500) 预热缓存并看到未领取遗迹
    const beforeClaim = await loadFogTileDetails(pool, A, [{ x: 502, y: 500 }]);
    assert.deepEqual(beforeClaim[0].tile.relic, { tier: 'common', kind: 'granary' });

    // 2) 查普通格 (501,500)：统计 SQL，不得再查 fog_relics / fog_first_explores / heroSitesInWindow
    const sqls: string[] = [];
    const origConnect = pool.connect.bind(pool);
    const wrappedPool = Object.create(pool) as pg.Pool;
    wrappedPool.connect = (async () => {
      const client = await origConnect();
      const origQuery = client.query.bind(client);
      client.query = ((sql: unknown, ...rest: unknown[]) => {
        if (typeof sql === 'string') sqls.push(sql);
        return (origQuery as (...args: unknown[]) => unknown)(sql, ...rest);
      }) as typeof client.query;
      return client;
    }) as typeof pool.connect;

    const plainRes = await loadFogTileDetails(wrappedPool, A, [{ x: 501, y: 500 }]);
    assert.equal(plainRes.length, 1);
    assert.equal(plainRes[0].tile.relic, null);
    assert.equal(sqls.some((s) => /FROM\s+fog_relics/i.test(s)), false, '普通格不得查 fog_relics');
    assert.equal(sqls.some((s) => /FROM\s+fog_first_explores/i.test(s)), false, '非名城格不得查 fog_first_explores');
    assert.equal(sqls.some((s) => /WHERE\s+wt\.wild_hero/i.test(s)), false, '普通格不得查 heroSitesInWindow');

    // 3) 领取 (502,500) 遗迹（不清缓存！），立刻重查必须消失
    await pool.query(`UPDATE fog_relics SET claimed_by = $1, claimed_at = now() WHERE x = 502 AND y = 500`, [A]);
    const afterClaim = await loadFogTileDetails(pool, A, [{ x: 502, y: 500 }]);
    assert.equal(afterClaim[0].tile.relic, null, '遗迹被领取后必须立刻消失，不能脏读');

    // 4) 名将处所 (503,500)：未认领 → 认领后立刻反映
    const heroBefore = await loadFogTileDetails(pool, A, [{ x: 503, y: 500 }]);
    assert.equal(heroBefore[0].tile.heroSite?.hero, '诸葛亮');
    assert.equal(heroBefore[0].tile.heroSite?.claimed, false);
    const heroId = (
      await pool.query(
        `INSERT INTO account_heroes (account_id, name, famous, lead, force, wit)
         VALUES ($1, '诸葛亮', true, 95, 60, 100) RETURNING id`,
        [A],
      )
    ).rows[0].id as string;
    await pool.query(
      `INSERT INTO famous_heroes (name, source, hero_id, owner_account_id)
       VALUES ('诸葛亮', 'wild', $1, $2)
       ON CONFLICT (name, owner_account_id) DO NOTHING`,
      [heroId, A],
    );
    const heroAfter = await loadFogTileDetails(pool, A, [{ x: 503, y: 500 }]);
    assert.equal(heroAfter[0].tile.heroSite?.claimed, true, '名将认领后必须立刻显示已认领');
  });
});
