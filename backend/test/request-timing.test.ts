// 请求耗时诊断（AISLG-293 / AISLG-327）：按 op×角色聚合请求量、成功失败、限流退避、p50/p95/p99、
// 等池与真实锁等待、无法归因标记、慢请求日志、池计时段隔离与 DIAG_LOG=0。

import test from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { Op } from '../common/src/protocol';
import {
  RequestTiming,
  applyLockWaitSample,
  instrumentPool,
  noteResponse,
  requestTiming,
  readSlowReqMs,
  runTimed,
  traceRequest,
} from '../api/src/request-timing';
import { flushRequestStats, RequestStats } from '../api/src/request-stats';
import { captureConsole, withEnv } from './diag-capture';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function parseFields(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of line.split(/\s+/)) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return out;
}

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

function clientPool(pid: number): pg.Pool {
  const client = {
    processID: pid,
    release(): void {},
    async query(): Promise<{ rows: unknown[] }> {
      return { rows: [] };
    },
  };
  const pool = {
    totalCount: 1,
    idleCount: 0,
    waitingCount: 0,
    connect(cb?: (err: Error | undefined, client?: unknown, done?: unknown) => void): unknown {
      if (cb) {
        cb(undefined, client, client.release);
        return undefined;
      }
      return Promise.resolve(client);
    },
  };
  return pool as unknown as pg.Pool;
}

test('RequestTiming：按 op×角色聚合请求量、成功失败、限流退避与 p50/p95/p99', () => {
  const t = new RequestTiming();
  for (let i = 1; i <= 100; i += 1) {
    t.recordMetric({ op: Op.GET_STATE, role: 'agent', outcome: 'ok', totalMs: i, poolWaitMs: i / 10 });
  }
  t.recordMetric({ op: Op.GET_STATE, role: 'agent', outcome: 'error', totalMs: 50, poolWaitMs: 5 });
  t.recordMetric({ op: Op.GET_STATE, role: 'agent', outcome: 'limited', limitedBy: 'op', retryAfterMs: 500 });
  t.recordMetric({ op: Op.GET_STATE, role: 'agent', outcome: 'limited', limitedBy: 'total', retryAfterMs: 12_000 });
  t.recordMetric({ op: Op.GET_EVENTS, role: 'player', outcome: 'ok', totalMs: 5, poolWaitMs: 0 });

  const rows = t.drainRows();
  assert.equal(rows.length, 2);
  const first = parseFields(rows[0]);
  assert.equal(first.op, String(Op.GET_STATE));
  assert.equal(first.role, 'agent');
  assert.equal(first.n, '103');
  assert.equal(first.ok, '100');
  assert.equal(first.err, '1');
  assert.equal(first.limited, '2');
  assert.equal(first.limit_op, '1');
  assert.equal(first.limit_total, '1');
  assert.equal(first.limit_both, '0');
  assert.equal(first.backoff_le_1s, '1');
  assert.equal(first.backoff_gt_10s, '1');
  assert.equal(first.backoff_max_ms, '12000');
  assert.equal(first.p50, '50');
  assert.equal(first.p95, '95');
  assert.equal(first.p99, '99');
  assert.equal(first.max, '100');
  assert.equal(first.pool_p95, '10');
  assert.equal(first.unattributed, '0');

  const second = parseFields(rows[1]);
  assert.equal(second.op, String(Op.GET_EVENTS));
  assert.equal(second.role, 'player');
  assert.equal(second.n, '1');
  assert.deepEqual(t.drainRows(), []);
});

test('RequestTiming：超过样本上限用蓄水池抽样，次数与 max 仍精确', () => {
  const t = new RequestTiming(10);
  for (let i = 1; i <= 1000; i += 1) {
    t.recordMetric({ op: Op.GET_STATE, role: 'agent', outcome: 'ok', totalMs: i, poolWaitMs: 0 });
  }
  const row = parseFields(t.drainRows()[0] ?? '');
  assert.equal(row.op, String(Op.GET_STATE));
  assert.equal(row.n, '1000');
  assert.equal(row.max, '1000');
  assert.equal(row.p99, row.p99 ?? '');
});

test('RequestTiming：未知 op 归到 0，限流未给退避记 backoff_unknown', () => {
  const t = new RequestTiming();
  t.record(999, 1, 0);
  t.recordMetric({ op: Op.GET_STATE, role: 'anon', outcome: 'limited', limitedBy: 'other' });
  const rows = t.drainRows().map(parseFields);
  const unknown = rows.find((r) => r.op === '0');
  assert.ok(unknown, '未知协议号归到 op=0');
  const limited = rows.find((r) => r.op === String(Op.GET_STATE));
  assert.equal(limited?.limit_other, '1');
  assert.equal(limited?.backoff_unknown, '1');
  assert.equal(limited?.p50, '0', '限流拒绝不计入耗时样本');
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
      await runTimed(Op.GET_STATE, 'acc', pool, async () => {
        await pool.connect();
        await new Promise<void>((resolve) => pool.connect(() => resolve()));
        noteResponse({ ok: true });
      });
    });
    const line = lines.find((l) => l.includes('[slow-req]')) ?? '';
    assert.match(line, /op=10 account=acc role=anon /);
    assert.match(line, /checkouts=2 /);
    assert.match(line, /pool_total=5 pool_idle=1 pool_waiting=3/);
    assert.match(line, /attribution=pool/);
    const wait = Number(/pool_wait_ms=(\d+)/.exec(line)?.[1]);
    assert.ok(wait >= 50 && wait < 200, `wait=${wait}`);
  });
  assert.equal(pool.calls, 3);
});

test('并发请求互不串账；慢请求阈值生效', async () => {
  requestTiming.drainRows();
  const slow = fakePool(80);
  const fast = fakePool(0);
  instrumentPool(slow);
  instrumentPool(fast);
  await withEnv({ SLOW_REQ_MS: '60' }, async () => {
    const lines = await captureConsole(async () => {
      await Promise.all([
        runTimed(Op.GET_STATE, 'slow', slow, async () => {
          await slow.connect();
        }),
        runTimed(Op.GET_EVENTS, 'fast', fast, async () => {
          await fast.connect();
        }),
      ]);
    });
    const slowLines = lines.filter((l) => l.includes('[slow-req]'));
    assert.equal(slowLines.length, 1);
    assert.match(slowLines[0], /op=10 account=slow role=anon /);
    assert.match(slowLines[0], /checkouts=1 /);
  });
  requestTiming.drainRows();
});

test('锁等待采样：借出连接的 pid 观察到 Lock 时归因为 lock，聚合计入 lock_p95', async () => {
  requestTiming.drainRows();
  const pool = clientPool(777);
  instrumentPool(pool);
  let lines: string[] = [];
  await withEnv({ SLOW_REQ_MS: '0' }, async () => {
    lines = await captureConsole(async () => {
      await runTimed(
        Op.GET_STATE,
        'acc-lock',
        pool,
        async () => {
          const client = await pool.connect();
          await sleep(20);
          applyLockWaitSample(new Set([777]), 25);
          client.release();
          noteResponse({ ok: true });
        },
        'agent',
      );
    });
  });
  const line = lines.find((l) => l.includes('[slow-req]')) ?? '';
  assert.match(line, /op=10 account=acc-lock role=agent /);
  assert.match(line, /lock_wait_src=sampled /);
  assert.match(line, /attribution=lock/);
  const lockMs = Number(/lock_wait_ms=(\d+)/.exec(line)?.[1]);
  assert.ok(lockMs >= 10, `lock_wait_ms=${lockMs}`);
  const row = parseFields(requestTiming.drainRows()[0] ?? '');
  assert.equal(row.role, 'agent');
  assert.equal(row.ok, '1');
  assert.ok(Number(row.lock_p95) >= 10, `lock_p95=${row.lock_p95}`);
  assert.equal(row.unattributed, '0');
});

test('锁等待无法采样时标明 unattributed，并计入聚合 unattributed', async () => {
  requestTiming.drainRows();
  const pool = clientPool(778);
  instrumentPool(pool);
  let lines: string[] = [];
  await withEnv({ SLOW_REQ_MS: '0' }, async () => {
    lines = await captureConsole(async () => {
      await runTimed(
        Op.GET_STATE,
        'acc-unknown',
        pool,
        async () => {
          const client = await pool.connect();
          await sleep(20);
          applyLockWaitSample(null, 200);
          client.release();
          noteResponse({ ok: true });
        },
        'player',
      );
    });
  });
  const line = lines.find((l) => l.includes('[slow-req]')) ?? '';
  assert.match(line, /lock_wait_src=unknown /);
  assert.match(line, /attribution=unattributed/);
  const row = parseFields(requestTiming.drainRows()[0] ?? '');
  assert.equal(row.role, 'player');
  assert.equal(row.unattributed, '1');
});

test('请求结果与限流退避：成功、失败、限流分别累计，限流不拉低分位数', async () => {
  requestTiming.drainRows();
  const pool = clientPool(779);
  instrumentPool(pool);
  await traceRequest(Op.GET_STATE, 'agent', 'acc-outcome', pool, async () => {
    await sleep(5);
    noteResponse({ ok: false, error: { code: 'INVALID_PARAMS' } });
  });
  await traceRequest(Op.GET_STATE, 'agent', 'acc-outcome', pool, async () => {
    noteResponse({
      ok: false,
      error: { code: 'RATE_LIMITED' },
      data: { retryAfterMs: 5_000 },
      rateLimit: { limitedBy: 'op' },
    });
  });
  const row = parseFields(requestTiming.drainRows()[0] ?? '');
  assert.equal(row.op, String(Op.GET_STATE));
  assert.equal(row.role, 'agent');
  assert.equal(row.n, '2');
  assert.equal(row.ok, '0');
  assert.equal(row.err, '1');
  assert.equal(row.limited, '1');
  assert.equal(row.limit_op, '1');
  assert.equal(row.backoff_1_to_10s, '1');
  assert.equal(row.backoff_max_ms, '5000');
  assert.ok(Number(row.p50) >= 1, '业务失败请求计入耗时样本');
});

test('DIAG_LOG=0：不计时不输出', async () => {
  requestTiming.drainRows();
  await withEnv({ DIAG_LOG: '0', SLOW_REQ_MS: '0' }, async () => {
    const pool = fakePool(0);
    const lines = await captureConsole(async () => {
      assert.equal(
        await traceRequest(Op.GET_STATE, 'agent', 'a', pool, async () => 42),
        42,
      );
    });
    assert.deepEqual(lines, []);
  });
  assert.deepEqual(requestTiming.drainRows(), []);
});

test('flushRequestStats：有耗时样本时追加 latency 行（含 op×角色与限流字段）', async () => {
  requestTiming.drainRows();
  const pool = fakePool(0);
  await runTimed(Op.GET_STATE, 'a', pool, async () => {
    noteResponse({ ok: true });
  });
  const s = new RequestStats();
  s.record(Op.GET_STATE, 'a');
  const lines = await captureConsole(() => {
    flushRequestStats(s);
  });
  assert.equal(lines.length, 3);
  assert.match(lines[2], /\[req-stats\] latency window=5m op=10 role=anon n=1 ok=1 err=0 limited=0 /);
  assert.match(lines[2], / backoff_le_1s=0 backoff_1_to_10s=0 backoff_gt_10s=0 backoff_unknown=0 backoff_max_ms=0 /);
  assert.match(lines[2], / p50=\d+ p95=\d+ p99=\d+ max=\d+ pool_p95=\d+ lock_p95=\d+ unattributed=0$/);
});
