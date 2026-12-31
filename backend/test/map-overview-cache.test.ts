// 小地图基础底表缓存与 singleflight（AISLG-380）：命中、TTL 过期、并发防击穿、换季清缓存与关系拼装。无需数据库。
import assert from 'node:assert/strict';
import { beforeEach, afterEach, describe, test } from 'node:test';
import type pg from 'pg';
import { Op, type InitiatorRole } from '../common/src/protocol';
import { setFogEnabledCache } from '../common/src/fog-config';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import type { HandlerContext } from '../api/src/handlers';
import {
  handleGetMapOverview,
  loadMapOverviewBase,
  MAP_OVERVIEW_CACHE_TTL_MS,
  resetMapOverviewCache,
  type BaseOverviewRow,
} from '../api/src/map-overview';
import { handleSeasonNotice } from '../api/src/notify-season';

function makeMockPool(options: {
  baseRows: BaseOverviewRow[];
  delayMs?: number;
  failOnce?: boolean;
  alliances?: Record<string, Array<{ my_alliance_id: string; other_alliance_id: string | null; relation: 'friendly' | 'hostile' | null }>>;
}) {
  let baseQueries = 0;
  let allianceQueries = 0;
  let shouldFail = options.failOnce === true;
  const pool = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('FROM world_tiles')) {
        baseQueries += 1;
        if (options.delayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        }
        if (shouldFail) {
          shouldFail = false;
          throw new Error('db temporary error');
        }
        return { rows: options.baseRows };
      }
      if (sql.includes('FROM alliance_members am_me')) {
        allianceQueries += 1;
        const accountId = params?.[0] as string;
        return { rows: options.alliances?.[accountId] ?? [] };
      }
      throw new Error(`unexpected query in mock pool: ${sql}`);
    },
  } as unknown as pg.Pool;
  return {
    pool,
    get baseQueries() {
      return baseQueries;
    },
    get allianceQueries() {
      return allianceQueries;
    },
  };
}

const SAMPLE_ROWS: BaseOverviewRow[] = [
  { x: 10, y: 10, kind: 'city', famous: false, owner_city_id: 'c1', owner_account_id: 'a-me', owner_alliance_id: 'al-1' },
  { x: 20, y: 10, kind: 'city', famous: false, owner_city_id: 'c2', owner_account_id: 'a-ally', owner_alliance_id: 'al-1' },
  { x: 30, y: 10, kind: 'city', famous: false, owner_city_id: 'c3', owner_account_id: 'a-friend', owner_alliance_id: 'al-2' },
  { x: 40, y: 10, kind: 'city', famous: false, owner_city_id: 'c4', owner_account_id: 'a-hostile', owner_alliance_id: 'al-3' },
  { x: 50, y: 10, kind: 'city', famous: false, owner_city_id: 'c5', owner_account_id: 'a-stranger', owner_alliance_id: null },
  { x: 60, y: 10, kind: 'city', famous: false, owner_city_id: 'c6', owner_account_id: null, owner_alliance_id: null },
  { x: 70, y: 10, kind: 'npc_city', famous: false, owner_city_id: null, owner_account_id: null, owner_alliance_id: null },
  { x: 80, y: 10, kind: 'npc_city', famous: true, owner_city_id: null, owner_account_id: null, owner_alliance_id: null },
];

describe('小地图底表缓存与 singleflight', () => {
  beforeEach(() => {
    resetMapOverviewCache();
    setFogEnabledCache(false);
  });

  afterEach(() => {
    resetMapOverviewCache();
    setFogEnabledCache(null);
  });

  test('TTL 内命中缓存，过期后重新回源', async () => {
    const mock = makeMockPool({ baseRows: SAMPLE_ROWS });
    const t0 = 1_000_000;
    const first = await loadMapOverviewBase(mock.pool, t0);
    const second = await loadMapOverviewBase(mock.pool, t0 + MAP_OVERVIEW_CACHE_TTL_MS - 1);
    assert.equal(mock.baseQueries, 1);
    assert.equal(first, second);

    const third = await loadMapOverviewBase(mock.pool, t0 + MAP_OVERVIEW_CACHE_TTL_MS);
    assert.equal(mock.baseQueries, 2);
    assert.equal(third.length, SAMPLE_ROWS.length);
  });

  test('并发失效瞬间（singleflight）多请求仅触发 1 次底表 SQL', async () => {
    const mock = makeMockPool({ baseRows: SAMPLE_ROWS, delayMs: 25 });
    const t0 = 2_000_000;
    const results = await Promise.all(
      Array.from({ length: 10 }, () => loadMapOverviewBase(mock.pool, t0)),
    );
    assert.equal(mock.baseQueries, 1);
    for (const rows of results) {
      assert.equal(rows.length, SAMPLE_ROWS.length);
    }
  });

  test('回源失败不污染缓存，下次请求可正常重试', async () => {
    const mock = makeMockPool({ baseRows: SAMPLE_ROWS, failOnce: true });
    await assert.rejects(() => loadMapOverviewBase(mock.pool, 3_000_000), /db temporary error/);
    const ok = await loadMapOverviewBase(mock.pool, 3_000_001);
    assert.equal(mock.baseQueries, 2);
    assert.equal(ok.length, SAMPLE_ROWS.length);
  });

  test('resetMapOverviewCache 立即失效，且在途旧回源不会覆盖新缓存', async () => {
    let releaseOld!: () => void;
    let calls = 0;
    const pool = {
      async query() {
        calls += 1;
        const callId = calls;
        if (callId === 1) {
          await new Promise<void>((resolve) => {
            releaseOld = resolve;
          });
          return { rows: [{ ...SAMPLE_ROWS[0], x: 1 }] };
        }
        return { rows: [{ ...SAMPLE_ROWS[0], x: 2 }] };
      },
    } as unknown as pg.Pool;

    const pOld = loadMapOverviewBase(pool, 4_000_000);
    resetMapOverviewCache();
    const fresh = await loadMapOverviewBase(pool, 4_000_001);
    assert.equal(fresh[0].x, 2);
    releaseOld();
    const oldResult = await pOld;
    assert.equal(oldResult[0].x, 1);
    // 旧回源完成后不应覆盖新缓存
    const after = await loadMapOverviewBase(pool, 4_000_002);
    assert.equal(after[0].x, 2);
    assert.equal(calls, 2);
  });

  test('season_started 通知会立即清空小地图底表缓存', async () => {
    const mock = makeMockPool({ baseRows: SAMPLE_ROWS });
    await loadMapOverviewBase(mock.pool);
    assert.equal(mock.baseQueries, 1);

    const registry = new ConnectionRegistry();
    handleSeasonNotice({ reason: 'season_started', data: { seasonId: 2, endsAt: 'x', remainingSec: 1 } }, registry, mock.pool);
    await loadMapOverviewBase(mock.pool);
    assert.equal(mock.baseQueries, 2);
  });

  test('底表复用时按不同请求者轻量拼装 own/ally/friendly/hostile/enemy/npc/famous', async () => {
    const mock = makeMockPool({
      baseRows: SAMPLE_ROWS,
      alliances: {
        'a-me': [
          { my_alliance_id: 'al-1', other_alliance_id: 'al-2', relation: 'friendly' },
          { my_alliance_id: 'al-1', other_alliance_id: 'al-3', relation: 'hostile' },
        ],
        'a-friend': [
          { my_alliance_id: 'al-2', other_alliance_id: 'al-1', relation: 'friendly' },
        ],
      },
    });
    const sent: Array<{ data?: { cities: Array<[number, number, string]> } }> = [];
    const registry = {
      send: (_conn: ConnInfo, frame: { data?: { cities: Array<[number, number, string]> } }) => sent.push(frame),
    } as unknown as ConnectionRegistry;
    const ctx = { pool: mock.pool, registry } as unknown as HandlerContext;

    const queryAs = async (accountId: string | null) => {
      sent.length = 0;
      await handleGetMapOverview(ctx, { accountId, role: 'player' as InitiatorRole } as unknown as ConnInfo, Op.GET_MAP_OVERVIEW, 1);
      return new Map((sent[0].data?.cities ?? []).map(([x, y, side]) => [`${x},${y}`, side]));
    };

    const me = await queryAs('a-me');
    assert.equal(me.get('10,10'), 'own');
    assert.equal(me.get('20,10'), 'ally');
    assert.equal(me.get('30,10'), 'friendly');
    assert.equal(me.get('40,10'), 'hostile');
    assert.equal(me.get('50,10'), 'enemy');
    assert.equal(me.has('60,10'), false);
    assert.equal(me.get('70,10'), 'npc');
    assert.equal(me.get('80,10'), 'famous');

    const friend = await queryAs('a-friend');
    assert.equal(friend.get('10,10'), 'friendly');
    assert.equal(friend.get('30,10'), 'own');
    assert.equal(friend.get('40,10'), 'enemy');

    const anon = await queryAs(null);
    assert.equal(anon.get('10,10'), 'enemy');
    assert.equal(anon.get('70,10'), 'npc');
    assert.equal(anon.get('80,10'), 'famous');

    assert.equal(mock.baseQueries, 1, '三个不同请求者共享同一次底表查询');
    assert.equal(mock.allianceQueries, 2, '匿名请求不查联盟表，已登录请求各查一次');
  });

  test('includeNpc=false 只裁剪 side=npc，缺省 / true 保持完整；非布尔参数直接 INVALID_PARAMS 不回源', async () => {
    const mock = makeMockPool({ baseRows: SAMPLE_ROWS });
    type Frame = {
      op?: number;
      ok?: boolean;
      seq?: number;
      data?: { cities: Array<[number, number, string]> };
      error?: { code: string; message?: string };
    };
    const sent: Frame[] = [];
    const registry = {
      send: (_conn: ConnInfo, frame: Frame) => sent.push(frame),
    } as unknown as ConnectionRegistry;
    const ctx = { pool: mock.pool, registry } as unknown as HandlerContext;
    const conn = { accountId: 'a-me', role: 'player' as InitiatorRole } as unknown as ConnInfo;

    const call = async (data?: Record<string, unknown>) => {
      sent.length = 0;
      await handleGetMapOverview(ctx, conn, Op.GET_MAP_OVERVIEW, 7, data);
      return sent[0];
    };
    const sideMap = (frame: Frame) =>
      new Map((frame.data?.cities ?? []).map(([x, y, side]) => [`${x},${y}`, side]));

    const trimmed = await call({ includeNpc: false });
    assert.equal(trimmed.ok, true);
    assert.deepEqual(trimmed.data?.cities, [
      [10, 10, 'own'],
      [20, 10, 'enemy'],
      [30, 10, 'enemy'],
      [40, 10, 'enemy'],
      [50, 10, 'enemy'],
      [80, 10, 'famous'],
    ]);
    const trimmedSides = sideMap(trimmed);
    assert.equal(trimmedSides.has('70,10'), false);
    assert.equal(trimmedSides.get('80,10'), 'famous');
    assert.equal(trimmedSides.get('10,10'), 'own');
    assert.equal(trimmedSides.get('50,10'), 'enemy');
    assert.equal(sideMap(await call()).get('70,10'), 'npc');
    assert.equal(sideMap(await call({ includeNpc: true })).get('70,10'), 'npc');
    assert.equal(sideMap(await call({ includeNpc: false })).has('70,10'), false);
    assert.equal(mock.baseQueries, 1, '缺省 / true / false 共用同一份未裁剪底表缓存');
    assert.equal(mock.allianceQueries, 4, '参数合法时每次都按请求者做轻量联盟查询');

    const beforeInvalid = { base: mock.baseQueries, alliance: mock.allianceQueries };
    for (const bad of ['false', 0, 1, null, {}, []]) {
      const frame = await call({ includeNpc: bad });
      assert.equal(frame.ok, false);
      assert.equal(frame.op, Op.GET_MAP_OVERVIEW);
      assert.equal(frame.seq, 7);
      assert.equal(frame.error?.code, 'INVALID_PARAMS');
    }
    assert.equal(mock.baseQueries, beforeInvalid.base, '非法参数在校验阶段就被拒绝，不查询底表');
    assert.equal(mock.allianceQueries, beforeInvalid.alliance, '非法参数不查询联盟关系');
  });

  test('不同账号与不同 includeNpc 并发请求共享一次底表回源，结果互不污染且不修改共享缓存', async () => {
    const mock = makeMockPool({
      baseRows: SAMPLE_ROWS,
      delayMs: 25,
      alliances: {
        'a-me': [],
        'a-ally': [{ my_alliance_id: 'al-1', other_alliance_id: 'al-2', relation: 'friendly' }],
      },
    });
    type Frame = { data?: { cities: Array<[number, number, string]> } };
    const ctxFor = (sent: Frame[]) =>
      ({
        pool: mock.pool,
        registry: {
          send: (_conn: ConnInfo, frame: Frame) => sent.push(frame),
        } as unknown as ConnectionRegistry,
      }) as unknown as HandlerContext;
    const request = async (accountId: string | null, data?: Record<string, unknown>) => {
      const sent: Frame[] = [];
      const conn = { accountId, role: 'player' as InitiatorRole } as unknown as ConnInfo;
      await handleGetMapOverview(ctxFor(sent), conn, Op.GET_MAP_OVERVIEW, 9, data);
      return new Map((sent[0].data?.cities ?? []).map(([x, y, side]) => [`${x},${y}`, side]));
    };

    const [meFull, meTrimmed, allyFull, allyTrimmed, anonTrimmed] = await Promise.all([
      request('a-me'),
      request('a-me', { includeNpc: false }),
      request('a-ally'),
      request('a-ally', { includeNpc: false }),
      request(null, { includeNpc: false }),
    ]);
    assert.equal(mock.baseQueries, 1, '五种并发请求仅回源一次');
    assert.equal(meFull.get('70,10'), 'npc');
    assert.equal(meTrimmed.has('70,10'), false);
    assert.equal(meTrimmed.get('80,10'), 'famous');
    assert.equal(meFull.get('10,10'), 'own');
    assert.equal(allyFull.get('10,10'), 'ally');
    assert.equal(allyTrimmed.get('10,10'), 'ally');
    assert.equal(allyTrimmed.has('70,10'), false);
    assert.equal(anonTrimmed.has('70,10'), false);
    assert.equal(anonTrimmed.get('10,10'), 'enemy');

    const again = await request('a-me');
    assert.equal(again.get('70,10'), 'npc', '裁剪请求不得修改共享底表缓存');
    assert.equal(mock.baseQueries, 1);
  });
});
