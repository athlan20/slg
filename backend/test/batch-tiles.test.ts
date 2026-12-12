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

test('摘要整批一份（v139）：1～32 点、重复点都只扣 1 份地图额度，每批总量一次', () => {
  for (const role of ['agent', 'player'] as const) {
    const quota = RATE_LIMIT_QUOTAS[role];
    const limiter = new RateLimiter();
    let left = quota.perOp[30];
    let total = quota.total;
    for (const n of [1, 2, 8, 9, 16, 17, 31, 32]) {
      const { rateLimit } = limiter.check('a', role, Op.GET_TILES, n);
      assert.equal(rateLimit.op?.limit, quota.perOp[30], `${role} ${n} 点应占地图队列`);
      assert.equal(rateLimit.op?.remaining, left -= 1, `${role} ${n} 点应只扣 1 份`);
      assert.equal(rateLimit.total.remaining, --total, `${role} ${n} 点每批只计 1 次总量`);
    }
    // 与 GET_WORLD_MAP 共用同一队列：接着查一次地图就少一份。
    assert.equal(limiter.check('a', role, Op.GET_WORLD_MAP).rateLimit.op?.remaining, left - 1);
    // 详情模式仍是逐格扣 GET_TILE。
    const detail = limiter.check('a', role, Op.GET_TILES, 15, true).rateLimit;
    assert.equal(detail.op?.limit, quota.perOp[31]);
    assert.equal(detail.op?.remaining, quota.perOp[31] - 15);
    assert.equal(detail.total.remaining, total - 2);
  }
});

test('摘要只要 1 份地图额度即可放行整批，余额为 0 时按最早一笔恢复', () => {
  let now = 0;
  const limiter = new RateLimiter(() => now);
  const limit = RATE_LIMIT_QUOTAS.agent.perOp[30];
  for (let i = 0; i < limit - 1; i++) {
    limiter.check('a', 'agent', Op.GET_WORLD_MAP);
    now += 100;
  }
  const last = limiter.check('a', 'agent', Op.GET_TILES, 32);
  assert.equal(last.allowed, true, '剩 1 份时 32 点摘要仍可放行');
  assert.equal(last.rateLimit.op?.remaining, 0);
  const denied = limiter.check('a', 'agent', Op.GET_TILES, 32);
  assert.equal(denied.allowed, false);
  assert.equal(denied.rateLimit.op?.remaining, 0);
  assert.equal(denied.rateLimit.limitedBy, 'op');
  assert.equal(denied.retryAfterMs, 60000 - now);
  now += denied.retryAfterMs;
  assert.equal(limiter.check('a', 'agent', Op.GET_TILES, 32).allowed, true);
});

test('详情批次不足整批零扣费：等缺少的那几笔过期，单项与总量同时触限取较长等待', () => {
  let now = 0;
  const limiter = new RateLimiter(() => now);
  const limit = RATE_LIMIT_QUOTAS.agent.perOp[31];
  // 先占满 GET_TILE 队列，只留 4 份；16 点详情需要 16 份，缺 12 份。
  for (let i = 0; i < limit - 4; i++) {
    limiter.check('a', 'agent', Op.GET_TILE);
    now += 100;
  }
  const attempt = () => limiter.check('a', 'agent', Op.GET_TILES, 16, true);
  const denied = attempt();
  assert.equal(denied.allowed, false);
  assert.equal(denied.rateLimit.op?.remaining, 4);
  assert.equal(denied.rateLimit.op?.nextRefillInMs, 60000 - now);
  // 第 12 笔在 1100ms，等到它过期才凑够 16 份。
  assert.equal(denied.retryAfterMs, 1100 + 60000 - now);
  assert.equal(denied.rateLimit.limitedBy, 'op');
  for (let i = 0; i < denied.rateLimit.total.remaining; i++) limiter.check('a', 'agent', Op.GET_EVENTS);
  assert.equal(attempt().rateLimit.limitedBy, 'both');
  assert.equal(attempt().retryAfterMs, denied.retryAfterMs);
  now += denied.retryAfterMs - 1;
  assert.equal(attempt().allowed, false);
  now++;
  const recovered = attempt();
  assert.equal(recovered.allowed, true);
  assert.equal(recovered.rateLimit.op?.remaining, 0);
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
