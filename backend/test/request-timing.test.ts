// 请求耗时诊断（AISLG-293）：分位数聚合、慢请求阈值、pool 包装计时与并发隔离。

import test from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { RequestTiming, instrumentPool, requestTiming, readSlowReqMs, runTimed } from '../api/src/request-timing';
import { flushRequestStats, RequestStats } from '../api/src/request-stats';
import { captureConsole, withEnv } from './diag-capture';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function fakePool(delayMs: number): pg.Pool & { calls: number } {
  const pool = {
    calls: 0,
    totalCount: 5,
    idleCount: 1,
    waitingCount: 3,
    connect(cb?: (err: Error | undefined, client?: unknown, done?: unknown) => void): unknown {
      pool.calls += 1;
      if (cb) {
        setTimeout(() => cb(undefined, { id: 'c' }, () => undefined), delayMs);
        return undefined;
      }
      return sleep(delayMs).then(() => ({ id: 'c' }));
    },
  };
  return pool as unknown as pg.Pool & { calls: number };
}

test('RequestTiming：p50/p95/max/等连接 p95，按 p95 排序取前 N 并清零', () => {
  const t = new RequestTiming();
  for (let i = 1; i <= 100; i += 1) t.record(1, i, i / 10);
  t.record(2, 5, 0);
  const out = t.drain(1);
  assert.equal(out, '1:n=100,p50=50,p95=95,max=100,wait_p95=10');
  assert.equal(t.drain(), null);
});

test('RequestTiming：超过样本上限用蓄水池抽样，次数与 max 仍精确', () => {
  const t = new RequestTiming(10);
  for (let i = 1; i <= 1000; i += 1) t.record(7, i, 0);
  const out = t.drain() ?? '';
  assert.match(out, /^7:n=1000,/);
  assert.match(out, /max=1000,/);
});

test('readSlowReqMs：默认 3000，合法值生效，非法回落', () => {
  assert.equal(readSlowReqMs({}), 3000);
  assert.equal(readSlowReqMs({ SLOW_REQ_MS: '500' }), 500);
  for (const bad of ['abc', '-1', '1.5', '', '1e3']) {
    assert.equal(readSlowReqMs({ SLOW_REQ_MS: bad }), 3000, bad);
  }
});

test('instrumentPool：Promise 与 callback 两种 connect 都计入当前请求，上下文外不计', async () => {
  const pool = fakePool(30);
  instrumentPool(pool);
  instrumentPool(pool); // 幂等
  await pool.connect(); // 上下文外：透传
  await withEnv({ SLOW_REQ_MS: '0' }, async () => {
    const lines = await captureConsole(async () => {
      await runTimed(9, 'acc', pool, async () => {
        await pool.connect();
        await new Promise<void>((resolve) => pool.connect(() => resolve()));
      });
    });
    const line = lines.find((l) => l.includes('[slow-req]')) ?? '';
    assert.match(line, /op=9 account=acc /);
    assert.match(line, /checkouts=2 /);
    assert.match(line, /pool_total=5 pool_idle=1 pool_waiting=3/);
    const wait = Number(/pool_wait_ms=(\d+)/.exec(line)?.[1]);
    assert.ok(wait >= 50 && wait < 200, `wait=${wait}`);
  });
  assert.equal(pool.calls, 3);
});

test('并发请求互不串账；慢请求阈值生效', async () => {
  const slow = fakePool(80);
  const fast = fakePool(0);
  instrumentPool(slow);
  instrumentPool(fast);
  await withEnv({ SLOW_REQ_MS: '60' }, async () => {
    const lines = await captureConsole(async () => {
      await Promise.all([
        runTimed(1, 'slow', slow, async () => {
          await slow.connect();
        }),
        runTimed(2, 'fast', fast, async () => {
          await fast.connect();
        }),
      ]);
    });
    const slowLines = lines.filter((l) => l.includes('[slow-req]'));
    assert.equal(slowLines.length, 1);
    assert.match(slowLines[0], /op=1 account=slow /);
    assert.match(slowLines[0], /checkouts=1 /);
  });
});

test('DIAG_LOG=0：不计时不输出', async () => {
  await withEnv({ DIAG_LOG: '0', SLOW_REQ_MS: '0' }, async () => {
    const pool = fakePool(0);
    const lines = await captureConsole(async () => {
      assert.equal(await runTimed(1, 'a', pool, async () => 42), 42);
    });
    assert.deepEqual(lines, []);
  });
});

test('flushRequestStats：有耗时样本时追加 latency 行', async () => {
  requestTiming.drain(); // 清掉前面用例留下的全局样本
  const pool = fakePool(0);
  await runTimed(5, 'a', pool, async () => undefined);
  const s = new RequestStats();
  s.record(5, 'a');
  const lines = await captureConsole(() => {
    flushRequestStats(s);
  });
  assert.equal(lines.length, 3);
  assert.match(lines[2], /\[req-stats\] latency window=5m 5:n=1,/);
});
