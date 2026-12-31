// AISLG-393 单元测试：BATCH_MARCH 参数校验、坐标排序、限流 1:1 扣减与 perf trace 映射。

import test from 'node:test';
import assert from 'node:assert/strict';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { MAX_BATCH_MARCH_ITEMS, parseBatchMarchItems } from '../common/src/batch-march';
import { sortUniqueCoords } from '../api/src/batch-march-preload';
import { RateLimiter, rateLimiter } from '../api/src/rate-limit';
import { RATE_LIMIT_QUOTAS, RATE_LIMIT_WINDOW_MS } from '../common/src/rate-limit-config';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { setMaintenanceCacheForTest } from '../api/src/maintenance-gate';
import { rememberAgentSlot } from '../api/src/agent-quota';
import type { ConnInfo } from '../api/src/connections';
import { buffer } from '../common/src/perf';
import { withEnv } from './diag-capture';

const HERO_UUID = '11111111-2222-3333-4444-555555555555';

test('parseBatchMarchItems 接受 1..10 队合法 PvE 请求并规范化', () => {
  const one = parseBatchMarchItems({
    marches: [{ x: 10, y: 20, troops: { militia: 15, archer: 0 } }],
  });
  assert.deepEqual(one, [
    { x: 10, y: 20, troops: { militia: 15, archer: 0 }, task: 'plunder', heroId: null },
  ]);

  const ten = parseBatchMarchItems({
    marches: Array.from({ length: MAX_BATCH_MARCH_ITEMS }, (_, i) => ({
      x: i,
      y: i + 1,
      troops: { militia: 10 },
      task: i % 2 === 0 ? 'plunder' : 'occupy',
      heroId: i === 0 ? HERO_UUID.toUpperCase() : undefined,
    })),
  });
  assert.equal(ten?.length, 10);
  assert.equal(ten?.[0].heroId, HERO_UUID);
  assert.equal(ten?.[1].task, 'occupy');
  assert.equal(ten?.[2].heroId, null);
});

test('parseBatchMarchItems 拒绝 0 队、11 队、cargo/targetId、非法 task/坐标/兵力/武将', () => {
  assert.equal(parseBatchMarchItems(undefined), null);
  assert.equal(parseBatchMarchItems({}), null);
  assert.equal(parseBatchMarchItems({ marches: [] }), null);
  assert.equal(
    parseBatchMarchItems({
      marches: Array.from({ length: 11 }, (_, i) => ({ x: i, y: 0, troops: { militia: 1 } })),
    }),
    null,
  );
  // 不支持的参数
  assert.equal(parseBatchMarchItems({ marches: [{ x: 1, y: 1, troops: { militia: 1 }, cargo: {} }] }), null);
  assert.equal(parseBatchMarchItems({ marches: [{ x: 1, y: 1, troops: { militia: 1 }, cargo: { food: 1 } }] }), null);
  assert.equal(parseBatchMarchItems({ marches: [{ x: 1, y: 1, troops: { militia: 1 }, targetId: HERO_UUID }] }), null);
  assert.equal(parseBatchMarchItems({ marches: [{ x: 1, y: 1, troops: { militia: 1 }, task: 'transport' }] }), null);
  assert.equal(parseBatchMarchItems({ marches: [{ x: 1, y: 1, troops: { militia: 1 }, task: 'assist' }] }), null);
  assert.equal(parseBatchMarchItems({ marches: [{ x: 1, y: 1, troops: { militia: 1 }, task: 'raid' }] }), null);
  // 非法坐标、兵力、武将
  assert.equal(parseBatchMarchItems({ marches: [{ x: 1.5, y: 1, troops: { militia: 1 } }] }), null);
  assert.equal(parseBatchMarchItems({ marches: [{ x: '1', y: 1, troops: { militia: 1 } }] }), null);
  assert.equal(parseBatchMarchItems({ marches: [{ x: 1, y: 1, troops: {} }] }), null);
  assert.equal(parseBatchMarchItems({ marches: [{ x: 1, y: 1, troops: { militia: 0 } }] }), null);
  assert.equal(parseBatchMarchItems({ marches: [{ x: 1, y: 1, troops: { militia: -1 } }] }), null);
  assert.equal(parseBatchMarchItems({ marches: [{ x: 1, y: 1, troops: { militia: 1.5 } }] }), null);
  assert.equal(parseBatchMarchItems({ marches: [{ x: 1, y: 1, troops: { dragon: 1 } }] }), null);
  assert.equal(parseBatchMarchItems({ marches: [{ x: 1, y: 1, troops: { militia: 1 }, heroId: 'bad-id' }] }), null);
  assert.equal(parseBatchMarchItems({ marches: [null] }), null);
  // 混合批中只要有一项非法，整批拒绝
  assert.equal(
    parseBatchMarchItems({
      marches: [
        { x: 1, y: 1, troops: { militia: 1 } },
        { x: 2, y: 2, troops: { militia: 1 }, task: 'transport' },
      ],
    }),
    null,
  );
});

test('sortUniqueCoords 去重并按 (x, y) 字典序升序排列', () => {
  assert.deepEqual(
    sortUniqueCoords([
      { x: 5, y: 3 },
      { x: 2, y: 9 },
      { x: 5, y: 1 },
      { x: 2, y: 9 },
      { x: 2, y: 1 },
    ]),
    [
      { x: 2, y: 1 },
      { x: 2, y: 9 },
      { x: 5, y: 1 },
      { x: 5, y: 3 },
    ],
  );
});

test('RateLimiter 对 BATCH_MARCH 1:1 扣减 total，不足时拒绝且零扣费', () => {
  let now = 1_000_000;
  const limiter = new RateLimiter(() => now);
  const quota = { perOp: {}, total: 15 };

  // 第 1 批 10 队：精确扣 10 份，剩 5
  const d1 = limiter.check('acc-1', 'agent', Op.BATCH_MARCH, 10, false, quota);
  assert.equal(d1.allowed, true);
  assert.equal(d1.rateLimit.total.remaining, 5);
  assert.equal(d1.rateLimit.op, undefined);

  // 第 2 批 6 队：余额仅 5，触发 RATE_LIMITED 且零扣费
  now += 5_000;
  const d2 = limiter.check('acc-1', 'agent', Op.BATCH_MARCH, 6, false, quota);
  assert.equal(d2.allowed, false);
  assert.equal(d2.rateLimit.limitedBy, 'total');
  assert.equal(d2.rateLimit.total.remaining, 5);
  assert.equal(d2.retryAfterMs, RATE_LIMIT_WINDOW_MS - 5_000);

  // 第 3 批 5 队：恰好用完余额，剩 0
  const d3 = limiter.check('acc-1', 'agent', Op.BATCH_MARCH, 5, false, quota);
  assert.equal(d3.allowed, true);
  assert.equal(d3.rateLimit.total.remaining, 0);

  // 极端情况：单批大于配额上限时 retryAfterMs 为有限值而非 NaN
  const dTiny = limiter.check('acc-tiny', 'agent', Op.BATCH_MARCH, 10, false, { perOp: {}, total: 5 });
  assert.equal(dTiny.allowed, false);
  assert.equal(Number.isFinite(dTiny.retryAfterMs), true);
  assert.equal(dTiny.retryAfterMs, RATE_LIMIT_WINDOW_MS);
});

test('handleMessage 对 BATCH_MARCH 按队数扣 total、非法参数扣 1、拒绝零扣费并写入 batch_march perf trace', async () => {
  const frames: ResponseFrame[] = [];
  const ctx = {
    pool: {},
    registry: { send(_: ConnInfo, frame: ResponseFrame) { frames.push(frame); } },
  } as unknown as HandlerContext;
  const conn = { accountId: 'bm-rl-acc', role: 'agent', connectedAt: new Date() } as ConnInfo;
  rememberAgentSlot(conn.accountId!, 0, null);
  setMaintenanceCacheForTest(true);
  buffer.drain();

  const totalLimit = RATE_LIMIT_QUOTAS.agent.total;
  const marches10 = Array.from({ length: 10 }, (_, i) => ({ x: i, y: 1, troops: { militia: 1 } }));

  await withEnv({ DIAG_LOG: '1' }, async () => {
    // 10 队合法参数 → 扣 10 份 total（维护态返回 MAINTENANCE 仍计费）
    await handleMessage(ctx, conn, JSON.stringify({ op: Op.BATCH_MARCH, seq: 1, data: { marches: marches10 } }));
    assert.equal(frames.at(-1)?.error?.code, 'MAINTENANCE');
    assert.equal(frames.at(-1)?.rateLimit?.total.remaining, totalLimit - 10);

    // 非法参数（0 队）→ 扣 1 份 total
    setMaintenanceCacheForTest(false);
    await handleMessage(ctx, conn, JSON.stringify({ op: Op.BATCH_MARCH, seq: 2, data: { marches: [] } }));
    assert.equal(frames.at(-1)?.error?.code, 'INVALID_PARAMS');
    assert.equal(frames.at(-1)?.rateLimit?.total.remaining, totalLimit - 11);

    // 消耗到剩 9 份，再发 10 队 → RATE_LIMITED 且零扣费
    const need = totalLimit - 11 - 9;
    for (let i = 0; i < need; i++) rateLimiter.check(conn.accountId!, 'agent', Op.GET_EVENTS);
    await handleMessage(ctx, conn, JSON.stringify({ op: Op.BATCH_MARCH, seq: 3, data: { marches: marches10 } }));
    assert.equal(frames.at(-1)?.error?.code, 'RATE_LIMITED');
    assert.equal(frames.at(-1)?.rateLimit?.limitedBy, 'total');
    assert.equal(frames.at(-1)?.rateLimit?.total.remaining, 9);
    assert.ok(Number(frames.at(-1)?.data?.retryAfterMs) > 0);
  });

  const rows = buffer.drain();
  assert.ok(rows.some((r) => r.op === 'batch_march' && r.outcome === 'limited'));
  assert.ok(rows.some((r) => r.op === 'batch_march' && r.outcome === 'error'));
});
