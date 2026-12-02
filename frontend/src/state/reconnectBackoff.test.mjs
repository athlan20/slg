// 重连退避（AISLG-283）：间隔序列、上限、放弃、稳定判定、重试重置。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_RECONNECT_FAILURES,
  ReconnectBackoff,
  STABLE_CONNECTION_MS,
  reconnectDelayMs,
} from './reconnectBackoff.ts';

test('间隔 3/6/12/24/48 秒，之后封顶 60 秒', () => {
  const got = [0, 1, 2, 3, 4, 5, 6, 9, 50].map(reconnectDelayMs);
  assert.deepEqual(got, [3000, 6000, 12000, 24000, 48000, 60000, 60000, 60000, 60000]);
});

test('连续失败 10 次后放弃，之前一直等待', () => {
  const b = new ReconnectBackoff();
  for (let i = 0; i < MAX_RECONNECT_FAILURES; i += 1) {
    assert.equal(b.plan().kind, 'wait');
    b.attemptFailed();
  }
  assert.equal(b.plan().kind, 'giveUp');
});

test('点重试后重新计数', () => {
  const b = new ReconnectBackoff();
  for (let i = 0; i < MAX_RECONNECT_FAILURES; i += 1) b.attemptFailed();
  b.reset();
  assert.deepEqual(b.plan(), { kind: 'wait', delayMs: 3000 });
});

test('登录成功后稳定连接再断开才清零', () => {
  const b = new ReconnectBackoff();
  b.attemptFailed();
  b.attemptFailed();
  b.loginSucceeded(1000);
  b.connectionClosed(1000 + STABLE_CONNECTION_MS);
  assert.equal(b.failureCount, 0);
});

test('连上马上断算一次失败，不清零', () => {
  const b = new ReconnectBackoff();
  b.attemptFailed();
  b.loginSucceeded(1000);
  b.connectionClosed(1000 + 2000);
  assert.equal(b.failureCount, 2);
  assert.deepEqual(b.plan(), { kind: 'wait', delayMs: 12000 });
});

test('立即重试要与上次尝试间隔足够', () => {
  const b = new ReconnectBackoff();
  assert.equal(b.canNudge(0), true);
  b.attemptStarted(10_000);
  assert.equal(b.canNudge(12_000), false);
  assert.equal(b.canNudge(15_000), true);
});
