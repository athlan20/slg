import assert from 'node:assert/strict';
import test from 'node:test';
import { collectArtisanOrderTargets, previewArtisanOrder } from './artisanOrderConfirm.ts';

test('previewArtisanOrder：剩余 50 分钟 → 20 分钟；剩余 10 分钟 → 立即完成并顺延 20 分钟', () => {
  const now = Date.parse('2026-12-27T00:00:00.000Z');
  const fifty = previewArtisanOrder({ dueAt: new Date(now + 50 * 60_000).toISOString() }, now);
  assert.deepEqual(fifty, {
    remainingBeforeMs: 50 * 60_000,
    remainingAfterMs: 20 * 60_000,
    completes: false,
    spilloverMs: 0,
  });
  const ten = previewArtisanOrder({ dueAt: new Date(now + 10 * 60_000).toISOString() }, now);
  assert.deepEqual(ten, {
    remainingBeforeMs: 10 * 60_000,
    remainingAfterMs: 0,
    completes: true,
    spilloverMs: 20 * 60_000,
  });
});

test('collectArtisanOrderTargets：只把四种资源建筑 / 官府的在建条目标记可用，城墙与排队不可用', () => {
  const city = {
    id: 'c1', name: '主城', isMain: true,
    queue: [
      { id: 'b1', kind: 'farm', level: 1, toLevel: null, status: 'building', dueAt: '2026-12-27T01:00:00.000Z', startedAt: '2026-12-27T00:00:00.000Z' },
      { id: 'b2', kind: 'wall', level: 2, toLevel: null, status: 'building', dueAt: '2026-12-27T01:00:00.000Z', startedAt: '2026-12-27T00:00:00.000Z' },
      { id: 'b3', kind: 'government', level: 3, toLevel: 5, status: 'queued', dueAt: null, startedAt: '2026-12-27T00:00:00.000Z' },
    ],
  };
  const targets = collectArtisanOrderTargets([city]);
  assert.equal(targets.length, 3);
  assert.equal(targets[0].kindAllowed && targets[0].active, true);
  assert.equal(targets[1].kindAllowed, false, '城墙不支持');
  assert.equal(targets[2].kindAllowed, true);
  assert.equal(targets[2].active, false, '排队中不可用');
});
