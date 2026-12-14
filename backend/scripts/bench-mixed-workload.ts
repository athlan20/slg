import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import type { Coord } from '../common/src/fog-db';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { RATE_LIMIT_WINDOW_MS } from '../common/src/rate-limit-config';
import { WORLD_SIZE } from '../common/src/world';
import { variants, type Variant } from './bench-mixed-api';
import { databaseStats, percentile } from './bench-support';
import type { Client } from './smoke-client';

export const scenarios = {
  sustained: { rounds: 30, intervalMs: 2000 },
  burst: { rounds: 40, intervalMs: 300 },
  smoke: { rounds: 2, intervalMs: 300 },
};
export type Scenario = keyof typeof scenarios;

const buckets = {
  window: Op.GET_WORLD_MAP,
  summary: Op.GET_WORLD_MAP,
  detail: Op.GET_TILE,
  tile: Op.GET_TILE,
  state: Op.GET_STATE,
} as const;
type Kind = keyof typeof buckets;
type Query = { kind: Kind; op: number; data?: Record<string, unknown>; points?: readonly Coord[] };
type Sample = {
  kind: Kind; ms: number; bytes: number; points: number; returned: number;
  wait?: number; limitedBy?: 'op' | 'total' | 'both';
};

export function plan(home: Coord, scenario: Scenario): Query[] {
  const dx = home.x < WORLD_SIZE / 2 ? 1 : -1;
  const dy = home.y < WORLD_SIZE / 2 ? 1 : -1;
  const points = Array.from({ length: 32 }, (_, i) => {
    const offset = Math.floor(i / 2);
    // 主城附近和分散远处各半，所有档位使用同样的去重坐标。
    const near = i % 2 === 0;
    return {
      x: home.x + dx * (near ? offset % 4 : 60 + 11 * offset),
      y: home.y + dy * (near ? Math.floor(offset / 4) : (offset * 7) % 19),
    };
  });
  const window = (size: number): Query => ({ kind: 'window', op: Op.GET_WORLD_MAP, data: { w: size, h: size } });
  const batch = (detail: boolean, n: number): Query => {
    const positions = points.slice(0, n);
    return { kind: detail ? 'detail' : 'summary', op: Op.GET_TILES, data: { detail, positions }, points: positions };
  };
  const tile = (point: Coord): Query => ({ kind: 'tile', op: Op.GET_TILE, data: { ...point }, points: [point] });
  const state: Query = { kind: 'state', op: Op.GET_STATE };
  const normal = [window(10), batch(false, 16), batch(true, 8), state,
    window(20), batch(false, 32), batch(true, 16), tile(home)];
  if (scenario === 'sustained') return normal;
  return [...normal, window(20), batch(false, 32), batch(true, 4), state,
    batch(false, 16), batch(true, 12), tile(home), state, batch(false, 32), state, state];
}

/** 校验真的走了对应业务查询，并返回客户端拿到的地块数。 */
export function returnedTiles(query: Query, frame: ResponseFrame, fog: boolean): number {
  assert.equal(frame.ok, true, `${query.kind}: ${frame.error?.code}`);
  if (query.kind === 'state') {
    assert(Array.isArray(frame.data?.cities) && frame.data.cities.length > 0);
    return 0;
  }
  if (query.kind === 'tile') {
    const tile = frame.data?.tile as Coord;
    assert.deepEqual({ x: tile?.x, y: tile?.y }, query.points?.[0]);
    return 1;
  }
  assert.equal(frame.data?.fogEnabled, fog);
  const tiles = frame.data?.tiles as Coord[];
  assert(Array.isArray(tiles));
  if (query.kind === 'window') {
    assert.equal(frame.data?.w, query.data?.w);
    assert.equal(frame.data?.h, query.data?.h);
  } else {
    const keys = new Set(query.points!.map(({ x, y }) => `${x},${y}`));
    assert(tiles.every(({ x, y }) => keys.delete(`${x},${y}`)), '批量返回了未请求或重复的地块');
    if (!fog) assert.equal(keys.size, 0);
  }
  return tiles.length;
}

async function sample(agent: Client, query: Query, variant: Variant, fog: boolean): Promise<Sample> {
  const start = performance.now();
  const frame = await agent.request(query.op, query.data);
  const ms = performance.now() - start;
  const quota = variants[variant];
  assert.equal(frame.rateLimit?.windowMs, RATE_LIMIT_WINDOW_MS);
  assert.equal(frame.rateLimit?.total.limit, quota.total);
  assert.equal(frame.rateLimit?.op?.limit, quota.perOp[buckets[query.kind]]);
  const points = query.points?.length ?? (query.kind === 'window' ? Number(query.data?.w) * Number(query.data?.h) : 0);
  const entry = { kind: query.kind, ms, bytes: Buffer.byteLength(JSON.stringify(frame)), points, returned: 0 };
  if (frame.ok) return { ...entry, returned: returnedTiles(query, frame, fog) };
  assert.equal(frame.error?.code, 'RATE_LIMITED', `${query.kind}: ${frame.error?.code}`);
  const limitedBy = frame.rateLimit?.limitedBy;
  const wait = Number(frame.data?.retryAfterMs);
  assert(limitedBy && wait > 0 && wait <= RATE_LIMIT_WINDOW_MS && wait % 100 === 0);
  return { ...entry, limitedBy, wait };
}

function summary(samples: Sample[]) {
  const accepted = samples.filter(row => row.limitedBy === undefined);
  const wait = samples.flatMap(row => row.wait === undefined ? [] : [row.wait]);
  return {
    attempts: samples.length, accepted: accepted.length, rejected: wait.length,
    rejectedPct: Number((100 * wait.length / samples.length).toFixed(2)),
    op: samples.filter(row => row.limitedBy === 'op').length,
    total: samples.filter(row => row.limitedBy === 'total').length,
    both: samples.filter(row => row.limitedBy === 'both').length,
    waitP50Ms: percentile(wait, .5), waitP95Ms: percentile(wait, .95), waitMaxMs: percentile(wait, 1),
    acceptedP95Ms: percentile(accepted.map(row => row.ms), .95),
    responseBytes: samples.reduce((sum, row) => sum + row.bytes, 0),
    attemptedPoints: samples.reduce((sum, row) => sum + row.points, 0),
    acceptedPoints: accepted.reduce((sum, row) => sum + row.points, 0),
    returnedTiles: accepted.reduce((sum, row) => sum + row.returned, 0),
  };
}

export async function measure(
  db: pg.Pool, traffic: { agent: Client; queries: Query[] }[], variant: Variant, fog: boolean, scenario: Scenario,
) {
  const { rounds, intervalMs } = scenarios[scenario];
  const before = await databaseStats(db);
  const start = performance.now();
  const lagMs: number[] = [];
  // 开环定时发出，保留前一轮未完成时的并发；失败及时记下，所有请求结束后再关 API。
  const waves = Array.from({ length: rounds }, async (_, round) => {
    await sleep(round * intervalMs);
    lagMs.push(performance.now() - start - round * intervalMs);
    return Promise.allSettled(traffic.flatMap(({ agent, queries }) => queries.map(query => sample(agent, query, variant, fog))));
  });
  const results = (await Promise.all(waves)).flat();
  const seconds = (performance.now() - start) / 1000;
  const after = await databaseStats(db);
  const samples = results.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  const kinds = Object.keys(buckets) as Kind[];
  const latency = summary(samples);
  const sql = {
    calls: after.calls - before.calls, execMs: Number((after.ms - before.ms).toFixed(1)),
    callsPerAccepted: latency.accepted === 0 ? null : +((after.calls - before.calls) / latency.accepted).toFixed(2),
    execMsPerAccepted: latency.accepted === 0 ? null : +((after.ms - before.ms) / latency.accepted).toFixed(2),
    sharedHit: after.hit - before.hit, sharedRead: after.read - before.read,
    sharedDirtied: after.dirty - before.dirty, walBytes: after.wal - before.wal,
  };
  console.log(JSON.stringify({
    type: 'mixed', variant, scenario, fog, accounts: traffic.length, rounds, intervalMs,
    seconds: +seconds.toFixed(2), sendLagP95Ms: percentile(lagMs, .95), sendLagMaxMs: percentile(lagMs, 1),
    overall: latency, byKind: Object.fromEntries(kinds.map(kind => [kind, summary(samples.filter(row => row.kind === kind))])), sql,
  }));
}
