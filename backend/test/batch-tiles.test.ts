import assert from 'node:assert/strict';
import test from 'node:test';
import { tilePositions } from '../common/src/batch-tiles';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { RATE_LIMIT_QUOTAS } from '../common/src/rate-limit-config';
import { RateLimiter } from '../api/src/rate-limit';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import type { ConnInfo } from '../api/src/connections';
import { setMaintenanceCacheForTest } from '../api/src/maintenance-gate';

const points = Array.from({ length: 32 }, (_, x) => ({ x, y: 999 - x }));

test('批量地图：上限按原始长度，顺序和扣费按不同坐标，包括世界边界', () => {
  assert.deepEqual(tilePositions(points), points);
  assert.deepEqual(tilePositions([points[3], points[0], points[3]]), [points[3], points[0]]);
  assert.equal(tilePositions(Array(33).fill(points[0])), null);
});

test('非法批次整体拒绝，不访问地块；共享限额，不因无效调用免计费', async () => {
  let response: ResponseFrame;
  const ctx = {
    pool: {},
    registry: { send(_: ConnInfo, frame: ResponseFrame) { response = frame; } },
  } as unknown as HandlerContext;
  const agent = { accountId: 'invalid-batch', role: 'agent' } as ConnInfo;
  setMaintenanceCacheForTest(false);
  const inputs = [undefined, {}, [], [null], [points[0], { x: 0, y: 1000 }], [{ x: -1, y: 0 }],
    [{ x: 0, y: 1.5 }], [{ x: '1', y: 2 }], [{ x: 1 }], [...points, points[0]]];
  for (const [seq, positions] of inputs.entries()) {
    await handleMessage(ctx, agent, JSON.stringify({ op: Op.GET_TILES, seq, data: { positions } }));
    assert.equal(response!.error?.code, 'INVALID_PARAMS');
    assert.equal(response!.rateLimit?.op?.remaining, RATE_LIMIT_QUOTAS.agent.perOp[30] - seq - 1);
  }
});

test('批量计费：第 9 点开始占第二份，32 点占四份，总量始终只扣一次', () => {
  const limiter = new RateLimiter();
  for (const role of ['agent', 'player'] as const) {
    const quota = RATE_LIMIT_QUOTAS[role];
    let left = quota.perOp[30];
    let total = quota.total;
    for (const [n, cost] of [[1, 1], [8, 1], [9, 2], [17, 3], [32, 4]]) {
      const { rateLimit } = limiter.check('a', role, Op.GET_TILES, n);
      assert.equal(rateLimit.op?.remaining, left -= cost);
      assert.equal(rateLimit.total.remaining, --total);
    }
    assert.equal(limiter.check('a', role, Op.GET_WORLD_MAP).rateLimit.op?.remaining, left - 1);
    assert.equal(limiter.check('a', role, Op.GET_TILE).rateLimit.op?.remaining, quota.perOp[31] - 1);
  }
});

test('不足整批不扣费，等缺少的最后一份到期，同时触限时取较长等待', () => {
  let now = 0;
  const limiter = new RateLimiter(() => now);
  const limit = RATE_LIMIT_QUOTAS.agent.perOp[30];
  for (let i = 0; i < limit - 1; i++) {
    limiter.check('a', 'agent', Op.GET_WORLD_MAP);
    now += 100;
  }
  const attempt = () => limiter.check('a', 'agent', Op.GET_TILES, 32);
  const denied = attempt();
  assert.equal(denied.rateLimit.op?.remaining, 1);
  assert.equal(denied.rateLimit.op?.nextRefillInMs, 60000 - now);
  assert.equal(denied.retryAfterMs, 60200 - now);
  assert.equal(denied.rateLimit.limitedBy, 'op');
  for (let i = 0; i < denied.rateLimit.total.remaining; i++) limiter.check('a', 'agent', Op.GET_EVENTS);
  assert.equal(attempt().rateLimit.limitedBy, 'both');
  assert.equal(attempt().retryAfterMs, denied.retryAfterMs);
  now = 60199;
  assert.equal(attempt().allowed, false);
  now++;
  assert.equal(attempt().rateLimit.op?.remaining, 0);
  assert.equal(limiter.check('a', 'agent', Op.GET_WORLD_MAP).allowed, false);
});

test('批量详情按原始长度限 16 格，严格校验开关，按去重数占单格额度', () => {
  assert.equal(tilePositions(points, false)?.length, 32);
  assert.equal(tilePositions(Array(17).fill(points[0]), true), null);
  assert.equal(tilePositions([points[0]], 'true'), null);
  assert.equal(tilePositions([points[0]], null), null);
  const unique = tilePositions([...points.slice(0, 15), points[0]], true);
  assert.equal(unique?.length, 15);
  const limiter = new RateLimiter();
  const quota = RATE_LIMIT_QUOTAS.player;
  const batch = () => limiter.check('a', 'player', Op.GET_TILES, unique?.length, true);
  const { rateLimit } = batch();
  assert.equal(rateLimit.op?.remaining, quota.perOp[31] - 15);
  assert.equal(rateLimit.total.remaining, quota.total - 1);
  assert.equal(limiter.check('a', 'player', Op.GET_WORLD_MAP).rateLimit.op?.remaining, quota.perOp[30] - 1);
  assert.equal(limiter.check('a', 'player', Op.GET_TILE).rateLimit.op?.remaining, quota.perOp[31] - 16);
  for (let i = 0; i < quota.perOp[31] - 17; i++) limiter.check('a', 'player', Op.GET_TILE);
  assert.equal(batch().allowed, false);
  assert.equal(batch().rateLimit.op?.remaining, 1);
});
