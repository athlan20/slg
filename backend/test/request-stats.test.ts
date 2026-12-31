// 请求计数诊断（AISLG-282）：累加、取前 N、清零、anon、DIAG_LOG=0。

import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestStats, flushRequestStats, recordRequest, startRequestStatsReporter } from '../api/src/request-stats';
import { requestTiming } from '../api/src/request-timing';
import { Op } from '../common/src/protocol';
import { captureConsole, withEnv } from './diag-capture';

test('RequestStats：按 op 与账号累加，未登录记 anon，未知 op 归 0，取前 N 后清零', () => {
  const s = new RequestStats();
  for (let i = 0; i < 5; i += 1) s.record(Op.GET_STATE, 'a1');
  for (let i = 0; i < 3; i += 1) s.record(Op.BUILD, 'a2');
  s.record(Op.LOGIN, null);
  s.record(999, 'a1');
  const out = s.drain(2);
  assert.ok(out);
  assert.equal(out.total, 10);
  assert.equal(out.ops, '10=5 21=3');
  assert.equal(out.accounts, 'a1=6 a2=3');
  assert.equal(s.drain(), null);
  s.record(1, null);
  assert.equal(s.drain()?.accounts, 'anon=1');
});

test('flushRequestStats：输出两行 [req-stats]，无请求时不输出', async () => {
  requestTiming.drainRows();
  const s = new RequestStats();
  assert.equal(flushRequestStats(s), false);
  s.record(Op.GET_STATE, 'acc');
  const lines = await captureConsole(() => {
    assert.equal(flushRequestStats(s), true);
  });
  assert.equal(lines.length, 2);
  assert.match(lines[0], /\[req-stats\] top_ops .*10=1/);
  assert.match(lines[1], /\[req-stats\] top_accounts .*acc=1/);
});

test('DIAG_LOG=0：不计数、不起定时器、不输出', async () => {
  await withEnv({ DIAG_LOG: '0' }, async () => {
    recordRequest(99, 'x');
    assert.equal(startRequestStatsReporter(), undefined);
    const lines = await captureConsole(() => {
      flushRequestStats();
    });
    assert.equal(lines.length, 0);
  });
});

test('readApiPoolMax：默认 24，合法值生效，非法值回落', async () => {
  const { readApiPoolMax } = await import('../api/src/pool-config');
  assert.equal(readApiPoolMax({}), 24);
  assert.equal(readApiPoolMax({ DB_POOL_MAX: '32' }), 32);
  for (const bad of ['0', '-3', 'abc', '1.5', '', '9999']) {
    assert.equal(readApiPoolMax({ DB_POOL_MAX: bad }), 24, bad);
  }
});

test('配额诊断的放行、拒绝原因和等待区间互斥，输出后清零', async () => {
  const source = new RequestStats();
  const record = (wait: number, limitedBy?: 'op' | 'total' | 'both') => {
    source.record(Op.GET_WORLD_MAP, 'agent-test');
    source.recordQuota('agent', Op.GET_WORLD_MAP, false, {
      allowed: !limitedBy, opUnits: limitedBy ? 0 : 1, totalUnits: limitedBy ? 0 : 1, retryAfterMs: wait,
      rateLimit: {
        windowMs: 60_000, limitedBy,
        total: { limit: 2000, remaining: 0, nextRefillInMs: wait },
      },
    });
  };
  record(0);
  record(1000, 'op');
  record(1100, 'total');
  record(10000, 'op');
  record(10100, 'both');
  const lines = await captureConsole(() => {
    flushRequestStats(source);
    source.record(10, 'agent-test');
    flushRequestStats(source);
  });
  const rows = lines.filter(line => line.includes('agent_map'));
  assert.equal(rows.length, 1);
  assert.match(rows[0], /agent_map window=5m allowed=1 op_only=2 total_only=1 both=1 /);
  assert.match(rows[0], /wait_le_1s=1 wait_1_to_10s=2 wait_gt_10s=1 max_ms=10100$/);
  const quota = lines.filter(line => line.includes('ratelimit'));
  assert.equal(quota.length, 1);
  assert.match(quota[0], /ratelimit window=5m role=agent group=map_window allowed=1 rejected=4 total_units=1 op_units=1 op_only=2 total_only=1 both=1 /);
  assert.doesNotMatch(quota[0], /agent-test/);
});
