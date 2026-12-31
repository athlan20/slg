import test from 'node:test';
import { captureConsole, silenceConsole, withEnv } from './diag-capture';
import { flushRequestStats } from '../api/src/request-stats';
import { requestTiming } from '../api/src/request-timing';
import assert from 'node:assert/strict';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { setMaintenanceCacheForTest } from '../api/src/maintenance-gate';
import { rateLimiter } from '../api/src/rate-limit';
import { rememberAgentSlot } from '../api/src/agent-quota';
import type { ConnInfo } from '../api/src/connections';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { RATE_LIMIT_QUOTAS } from '../common/src/rate-limit-config';

/**
 * AISLG-318：预填幕僚令额度缓存（幕僚令张数 0 = 基础额度），否则首条请求会起一次后台读库，
 * 本文件的假池不提供 accounts 查询，且并发用例按 pool.query 次数安排阻塞。
 */
const seedQuota = (accountId: string | null): void => {
  if (accountId) rememberAgentSlot(accountId, 0, null);
};

test('同一连接并发请求乱序完成，快照仍对应本次扣减，登录不计数', async () => {
  const frames: ResponseFrame[] = [];
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let queries = 0;
  const ctx = {
    pool: { async query() {
      if (++queries === 1) await blocked;
      return { rows: [] };
    } },
    registry: { send(_: ConnInfo, frame: ResponseFrame) { frames.push(frame); } },
  } as unknown as HandlerContext;
  const conn = { accountId: 'quota-events', role: 'agent', connectedAt: new Date() } as ConnInfo;
  seedQuota(conn.accountId);
  setMaintenanceCacheForTest(false);
  const request = (seq: number, op: number) => handleMessage(ctx, conn, JSON.stringify({ op, seq }));
  const first = request(1, Op.GET_EVENTS);
  await request(2, Op.GET_EVENTS);
  release();
  await first;
  await request(3, Op.LOGIN);
  const total = RATE_LIMIT_QUOTAS.agent.total;
  assert.deepEqual(frames.map(f => [f.seq, f.ok, f.rateLimit?.total.remaining]), [
    [2, true, total - 2], [1, true, total - 1], [3, false, undefined],
  ]);
  assert.deepEqual(frames[0].data, { events: [] });
  assert.equal(frames[0].rateLimit?.op, undefined);
});

test('多连接共享地图配额，业务失败仍计数，被拒保留等待时间和余额', async () => {
  const frames: ResponseFrame[] = [];
  const ctx = {
    pool: {},
    registry: { send(_: ConnInfo, frame: ResponseFrame) { frames.push(frame); } },
  } as unknown as HandlerContext;
  const conn = { accountId: 'quota-map', role: 'agent' } as ConnInfo;
  seedQuota(conn.accountId);
  const limit = RATE_LIMIT_QUOTAS.agent.perOp[Op.GET_WORLD_MAP];
  setMaintenanceCacheForTest(true);
  for (let seq = 0; seq <= limit; seq++) {
    await handleMessage(ctx, { ...conn }, JSON.stringify({ op: Op.GET_WORLD_MAP, seq }));
  }
  const last = frames[limit - 1];
  const denied = frames[limit];
  assert.equal(last.error?.code, 'MAINTENANCE');
  assert.equal(last.rateLimit?.op?.remaining, 0);
  assert.equal(last.rateLimit?.limitedBy, undefined);
  assert.equal(denied.error?.code, 'RATE_LIMITED');
  assert.equal(denied.rateLimit?.limitedBy, 'op');
  assert.equal(denied.rateLimit?.total.remaining, last.rateLimit?.total.remaining);
  assert.ok(Number(denied.data?.retryAfterMs) > 0);
});

test('Agent 地图统计排除网页、其他操作、登录前请求和关闭诊断期间的请求', async () => {
  const ctx = { pool: {}, registry: { send() {} } } as unknown as HandlerContext;
  const conn = { accountId: 'map-stats', role: 'agent' } as ConnInfo;
  seedQuota(conn.accountId);
  const map = JSON.stringify({ op: Op.GET_WORLD_MAP });
  setMaintenanceCacheForTest(true);
  const lines = await captureConsole(() => withEnv({ DIAG_LOG: '1' }, async () => {
    silenceConsole(() => flushRequestStats());
    await handleMessage(ctx, conn, map);
    await handleMessage(ctx, { ...conn, role: 'player' }, map);
    await handleMessage(ctx, { ...conn, accountId: null }, map);
    await handleMessage(ctx, conn, JSON.stringify({ op: Op.GET_TILE }));
    await withEnv({ DIAG_LOG: '0' }, () => handleMessage(ctx, conn, map));
    flushRequestStats();
  }));
  const row = lines.filter(line => line.includes('agent_map')).at(-1);
  assert.match(row ?? '', /allowed=1 op_only=0 total_only=0 both=0 /);
  const quotaLines = lines.filter(line => line.includes('ratelimit'));
  assert.equal(quotaLines.length, 3);
  assert.match(quotaLines[0], /role=agent group=map_window allowed=1 /);
  assert.match(quotaLines[1], /role=player group=map_window allowed=1 /);
  assert.match(quotaLines[2], /role=agent group=tile_detail allowed=1 /);
});

test('配额诊断按五组记录实际扣费，批量按 1:1 计费，拒绝零扣费', async () => {
  let frame: ResponseFrame | undefined;
  const ctx = {
    pool: {},
    registry: { send(_: ConnInfo, response: ResponseFrame) { frame = response; } },
  } as unknown as HandlerContext;
  const conn = { accountId: 'quota-groups-private', role: 'agent' } as ConnInfo;
  seedQuota(conn.accountId);
  const points = Array.from({ length: 32 }, (_, x) => ({ x, y: x }));
  const detail = { detail: true, positions: [points[0], points[1], points[0]] };
  const request = (op: Op, data?: object) => handleMessage(ctx, conn, JSON.stringify({ op, data }));
  const lines = await captureConsole(() => withEnv({ DIAG_LOG: '1' }, async () => {
    silenceConsole(() => flushRequestStats());
    setMaintenanceCacheForTest(true);
    await request(Op.GET_WORLD_MAP);
    await request(Op.GET_TILES, { positions: points });
    await request(Op.GET_TILE);
    await request(Op.GET_TILES, detail);
    await request(Op.GET_STATE);
    await request(Op.GET_EVENTS);
    setMaintenanceCacheForTest(false);
    await request(Op.GET_TILES, { detail: true, positions: [] });
    assert.equal(frame?.error?.code, 'INVALID_PARAMS');
    const left = frame?.rateLimit?.op?.remaining ?? 0;
    assert.equal(left, RATE_LIMIT_QUOTAS.agent.perOp[Op.GET_TILE] - 4);
    for (let i = 1; i < left; i++) rateLimiter.check(conn.accountId!, 'agent', Op.GET_TILE);
    await request(Op.GET_TILES, detail);
    assert.equal(frame?.error?.code, 'RATE_LIMITED');
    assert.equal(frame?.rateLimit?.op?.remaining, 1);
    assert.equal(flushRequestStats(), true);
    assert.equal(flushRequestStats(), false);
  }));
  const quota = lines.filter(line => line.includes('ratelimit'));
  assert.equal(quota.length, 5);
  assert.match(quota[0], /group=map_window allowed=1 rejected=0 total_units=1 op_units=1 /);
  assert.match(quota[1], /group=batch_summary allowed=1 rejected=0 total_units=32 op_units=32 /);
  assert.match(quota[2], /group=tile_detail allowed=1 rejected=0 total_units=1 op_units=1 /);
  assert.match(quota[3], /group=batch_detail allowed=2 rejected=1 total_units=3 op_units=3 op_only=1 total_only=0 both=0 /);
  assert.match(quota[4], /group=other allowed=2 rejected=0 total_units=2 op_units=1 /);
  assert.doesNotMatch(quota.join('\n'), /quota-groups-private/);
});

test('op×角色耗时聚合记录限流命中与退避（不记录账号）', async () => {
  requestTiming.drainRows();
  const frames: ResponseFrame[] = [];
  const ctx = {
    pool: {},
    registry: { send(_: ConnInfo, frame: ResponseFrame) { frames.push(frame); } },
  } as unknown as HandlerContext;
  const conn = { accountId: 'metrics-limit-private', role: 'agent' } as ConnInfo;
  seedQuota(conn.accountId);
  setMaintenanceCacheForTest(true);
  const limit = RATE_LIMIT_QUOTAS.agent.perOp[Op.GET_WORLD_MAP];
  for (let seq = 0; seq <= limit; seq++) {
    await handleMessage(ctx, { ...conn }, JSON.stringify({ op: Op.GET_WORLD_MAP, seq }));
  }
  setMaintenanceCacheForTest(false);
  const denied = frames.at(-1);
  assert.equal(denied?.error?.code, 'RATE_LIMITED');
  const lines = await captureConsole(() => {
    flushRequestStats();
  });
  const latency = lines.find((line) => line.includes('[req-stats] latency') && line.includes('op=30 role=agent')) ?? '';
  assert.match(latency, / n=201 ok=0 err=200 limited=1 /);
  assert.match(latency, / limit_op=1 limit_total=0 limit_both=0 limit_other=0 /);
  assert.match(latency, / backoff_le_1s=0 backoff_1_to_10s=0 backoff_gt_10s=1 backoff_unknown=0 backoff_max_ms=60000 /);
  assert.doesNotMatch(latency, /metrics-limit-private/);
});
