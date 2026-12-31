// AISLG-392：地图摘要（GET_WORLD_MAP / GET_TILES 默认摘要）透出实时视野的 plunderedAt。
// 纯函数用例无需数据库；集成用例需要 TEST_DATABASE_URL（一次性临时库，勿指向开发/生产库）。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { setFogEnabledCache } from '../common/src/fog-config';
import { setTimeScaleCache } from '../common/src/time-scale';
import { Op, type InitiatorRole, type TileDetailView, type TileView } from '../common/src/protocol';
import type { SeenRow } from '../common/src/fog-db';
import type { ConnectionRegistry, ConnInfo } from '../api/src/connections';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { tileView } from '../api/src/views-world';
import { campOnlyTileView, exploredTileView, type OwnerRelation, type TileFacts } from '../api/src/fog-view';
import { resetFogVisionCache, resetOwnVisionCache } from '../api/src/fog-vision-cache';
import { setMaintenanceCacheForTest } from '../api/src/maintenance-gate';
import { createTempDatabase, type TempDatabase } from './season-test-db';

type TileQueryRowLike = Parameters<typeof tileView>[0];

function makeRow(overrides: Partial<TileQueryRowLike>): TileQueryRowLike {
  return {
    x: 10,
    y: 20,
    terrain: 'plain',
    kind: 'wilderness',
    level: 2,
    owner_city_id: null,
    npc: null,
    plundered_at: null,
    owner_account_id: null,
    owner_username: null,
    owner_city_name: null,
    garrison: 0,
    intel_garrison: null,
    intel_stock: null,
    intel_at: null,
    ...overrides,
  };
}

function makeSeen(kind: SeenRow['kind']): SeenRow {
  return {
    x: 10,
    y: 20,
    kind,
    level: kind === 'city' ? 0 : 2,
    ownerAccountId: null,
    ownerUsername: null,
    ownerCityId: null,
    ownerCityName: null,
    wildFamous: false,
    facilityLevel: 0,
    seenAt: new Date('2026-12-30T00:00:00.000Z'),
  };
}

function makeFacts(realKind: TileFacts['realKind']): TileFacts {
  return { x: 10, y: 20, terrain: 'plain', realKind, realLevel: 2, camp: null };
}

test('tileView：plunderedAt 透出 ISO 8601 时间戳，未掠夺为 null', () => {
  const ts = new Date('2026-12-30T12:34:56.789Z');
  assert.equal(tileView(makeRow({ kind: 'wilderness', plundered_at: ts })).plunderedAt, ts.toISOString());
  assert.equal(tileView(makeRow({ kind: 'npc_city', plundered_at: ts })).plunderedAt, ts.toISOString());
  assert.equal(tileView(makeRow({ kind: 'wilderness', plundered_at: null })).plunderedAt, null);
  assert.equal(tileView(makeRow({ kind: 'npc_city', plundered_at: null })).plunderedAt, null);
});

test('exploredTileView / campOnlyTileView：plunderedAt 严格为 null', () => {
  const relations = new Map<string, OwnerRelation>();
  const famousAt = new Map<string, string>();
  for (const kind of ['wilderness', 'npc_city', 'city'] as const) {
    const explored = exploredTileView(makeFacts(kind), makeSeen(kind), relations, famousAt, undefined);
    assert.equal(explored.fog, 'explored');
    assert.equal(explored.plunderedAt, null);
  }
  const campOnly = campOnlyTileView(makeFacts('wilderness'));
  assert.equal(campOnly.fog, 'explored');
  assert.equal(campOnly.plunderedAt, null);
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('GET_WORLD_MAP / GET_TILES 摘要 plunderedAt 集成校验（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  let accountId: string;
  let cityId: string;

  const plunderedWild = { x: 702, y: 700 };
  const cleanWild = { x: 703, y: 700 };
  const plunderedNpc = { x: 704, y: 700 };
  const exploredWild = { x: 735, y: 700 };
  const exploredNpc = { x: 736, y: 700 };
  const hiddenCamp = { x: 960, y: 960 };

  const wildTs = new Date('2026-12-30T10:00:00.000Z');
  const npcTs = new Date('2026-12-30T11:00:00.000Z');
  const outsideTs = new Date('2026-12-30T12:00:00.000Z');
  const campTs = new Date('2026-12-30T12:30:00.000Z');

  async function callOp(op: number, data: Record<string, unknown>) {
    const frames: Array<{ ok?: boolean; data?: Record<string, unknown>; error?: { code: string } }> = [];
    const registry = {
      send: (_conn: ConnInfo, frame: { ok?: boolean; data?: Record<string, unknown>; error?: { code: string } }) => {
        frames.push(frame);
      },
      broadcast: () => 0,
    } as unknown as ConnectionRegistry;
    const ctx = { pool, registry, passwordDisabledHosts: new Set<string>() } as unknown as HandlerContext;
    const conn = { accountId, role: 'player' as InitiatorRole } as unknown as ConnInfo;
    await handleMessage(ctx, conn, JSON.stringify({ op, seq: 1, data }));
    const res = frames[frames.length - 1];
    assert.equal(res?.ok, true, JSON.stringify(res?.error));
    return res.data as Record<string, unknown>;
  }

  async function upsertTile(
    x: number,
    y: number,
    kind: 'wilderness' | 'npc_city' | 'city',
    opts: { level?: number; owner?: string | null; plunderedAt?: Date | null; npc?: unknown } = {},
  ) {
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, plundered_at, npc)
       VALUES ($1, $2, 'plain', $3, $4, $5, $6, $7::jsonb)
       ON CONFLICT (x, y) DO UPDATE
       SET kind = EXCLUDED.kind, level = EXCLUDED.level, owner_city_id = EXCLUDED.owner_city_id,
           plundered_at = EXCLUDED.plundered_at, npc = EXCLUDED.npc`,
      [x, y, kind, opts.level ?? 2, opts.owner ?? null, opts.plunderedAt ?? null, opts.npc ? JSON.stringify(opts.npc) : null],
    );
  }

  before(async () => {
    resetFogVisionCache();
    setTimeScaleCache(1);
    setMaintenanceCacheForTest(false);
    tmp = await createTempDatabase(dbUrl as string, 'map_plunder_summary');
    pool = new pg.Pool({ connectionString: tmp.url, max: 6 });
    await ensureSchema(pool);
    accountId = (await pool.query(
      `INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`,
      [`plunder-sum-${Date.now()}`],
    )).rows[0].id as string;
    cityId = (await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, x, y) VALUES ($1, '主城', 0, 0, 0, 700, 700) RETURNING id`,
      [accountId],
    )).rows[0].id as string;
    await upsertTile(700, 700, 'city', { level: 0, owner: cityId });
    await upsertTile(plunderedWild.x, plunderedWild.y, 'wilderness', { level: 3, plunderedAt: wildTs });
    await upsertTile(cleanWild.x, cleanWild.y, 'wilderness', { level: 3, plunderedAt: null });
    await upsertTile(plunderedNpc.x, plunderedNpc.y, 'npc_city', { level: 2, plunderedAt: npcTs, npc: {} });
    // 距离主城 35~36 格：开局 30 格区块探索内（explored），不在主城 12 格实时视野内
    await upsertTile(exploredWild.x, exploredWild.y, 'wilderness', { level: 3, plunderedAt: outsideTs });
    await upsertTile(exploredNpc.x, exploredNpc.y, 'npc_city', { level: 2, plunderedAt: outsideTs, npc: {} });
    // 未探索黄巾营地
    const evId = (await pool.query(
      `INSERT INTO yt_events (status, ends_at, total_camps) VALUES ('active', now() + interval '1 day', 1) RETURNING id`,
    )).rows[0].id as string;
    await upsertTile(hiddenCamp.x, hiddenCamp.y, 'wilderness', { level: 5, plunderedAt: campTs });
    await pool.query(
      `INSERT INTO yt_camps (event_id, x, y, tier, status) VALUES ($1, $2, $3, 'small', 'active')`,
      [evId, hiddenCamp.x, hiddenCamp.y],
    );
  });

  after(async () => {
    setFogEnabledCache(null);
    resetOwnVisionCache();
    await pool?.end();
    await tmp?.drop();
  });

  test('迷雾关闭：GET_WORLD_MAP 与 GET_TILES(detail=false) 的 plunderedAt 与 GET_TILE 完全一致', async () => {
    setFogEnabledCache(false);
    const mapNear = ((await callOp(Op.GET_WORLD_MAP, { x: 700, y: 700, w: 10, h: 5 })).tiles) as TileView[];
    const mapFar = ((await callOp(Op.GET_WORLD_MAP, { x: 730, y: 698, w: 10, h: 5 })).tiles) as TileView[];
    const targets = [plunderedWild, cleanWild, plunderedNpc, exploredWild, exploredNpc];
    const batch = ((await callOp(Op.GET_TILES, { positions: targets, detail: false })).tiles) as TileView[];
    const byKey = new Map([...mapNear, ...mapFar].map((t) => [`${t.x},${t.y}`, t]));
    const batchByKey = new Map(batch.map((t) => [`${t.x},${t.y}`, t]));

    for (const pt of targets) {
      const detail = (await callOp(Op.GET_TILE, pt)).tile as TileDetailView;
      const key = `${pt.x},${pt.y}`;
      assert.equal(byKey.get(key)?.fog, 'visible');
      assert.equal(byKey.get(key)?.plunderedAt, detail.plunderedAt);
      assert.equal(batchByKey.get(key)?.plunderedAt, detail.plunderedAt);
    }
    assert.equal(batchByKey.get('702,700')?.plunderedAt, wildTs.toISOString());
    assert.equal(batchByKey.get('703,700')?.plunderedAt, null);
    assert.equal(batchByKey.get('704,700')?.plunderedAt, npcTs.toISOString());
    assert.equal(batchByKey.get('735,700')?.plunderedAt, outsideTs.toISOString());
    assert.equal(batchByKey.get('736,700')?.plunderedAt, outsideTs.toISOString());
  });

  test('迷雾开启：visible 透出真实 plunderedAt，explored 与未探索黄巾营地严格返回 null', async () => {
    setFogEnabledCache(true);
    resetOwnVisionCache();
    const mapNear = ((await callOp(Op.GET_WORLD_MAP, { x: 700, y: 700, w: 10, h: 5 })).tiles) as TileView[];
    const mapExplored = ((await callOp(Op.GET_WORLD_MAP, { x: 730, y: 698, w: 10, h: 5 })).tiles) as TileView[];
    const mapCamp = ((await callOp(Op.GET_WORLD_MAP, { x: 955, y: 955, w: 10, h: 10 })).tiles) as TileView[];
    const targets = [plunderedWild, cleanWild, plunderedNpc, exploredWild, exploredNpc, hiddenCamp];
    const batch = ((await callOp(Op.GET_TILES, { positions: targets, detail: false })).tiles) as TileView[];
    const byKey = new Map([...mapNear, ...mapExplored, ...mapCamp].map((t) => [`${t.x},${t.y}`, t]));
    const batchByKey = new Map(batch.map((t) => [`${t.x},${t.y}`, t]));

    // visible 格：已掠夺返回真实时间戳，未掠夺为 null，与 GET_TILE 一致
    for (const [pt, expected] of [
      [plunderedWild, wildTs.toISOString()],
      [cleanWild, null],
      [plunderedNpc, npcTs.toISOString()],
    ] as const) {
      const key = `${pt.x},${pt.y}`;
      const detail = (await callOp(Op.GET_TILE, pt)).tile as TileDetailView;
      assert.equal(byKey.get(key)?.fog, 'visible');
      assert.equal(byKey.get(key)?.plunderedAt, expected);
      assert.equal(batchByKey.get(key)?.plunderedAt, expected);
      assert.equal(batchByKey.get(key)?.plunderedAt, detail.plunderedAt);
    }

    // explored 快照格：即使视野外刚被掠夺，仍严格返回 null
    for (const pt of [exploredWild, exploredNpc]) {
      const key = `${pt.x},${pt.y}`;
      const detail = (await callOp(Op.GET_TILE, pt)).tile as TileDetailView;
      assert.equal(byKey.get(key)?.fog, 'explored');
      assert.equal(byKey.get(key)?.plunderedAt, null);
      assert.equal(batchByKey.get(key)?.plunderedAt, null);
      assert.equal(detail.plunderedAt, null);
    }

    // 未探索黄巾营地：严格返回 null
    assert.equal(byKey.get('960,960')?.fog, 'explored');
    assert.ok(byKey.get('960,960')?.camp);
    assert.equal(byKey.get('960,960')?.plunderedAt, null);
    assert.equal(batchByKey.get('960,960')?.plunderedAt, null);
  });
});
