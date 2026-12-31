import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { Op } from '../common/src/protocol';
import { startPerfReporter } from '../common/src/perf-db';
import { tracePerf, addMetric } from '../common/src/perf';
import { RateLimiter, type RateLimitDecision } from '../api/src/rate-limit';
import {
  MAX_RATE_LIMIT_PERF_BUCKETS,
  RateLimitPerfBuffer,
  drainRateLimitPerfRows,
  rateLimitPerfOp,
} from '../api/src/rate-limit-perf';
import { flushRequestStats, recordQuotaDecision } from '../api/src/request-stats';
import { createTempDatabase } from './season-test-db';

function limitedDecision(
  limitedBy: 'op' | 'total' | 'both',
  retryAfterMs: number,
): RateLimitDecision {
  return {
    allowed: false,
    opUnits: 0,
    totalUnits: 0,
    retryAfterMs,
    rateLimit: {
      windowMs: 60_000,
      total: { limit: 60, remaining: limitedBy === 'op' ? 10 : 0, nextRefillInMs: retryAfterMs },
      op: { limit: 20, remaining: limitedBy === 'total' ? 5 : 0, nextRefillInMs: retryAfterMs },
      limitedBy,
    },
  };
}

function allowedDecision(): RateLimitDecision {
  return {
    allowed: true,
    opUnits: 1,
    totalUnits: 1,
    retryAfterMs: 0,
    rateLimit: {
      windowMs: 60_000,
      total: { limit: 60, remaining: 59, nextRefillInMs: 60_000 },
    },
  };
}

test('rateLimitPerfOp 固定映射与未知 op 收口', () => {
  assert.equal(rateLimitPerfOp(Op.GET_STATE, false), 'rl:GET_STATE');
  assert.equal(rateLimitPerfOp(Op.GET_CITIES_STATE, false), 'rl:GET_CITIES_STATE');
  assert.equal(rateLimitPerfOp(Op.GET_WORLD_MAP, false), 'rl:GET_WORLD_MAP');
  assert.equal(rateLimitPerfOp(Op.GET_TILE, false), 'rl:GET_TILE');
  assert.equal(rateLimitPerfOp(Op.GET_TILES, false), 'rl:GET_TILES_SUMMARY');
  assert.equal(rateLimitPerfOp(Op.GET_TILES, true), 'rl:GET_TILES_DETAIL');
  assert.equal(rateLimitPerfOp(Op.MARCH, false), 'rl:MARCH');
  assert.equal(rateLimitPerfOp(Op.SCOUT, false), 'rl:SCOUT');
  assert.equal(rateLimitPerfOp(999999, false), 'rl:UNKNOWN');
  assert.equal(rateLimitPerfOp(NaN, false), 'rl:UNKNOWN');
});

test('RateLimitPerfBuffer 按分钟聚合 limitedBy 与 retryAfterMs，且忽略放行', () => {
  const buf = new RateLimitPerfBuffer();
  const base = Date.parse('2026-12-31T02:00:15.000Z');
  buf.record('agent', Op.GET_TILES, true, allowedDecision(), base);
  buf.record('agent', Op.GET_TILES, true, limitedDecision('op', 500), base);
  buf.record('agent', Op.GET_TILES, true, limitedDecision('total', 3000), base + 1000);
  buf.record('agent', Op.GET_TILES, true, limitedDecision('both', 12000), base + 2000);
  // 下一分钟不应被 before=base+60s 的 drain 刷出
  buf.record('player', Op.MARCH, false, limitedDecision('op', 800), base + 60_000);

  const first = buf.drain(Date.parse('2026-12-31T02:01:00.000Z'));
  assert.equal(first.length, 1);
  const row = first[0];
  assert.equal(row.op, 'rl:GET_TILES_DETAIL');
  assert.equal(row.role, 'agent');
  assert.equal(row.outcome, 'limited');
  assert.equal(row.n, 3);
  assert.equal(row.metrics.limited_by_op.sum, 1);
  assert.equal(row.metrics.limited_by_total.sum, 1);
  assert.equal(row.metrics.limited_by_both.sum, 1);
  assert.equal(row.metrics.wait_le_1s.sum, 1);
  assert.equal(row.metrics.wait_1_to_10s.sum, 1);
  assert.equal(row.metrics.wait_gt_10s.sum, 1);
  assert.equal(row.metrics.retry_after_ms.max, 12000);
  assert.equal(row.metrics.retry_after_ms.sum, 15500);

  const second = buf.drain(Infinity);
  assert.equal(second.length, 1);
  assert.equal(second[0].op, 'rl:MARCH');
  assert.equal(second[0].role, 'player');
});

test('RateLimitPerfBuffer 受桶数上限保护', () => {
  const buf = new RateLimitPerfBuffer();
  const base = Date.parse('2026-12-31T02:00:00.000Z');
  for (let i = 0; i < MAX_RATE_LIMIT_PERF_BUCKETS + 50; i += 1) {
    buf.record('agent', Op.GET_STATE, false, limitedDecision('op', 200), base + i * 60_000);
  }
  assert.equal(buf.size(), MAX_RATE_LIMIT_PERF_BUCKETS);
});

test('DIAG_LOG=0 时不记录限流统计，DIAG_LOG=1 时与 flushRequestStats 解耦', () => {
  const prior = process.env.DIAG_LOG;
  try {
    drainRateLimitPerfRows(Infinity);
    process.env.DIAG_LOG = '0';
    recordQuotaDecision('agent', Op.GET_STATE, false, limitedDecision('op', 400));
    assert.deepEqual(drainRateLimitPerfRows(Infinity), []);

    process.env.DIAG_LOG = '1';
    recordQuotaDecision('agent', Op.GET_STATE, false, limitedDecision('total', 600));
    // 5 分钟日志 flush 不应吞掉 1 分钟落盘缓冲
    flushRequestStats();
    const drained = drainRateLimitPerfRows(Infinity);
    assert.equal(drained.length, 1);
    assert.equal(drained[0].op, 'rl:GET_STATE');
    assert.equal(drained[0].metrics.limited_by_total.sum, 1);
  } finally {
    if (prior === undefined) delete process.env.DIAG_LOG;
    else process.env.DIAG_LOG = prior;
  }
});

test('临时库：RATE_LIMITED 落盘至 api_performance_stats，不泄露账号 ID 且与 perf 行兼容', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const tmp = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'rl_perf');
  const pool = new pg.Pool({ connectionString: tmp.url, max: 2 });
  const prior = process.env.DIAG_LOG;
  try {
    process.env.DIAG_LOG = '1';
    drainRateLimitPerfRows(Infinity);

    const secretAccountId = '11111111-2222-3333-4444-555555555555';
    const limiter = new RateLimiter(() => 1_767_146_400_000);
    const tightQuota = {
      total: 3,
      perOp: { [Op.GET_TILE]: 1, [Op.GET_WORLD_MAP]: 1, [Op.GET_STATE]: 1, [Op.MARCH]: 1 },
    };
    // 1. 放行 GET_TILE、GET_WORLD_MAP、GET_STATE 各 1 次 -> total 用满 3
    recordQuotaDecision('agent', Op.GET_TILE, false, limiter.check(secretAccountId, 'agent', Op.GET_TILE, 1, false, tightQuota));
    recordQuotaDecision('agent', Op.GET_WORLD_MAP, false, limiter.check(secretAccountId, 'agent', Op.GET_WORLD_MAP, 1, false, tightQuota));
    recordQuotaDecision('agent', Op.GET_STATE, false, limiter.check(secretAccountId, 'agent', Op.GET_STATE, 1, false, tightQuota));
    // 2. both: GET_TILE 既超 op 又超 total
    recordQuotaDecision('agent', Op.GET_TILE, false, limiter.check(secretAccountId, 'agent', Op.GET_TILE, 1, false, tightQuota));
    // 3. both: GET_TILES detail 共享 GET_TILE 额度
    recordQuotaDecision('agent', Op.GET_TILES, true, limiter.check(secretAccountId, 'agent', Op.GET_TILES, 2, true, tightQuota));
    // 4. both: GET_TILES summary 共享 GET_WORLD_MAP 额度
    recordQuotaDecision('agent', Op.GET_TILES, false, limiter.check(secretAccountId, 'agent', Op.GET_TILES, 4, false, tightQuota));
    // 5. total only: MARCH 超 total 但 op 未超
    recordQuotaDecision('agent', Op.MARCH, false, limiter.check(secretAccountId, 'agent', Op.MARCH, 1, false, tightQuota));
    // 6. op only: 独立账号只打 GET_STATE 到超 op
    recordQuotaDecision('player', Op.GET_STATE, false, limiter.check('acct-b', 'player', Op.GET_STATE, 1, false, tightQuota));
    recordQuotaDecision('player', Op.GET_STATE, false, limiter.check('acct-b', 'player', Op.GET_STATE, 1, false, tightQuota));

    // 同时写一条普通 perf 行，验证同表共存在同一分钟互不覆盖
    await tracePerf('march', 'agent', async () => {
      addMetric('queue_ms', 12);
    });

    const stopPerf = startPerfReporter(pool, drainRateLimitPerfRows);
    await stopPerf();

    const res = await pool.query(`SELECT op, role, outcome, n, metrics FROM api_performance_stats ORDER BY op, role`);
    const dump = JSON.stringify(res.rows);
    assert.ok(!dump.includes(secretAccountId), 'accountId must not leak into api_performance_stats');
    assert.ok(!dump.includes('acct-b'), 'accountId must not leak into api_performance_stats');

    const find = (op: string, role: string, outcome: string) =>
      res.rows.find((r) => r.op === op && r.role === role && r.outcome === outcome);

    assert.equal(find('march', 'agent', 'ok')?.n, 1);
    assert.equal(find('rl:GET_TILE', 'agent', 'limited')?.metrics.limited_by_both.sum, 1);
    assert.equal(find('rl:GET_TILES_DETAIL', 'agent', 'limited')?.metrics.limited_by_both.sum, 1);
    assert.equal(find('rl:GET_TILES_SUMMARY', 'agent', 'limited')?.metrics.limited_by_both.sum, 1);
    assert.equal(find('rl:MARCH', 'agent', 'limited')?.metrics.limited_by_total.sum, 1);
    assert.equal(find('rl:GET_STATE', 'player', 'limited')?.metrics.limited_by_op.sum, 1);
    assert.ok(find('rl:GET_STATE', 'player', 'limited')?.metrics.retry_after_ms.max >= 100);
  } finally {
    if (prior === undefined) delete process.env.DIAG_LOG;
    else process.env.DIAG_LOG = prior;
    await pool.end();
    await tmp.drop();
  }
});
