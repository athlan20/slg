import assert from 'node:assert/strict';
import test from 'node:test';
import { tilePositions } from '../common/src/batch-tiles';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { RATE_LIMIT_QUOTAS } from '../common/src/rate-limit-config';
import { RateLimiter } from '../api/src/rate-limit';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import type { ConnInfo } from '../api/src/connections';
import { setMaintenanceCacheForTest } from '../api/src/maintenance-gate';
import { rememberAgentSlot } from '../api/src/agent-quota';

const points = Array.from({ length: 32 }, (_, x) => ({ x, y: 999 - x }));

test('批量地图：上限按原始长度，顺序和扣费按不同坐标，包括世界边界', () => {
  assert.deepEqual(tilePositions(points), points);
  assert.deepEqual(tilePositions([points[3], points[0], points[3]]), [points[3], points[0]]);
  assert.equal(tilePositions(Array(33).fill(points[0])), null);
});

test('非法批次整体拒绝，不访问地块；共享限额，op 与 total 各扣 1 份', async () => {
  let response: ResponseFrame;
  const ctx = {
    pool: {},
    registry: { send(_: ConnInfo, frame: ResponseFrame) { response = frame; } },
  } as unknown as HandlerContext;
  const agent = { accountId: 'invalid-batch', role: 'agent' } as ConnInfo;
  rememberAgentSlot(agent.accountId!, 0, null);
  setMaintenanceCacheForTest(false);
  const inputs = [undefined, {}, [], [null], [points[0], { x: 0, y: 1000 }], [{ x: -1, y: 0 }],
    [{ x: 0, y: 1.5 }], [{ x: '1', y: 2 }], [{ x: 1 }], [...points, points[0]]];
  for (const [seq, positions] of inputs.entries()) {
    await handleMessage(ctx, agent, JSON.stringify({ op: Op.GET_TILES, seq, data: { positions } }));
    assert.equal(response!.error?.code, 'INVALID_PARAMS');
    assert.equal(response!.rateLimit?.op?.remaining, RATE_LIMIT_QUOTAS.agent.perOp[30] - seq - 1);
    assert.equal(response!.rateLimit?.total.remaining, RATE_LIMIT_QUOTAS.agent.total - seq - 1);
  }
});

test('摘要与详情严格 1:1（v178）：op 与 total 均按去重坐标数扣减，玩家与 Agent 一致', () => {
  for (const role of ['agent', 'player'] as const) {
    const quota = RATE_LIMIT_QUOTAS[role];
    const limiter = new RateLimiter();
    let leftMap = quota.perOp[30];
    let leftTile = quota.perOp[31];
    let total = quota.total;
    for (const n of [1, 2, 8, 9, 16, 17, 31, 32]) {
      const { rateLimit } = limiter.check('a', role, Op.GET_TILES, n, false);
      assert.equal(rateLimit.op?.limit, quota.perOp[30], `${role} ${n} 点应占地图队列`);
      assert.equal(rateLimit.op?.remaining, leftMap -= n, `${role} ${n} 点 op 应扣 ${n} 份`);
      assert.equal(rateLimit.total.remaining, total -= n, `${role} ${n} 点 total 应扣 ${n} 份`);
    }
    // 与 GET_WORLD_MAP 共用同一队列：接着查一次地图就少一份。
    assert.equal(limiter.check('a', role, Op.GET_WORLD_MAP).rateLimit.op?.remaining, leftMap -= 1);
    assert.equal(total -= 1, quota.total - 117);
    // 详情模式同样 op 与 total 均按去重坐标数 1:1 扣减 GET_TILE。
    const detail = limiter.check('a', role, Op.GET_TILES, 15, true).rateLimit;
    assert.equal(detail.op?.limit, quota.perOp[31]);
    assert.equal(detail.op?.remaining, leftTile -= 15);
    assert.equal(detail.total.remaining, total -= 15);
  }
});

test('摘要批次不足整批零扣费：按缺少的最后一份精确计算 retryAfterMs，同时触限取较长值', () => {
  let now = 0;
  const limiter = new RateLimiter(() => now);
  const mapLimit = RATE_LIMIT_QUOTAS.agent.perOp[30];
  // 先占满 GET_WORLD_MAP 队列，只留 5 份；32 点摘要需要 32 份，缺 27 份。
  for (let i = 0; i < mapLimit - 5; i++) {
    limiter.check('a', 'agent', Op.GET_WORLD_MAP);
    now += 100;
  }
  const attempt = () => limiter.check('a', 'agent', Op.GET_TILES, 32, false);
  const denied = attempt();
  assert.equal(denied.allowed, false);
  assert.equal(denied.opUnits, 0);
  assert.equal(denied.totalUnits, 0);
  assert.equal(denied.rateLimit.op?.remaining, 5);
  assert.equal(denied.rateLimit.limitedBy, 'op');
  // 第 27 笔在 2600ms，等到它过期才凑够 32 份。
  const expectedOpWait = 2600 + 60000 - now;
  assert.equal(denied.retryAfterMs, expectedOpWait);
  // 再让 total 也差 32 份（先留 10 份），且 total 首笔更晚，应取较长等待且 limitedBy='both'。
  const totalLeft = denied.rateLimit.total.remaining;
  for (let i = 0; i < totalLeft - 10; i++) {
    limiter.check('a', 'agent', Op.GET_EVENTS);
  }
  const bothDenied = attempt();
  assert.equal(bothDenied.allowed, false);
  assert.equal(bothDenied.rateLimit.limitedBy, 'both');
  assert.equal(bothDenied.rateLimit.op?.remaining, 5);
  assert.equal(bothDenied.rateLimit.total.remaining, 10);
  assert.equal(bothDenied.retryAfterMs, expectedOpWait);

  now += expectedOpWait - 1;
  assert.equal(attempt().allowed, false);
  now += 1;
  const recovered = attempt();
  assert.equal(recovered.allowed, true);
  assert.equal(recovered.opUnits, 32);
  assert.equal(recovered.totalUnits, 32);
  assert.equal(recovered.rateLimit.op?.remaining, 0);
});

test('摘要单由 total 触限：op 仍有余量，零扣费并精确计算 total 等待时间', () => {
  let now = 0;
  const limiter = new RateLimiter(() => now);
  const total = RATE_LIMIT_QUOTAS.player.total;
  for (let i = 0; i < total - 10; i++) {
    limiter.check('p', 'player', Op.GET_EVENTS);
    now += 10;
  }
  const denied = limiter.check('p', 'player', Op.GET_TILES, 20, false);
  assert.equal(denied.allowed, false);
  assert.equal(denied.rateLimit.limitedBy, 'total');
  assert.equal(denied.rateLimit.total.remaining, 10);
  assert.equal(denied.rateLimit.op?.remaining, RATE_LIMIT_QUOTAS.player.perOp[30]);
  // 缺 10 份，第 10 笔在 90ms
  assert.equal(denied.retryAfterMs, Math.ceil((90 + 60000 - now) / 100) * 100);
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
  const bothDenied = attempt();
  assert.equal(bothDenied.rateLimit.limitedBy, 'both');
  // total 也需要 16 份（缺 16 份），第 16 笔在 1500ms，比 op（缺 12 份，第 12 笔在 1100ms）更长。
  assert.equal(bothDenied.retryAfterMs, 1500 + 60000 - now);
  now += bothDenied.retryAfterMs - 1;
  assert.equal(attempt().allowed, false);
  now++;
  const recovered = attempt();
  assert.equal(recovered.allowed, true);
  assert.equal(recovered.rateLimit.op?.remaining, 4);
  assert.equal(recovered.rateLimit.total.remaining, 0);
});

test('批量详情按原始长度限 16 格，严格校验开关，op 与 total 均按去重数扣减', () => {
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
  assert.equal(rateLimit.total.remaining, quota.total - 15);
  assert.equal(limiter.check('a', 'player', Op.GET_WORLD_MAP).rateLimit.op?.remaining, quota.perOp[30] - 1);
  assert.equal(limiter.check('a', 'player', Op.GET_TILE).rateLimit.op?.remaining, quota.perOp[31] - 16);
  for (let i = 0; i < quota.perOp[31] - 17; i++) limiter.check('a', 'player', Op.GET_TILE);
  assert.equal(batch().allowed, false);
  assert.equal(batch().rateLimit.op?.remaining, 1);
});

test('handleMessage 集成：GET_TILES 摘要去重按实际点数同时扣 op 与 total，维护态仍计费', async () => {
  const frames: ResponseFrame[] = [];
  const ctx = {
    pool: {},
    registry: { send(_: ConnInfo, frame: ResponseFrame) { frames.push(frame); } },
  } as unknown as HandlerContext;
  const conn = { accountId: 'tiles-dedup-rl', role: 'player' } as ConnInfo;
  setMaintenanceCacheForTest(true);
  await handleMessage(
    ctx,
    conn,
    JSON.stringify({ op: Op.GET_TILES, seq: 1, data: { detail: false, positions: [points[0], points[1], points[2], points[0]] } }),
  );
  const res = frames.at(-1)!;
  assert.equal(res.error?.code, 'MAINTENANCE');
  assert.equal(res.rateLimit?.op?.remaining, RATE_LIMIT_QUOTAS.player.perOp[30] - 3);
  assert.equal(res.rateLimit?.total.remaining, RATE_LIMIT_QUOTAS.player.total - 3);
  setMaintenanceCacheForTest(false);
});
