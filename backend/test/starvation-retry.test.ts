// AISLG-376：断粮检查失败重试状态机的单元测试（无数据库，全部用可控时钟）。
// 失败分类矩阵、递增退避与封顶、未知错误退回常规间隔、重试成功清状态、
// 窗口指标累计与到期重置、换季 reset。数据库路径的集成验证见 starvation-retry-db.test.ts。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FALLBACK_RECHECK_MS,
  RETRY_BASE_MS,
  RETRY_CEILING_MS,
  RETRY_MAX,
  WINDOW_MS,
  StarvationRetryTracker,
  classifyStarvationError,
} from '../worker/src/starvation-retry';

test('失败分类：按 SQLSTATE 区分锁超时 / 死锁 / 序列化失败 / 其他', () => {
  assert.equal(classifyStarvationError({ code: '55P03' }), 'lock_timeout');
  assert.equal(classifyStarvationError({ code: '40P01' }), 'deadlock');
  assert.equal(classifyStarvationError({ code: '40001' }), 'serialization');
  assert.equal(classifyStarvationError({ code: 'P0001' }), 'other');
  assert.equal(classifyStarvationError({ code: '57014' }), 'other');
  assert.equal(classifyStarvationError(new Error('boom')), 'other');
  assert.equal(classifyStarvationError(null), 'other');
  assert.equal(classifyStarvationError(undefined), 'other');
});

test('暂时性失败：延后从基础值指数翻倍封顶，超过上限后退回常规复查间隔', () => {
  const tracker = new StarvationRetryTracker();
  let now = 1_000;
  const delays: number[] = [];
  for (let i = 1; i <= RETRY_MAX; i++) {
    const outcome = tracker.onFailure('c1', 'lock_timeout', now);
    assert.equal(outcome.attempts, i);
    assert.equal(outcome.exhausted, false);
    assert.equal(outcome.retryAtMs, now + outcome.retryInMs);
    delays.push(outcome.retryInMs);
    now = outcome.retryAtMs;
  }
  assert.deepEqual(delays, [20_000, 40_000, 80_000, 160_000, 320_000]);
  assert.equal(delays[RETRY_MAX - 1], RETRY_CEILING_MS);

  // 第 RETRY_MAX + 1 次失败：耗尽，退回常规复查上限
  const exhausted = tracker.onFailure('c1', 'deadlock', now);
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.retryInMs, FALLBACK_RECHECK_MS);
  assert.equal(exhausted.retryAtMs, now + FALLBACK_RECHECK_MS);
  // 之后每次失败都保持常规间隔，不再递增
  const later = tracker.onFailure('c1', 'deadlock', now + FALLBACK_RECHECK_MS);
  assert.equal(later.retryInMs, FALLBACK_RECHECK_MS);
  assert.equal(later.exhausted, true);
});

test('未知错误：不做递增重试，直接按常规复查间隔延后', () => {
  const tracker = new StarvationRetryTracker();
  const first = tracker.onFailure('c2', 'other', 5_000);
  assert.equal(first.retryInMs, FALLBACK_RECHECK_MS);
  assert.equal(first.exhausted, false);
  const second = tracker.onFailure('c2', 'other', first.retryAtMs);
  assert.equal(second.retryInMs, FALLBACK_RECHECK_MS);
  assert.equal(second.attempts, 2);
});

test('检查成功：清空失败状态并记一次重试成功，之后失败从第 1 次重新计数', () => {
  const tracker = new StarvationRetryTracker();
  tracker.trackChecked(0);
  tracker.onFailure('c3', 'serialization', 0);
  tracker.trackChecked(20_000);
  tracker.onFailure('c3', 'serialization', 20_000);
  tracker.trackChecked(60_000);
  assert.equal(tracker.onSuccess('c3'), 2);
  assert.equal(tracker.onSuccess('c3'), null);
  assert.equal(tracker.attemptsOf('c3'), null);
  // 成功后再次失败：新周期从 1 次起，退避回到基础值
  const again = tracker.onFailure('c3', 'serialization', 90_000);
  assert.equal(again.attempts, 1);
  assert.equal(again.retryInMs, RETRY_BASE_MS);
});

test('窗口指标：检查数、分类失败、重试成功、耗尽数与最老等待，到期输出并重置', () => {
  const tracker = new StarvationRetryTracker();
  tracker.trackChecked(0);
  tracker.onFailure('a', 'lock_timeout', 0);
  tracker.trackChecked(0);
  tracker.onFailure('b', 'other', 0);
  tracker.trackOldestPending(1_200);
  tracker.trackOldestPending(800);
  tracker.trackChecked(40_000);
  tracker.onFailure('a', 'lock_timeout', 40_000);
  tracker.trackChecked(80_000);
  tracker.onSuccess('a');
  const before = tracker.windowReport(60_000);
  assert.equal(before.startedAt, 0);
  assert.equal(before.checked, 4);
  assert.deepEqual(before.failed, { lock_timeout: 2, deadlock: 0, serialization: 0, other: 1 });
  assert.equal(before.retryOk, 1);
  assert.equal(before.retryExhausted, 0);
  assert.equal(before.oldestPendingMs, 1_200);

  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => { lines.push(line); };
  try {
    const after = tracker.windowReport(0 + WINDOW_MS);
    assert.notEqual(after.startedAt, 0);
    assert.equal(after.checked, 0);
    assert.deepEqual(after.failed, { lock_timeout: 0, deadlock: 0, serialization: 0, other: 0 });
  } finally {
    console.log = original;
  }
  const windowLines = lines.filter(line => line.includes('[starvation] window '));
  assert.equal(windowLines.length, 1);
  assert.ok(windowLines[0].includes('window checked=4 failed=3 rate=75.00%'), windowLines[0]);
  assert.ok(windowLines[0].includes('lock_timeout=2 deadlock=0 serialization=0 other=1 retry_ok=1'), windowLines[0]);
  assert.ok(windowLines[0].includes('oldest_pending_ms=1200'), windowLines[0]);
});

test('reset（换季）：清空退避状态与窗口指标', () => {
  const tracker = new StarvationRetryTracker();
  tracker.trackChecked(0);
  tracker.onFailure('c4', 'lock_timeout', 0);
  tracker.onFailure('c4', 'lock_timeout', 20_000);
  assert.equal(tracker.attemptsOf('c4'), 2);
  tracker.reset();
  assert.equal(tracker.attemptsOf('c4'), null);
  const fresh = tracker.windowReport(1_000);
  assert.equal(fresh.startedAt, 1_000);
  assert.equal(fresh.checked, 0);
  assert.equal(fresh.retryOk, 0);
  // 换季后失败重新从第 1 次计数、退避回到基础值
  const outcome = tracker.onFailure('c4', 'lock_timeout', 1_000);
  assert.equal(outcome.attempts, 1);
  assert.equal(outcome.retryInMs, RETRY_BASE_MS);
});
