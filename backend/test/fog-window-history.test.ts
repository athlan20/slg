import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import type { ConnectionRegistry, ConnInfo } from '../api/src/connections';
import { resetFogVisionCache, resetFamousCitiesCache } from '../api/src/fog-vision-cache';
import { handleGetTiles } from '../api/src/handlers-tiles';
import { handleGetWorldMap } from '../api/src/handlers-world';
import type { HandlerContext } from '../api/src/handlers';
import { pushRelicClaimed } from '../api/src/notify-fog';
import { ensureSchema } from '../common/src/db';
import { setFogEnabledCache } from '../common/src/fog-config';
import { loadSeenWindow, syncSeenTiles, type Coord } from '../common/src/fog-db';
import { Op, type ResponseFrame, type TileView } from '../common/src/protocol';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;
const historyReads = {
  intel: /^SELECT x, y, scouted_at,.*\n[\s\S]*FROM scout_intel WHERE account_id/,
  relations: /FROM unnest\(\$2::uuid\[\]\) AS o\(id\)/,
  famous: /SELECT name, x, y FROM famous_cities/,
};

describe('地图窗口按需读取历史（AISLG-406）', { skip: !dbUrl }, () => {
  let tmp: TempDatabase | undefined;
  let pool: pg.Pool;
  let viewer: string;
  let enemy: string;
  const home = { x: 100, y: 100 };
  const live = { x: 112, y: 100 };
  const oldCity = { x: 113, y: 100 };
  const oldFamous = { x: 114, y: 100 };
  const liveNextRow = { x: 112, y: 101 };
  const hidden = { x: 900, y: 900 };
  const camp = { x: 901, y: 900 };

  before(async () => {
    tmp = await createTempDatabase(dbUrl!, 'fog_window_history');
    pool = new pg.Pool({ connectionString: tmp.url });
    await ensureSchema(pool);
    const accounts = (await pool.query(`INSERT INTO accounts (username, password_hash)
      VALUES ('viewer', 'x'), ('enemy', 'x') RETURNING id`)).rows;
    [viewer, enemy] = accounts.map(({ id }) => id);
    const [homeCity, enemyCity] = (await pool.query(`INSERT INTO cities (account_id, name, x, y, gold, wood, food)
      VALUES ($1, 'Home', 100, 100, 1, 1, 1), ($2, 'Enemy', 113, 100, 1, 1, 1) RETURNING id`, [viewer, enemy])).rows;
    await pool.query(`INSERT INTO world_tiles (x, y, kind, terrain, level, owner_city_id)
      VALUES (100,100,'city','plain',0,$1), (112,100,'wilderness','plain',1,NULL),
             (113,100,'city','plain',0,$2), (114,100,'npc_city','plain',5,NULL),
             (112,101,'wilderness','plain',1,NULL), (900,900,'wilderness','plain',2,NULL),
             (901,900,'wilderness','plain',5,NULL)`, [homeCity.id, enemyCity.id]);
    const alliances = (await pool.query(`INSERT INTO alliances (name, leader_id)
      VALUES ('One', $1), ('Two', $2) RETURNING id`, [viewer, enemy])).rows;
    await pool.query(`INSERT INTO alliance_members (account_id, alliance_id, role)
      VALUES ($1,$2,'leader'), ($3,$4,'leader')`, [viewer, alliances[0].id, enemy, alliances[1].id]);
    await pool.query(`INSERT INTO alliance_relations (a_id, b_id, relation)
      VALUES (LEAST($1::uuid,$2::uuid), GREATEST($1::uuid,$2::uuid), 'hostile')`, alliances.map(({ id }) => id));
    await pool.query(`INSERT INTO famous_cities (name, x, y) VALUES ('洛阳', 114, 100)`);
    await pool.query(`INSERT INTO scout_intel (account_id, x, y, detail, scouted_at)
      VALUES ($1, 113, 100, '{"garrison":{"militia":23},"detail":"exact"}', now()),
             ($1, 114, 100, '{"detail":"rough","garrisonTotal":{"min":8,"max":12}}', now())`, [viewer]);
    const event = (await pool.query(`INSERT INTO yt_events (status, ends_at, total_camps)
      VALUES ('active', now() + interval '1 day', 1) RETURNING id`)).rows[0];
    await pool.query(`INSERT INTO yt_camps (event_id, x, y, tier, status)
      VALUES ($1, 901, 900, 'small', 'active')`, [event.id]);
    const client = await pool.connect();
    try {
      await syncSeenTiles(client, viewer, [home, oldCity, oldFamous], new Date('2026-01-01T00:00:00Z'));
    } finally {
      client.release();
    }
  });

  beforeEach(() => {
    setFogEnabledCache(true);
    resetFogVisionCache();
  });

  after(async () => {
    setFogEnabledCache(null);
    resetFogVisionCache();
    await pool?.end();
    await tmp?.drop();
  });

  function requestHarness() {
    const queries: Array<{ sql: string; args: unknown[] }> = [];
    const responses: ResponseFrame[] = [];
    const pushes: TileView[] = [];
    const observed = {
      query: (sql: string, args: unknown[]) => {
        queries.push({ sql, args });
        return pool.query(sql, args);
      },
      connect: async () => {
        const client = await pool.connect();
        return {
          release: () => client.release(),
          query: (sql: string, args: unknown[]) => {
            queries.push({ sql, args });
            return client.query(sql, args);
          },
        };
      },
    } as unknown as pg.Pool;
    const registry = {
      send: (_conn: ConnInfo, frame: ResponseFrame) => responses.push(frame),
      onlineAccountIds: () => [viewer],
      broadcast: (accountId: string, frame: { op: number; data: { tile: TileView } }) => {
        assert.equal(accountId, viewer);
        assert.equal(frame.op, Op.PUSH_TILE_STATE);
        pushes.push(frame.data.tile);
      },
    } as unknown as ConnectionRegistry;
    const ctx = { pool: observed, registry } as HandlerContext;
    const conn = { accountId: viewer, role: 'player' } as ConnInfo;
    function resetReads() {
      queries.length = 0;
      resetFamousCitiesCache();
    }
    function tilesFromResponse() {
      const frame = responses.pop();
      assert.equal(frame?.ok, true);
      return frame.data?.tiles as TileView[];
    }
    return {
      queries,
      async map(point: Coord, w = 1, h = 1) {
        resetReads();
        await handleGetWorldMap(ctx, conn, Op.GET_WORLD_MAP, 1, { ...point, w, h });
        return tilesFromResponse();
      },
      async batch(positions: Coord[]) {
        resetReads();
        await handleGetTiles(ctx, conn, 1, positions, false);
        return tilesFromResponse();
      },
      async push({ x, y }: Coord) {
        resetReads();
        pushes.length = 0;
        await pushRelicClaimed(observed, registry, false, x, y);
        return pushes;
      },
      assertHistory(intel: number, relations: number, famous: number) {
        const counts = Object.values(historyReads).map(re => queries.filter(({ sql }) => re.test(sql)).length);
        assert.deepEqual(counts, [intel, relations, famous], '历史侦察、关系、名城各自的 SQL 次数');
      },
    };
  }

  test('全可见：三条入口均无历史专用查询，仍刷新过期快照', async () => {
    const r = requestHarness();
    for (const read of [() => r.map(home), () => r.batch([home]), () => r.push(home)]) {
      await pool.query(`UPDATE fog_seen SET seen_at = '2026-01-01T00:00:00Z' WHERE account_id = $1 AND x = 100 AND y = 100`, [viewer]);
      const tiles = await read();
      r.assertHistory(0, 0, 0);
      assert.equal(tiles[0]?.fog, 'visible');
      assert.equal(tiles[0].owner?.relation, 'self');
      const seen = await loadSeenWindow(pool, viewer, [home]);
      assert.ok(seen.get('100,100')!.seenAt.getTime() > Date.parse('2026-01-01T00:00:00Z'));
    }
  });

  test('全未探索、空结果、黄巾营地：跳过历史查询，营地保留最小视图', async () => {
    const r = requestHarness();
    assert.deepEqual(await r.map(hidden), []);
    r.assertHistory(0, 0, 0);
    assert.deepEqual(await r.map({ x: 950, y: 950 }), []);
    r.assertHistory(0, 0, 0);
    const shown = await r.map(hidden, 2, 1);
    r.assertHistory(0, 0, 0);
    assert.equal(shown.length, 1);
    const [tile] = shown;
    assert.deepEqual([tile.x, tile.y, tile.fog, tile.level, tile.owner, tile.seenAt, tile.garrison],
      [camp.x, camp.y, 'explored', 0, null, null, 0]);
    assert.ok(tile.camp);
    assert.deepEqual(await r.batch([camp, hidden]), shown);
    r.assertHistory(0, 0, 0);
    assert.deepEqual(await r.push(camp), shown);
    r.assertHistory(0, 0, 0);
    assert.deepEqual(await r.push(hidden), []);
    r.assertHistory(0, 0, 0);
  });

  test('混合视野：按原顺序展示历史驻军、归属关系和名城，每类查询一次', async () => {
    const r = requestHarness();
    const tiles = await r.map(home, 15, 2);
    r.assertHistory(1, 1, 1);
    assert.deepEqual(r.queries.find(({ sql }) => historyReads.relations.test(sql))?.args, [viewer, [enemy]]);
    assert.deepEqual(tiles.map(({ x, y, fog }) => [x, y, fog]), [
      [100, 100, 'visible'], [112, 100, 'visible'], [113, 100, 'explored'], [114, 100, 'explored'], [112, 101, 'visible'],
    ]);
    const [, , city, famous] = tiles;
    assert.equal(city.owner?.relation, 'hostile');
    assert.equal(city.owner?.accountId, enemy);
    assert.equal(city.garrison, 23);
    assert.equal(famous.garrison, 10);
    assert.equal(famous.famous?.name, '洛阳');
    assert.equal(famous.famous?.stage, null);
    const reversed = [liveNextRow, oldFamous, oldCity, live, home];
    assert.deepEqual(await r.batch(reversed), tiles.slice().reverse());
    r.assertHistory(1, 1, 1);
    assert.deepEqual(await r.push(oldCity), [city]);
    r.assertHistory(1, 1, 1);
  });

  test('迷雾关闭：窗口与摘要返回实时地块，查询不接触迷雾表', async () => {
    setFogEnabledCache(false);
    const r = requestHarness();
    const tiles = await r.map(live, 3, 2);
    assert.equal(tiles.length, 4);
    assert.ok(tiles.every(tile => tile.fog === 'visible'));
    r.assertHistory(0, 0, 0);
    assert.ok(r.queries.every(({ sql }) => !/\bfog_(seen|explored)\b/.test(sql)));
    assert.deepEqual(await r.batch([oldCity, oldFamous]), tiles.slice(1, 3));
    r.assertHistory(0, 0, 0);
    assert.deepEqual(await r.push(oldCity), []);
    assert.equal(r.queries.length, 0);
  });
});
