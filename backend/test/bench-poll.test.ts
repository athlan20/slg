// AISLG-330 压测工具的纯逻辑回归：统计口径、限流 / 服务端耗时归因、新接口能力发现参数构造。

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBatchRequestData, unsupportedModeReason } from '../scripts/bench-poll-capabilities';
import type { PollCapabilities } from '../scripts/bench-poll-config';
import { latencyStats, summarizePollRun, type PollRound, type PollSample } from '../scripts/bench-poll-metrics';

const accepted = (ms: number, bytes = 1000): PollSample => ({ kind: 'accepted', ms, bytes });
const limited = (ms: number, retryAfterMs: number, limitedBy = 'op'): PollSample => ({
  kind: 'rate_limited', ms, bytes: 200, retryAfterMs, limitedBy,
});

test('latencyStats 返回 p50 / p95 / p99 / max 且不修改输入', () => {
  const values = [40, 10, 30, 20];
  const stats = latencyStats(values);
  assert.deepEqual(values, [40, 10, 30, 20]);
  assert.deepEqual(stats, { count: 4, p50: 20, p95: 40, p99: 40, max: 40, avg: 25 });
  assert.equal(latencyStats([]), null);
});

test('summarizePollRun 区分放行、限流原因与整轮类型，并计算配额下限', () => {
  const rounds: PollRound[] = [
    { ms: 100, accepted: 2, rejected: 0, errors: 0 },
    { ms: 120, accepted: 2, rejected: 0, errors: 0 },
    { ms: 10, accepted: 1, rejected: 1, errors: 0 },
  ];
  const samples: PollSample[] = [
    accepted(40), accepted(50), accepted(45), accepted(55), accepted(60), limited(2, 3000, 'op'),
  ];
  const summary = summarizePollRun(
    { cities: 2, orders: 3, mode: 'full', concurrency: 1 },
    2,
    rounds,
    samples,
    { opLimit: 800, totalLimit: 5000 },
  );
  assert.equal(summary.rounds.fullAccepted, 2);
  assert.equal(summary.rounds.partial, 1);
  assert.equal(summary.requests.accepted, 5);
  assert.equal(summary.requests.rejected, 1);
  assert.equal(summary.requests.rejectedPct, 16.67);
  assert.deepEqual(summary.requests.rateLimitedBy, { op: 1, total: 0, both: 0 });
  assert.equal(summary.requests.retryAfterMs?.max, 3000);
  assert.equal(summary.quota.minRoundIntervalMs, 150);
  assert.equal(summary.quota.maxFullRoundsPerMin, 400);
  assert.equal(summary.throughput.acceptedRps, 2.5);
  assert.equal(summary.comparison.serviceRoundP95Ms, 120);
  assert.equal(summary.comparison.dominantBound, 'rate_limit');
  assert.equal(summary.comparison.quotaOverServiceP95, 1.25);
});

test('summarizePollRun 在服务端耗时高于配额下限时归因为 server_time', () => {
  const samples = [accepted(1500), accepted(1400)];
  const summary = summarizePollRun(
    { cities: 100, orders: 3, mode: 'full', concurrency: 1 },
    3,
    [{ ms: 1500, accepted: 2, rejected: 0, errors: 0 }],
    samples,
    { opLimit: 800, totalLimit: 5000 },
  );
  assert.equal(summary.quota.minRoundIntervalMs, 7500);
  assert.equal(summary.comparison.dominantBound, 'rate_limit');
  // 把配额调高到 10 万，服务端整轮 1500ms < 配额下限 60ms 时归因服务端耗时
  const fastQuota = summarizePollRun(
    { cities: 100, orders: 3, mode: 'full', concurrency: 1 },
    3,
    [{ ms: 1500, accepted: 2, rejected: 0, errors: 0 }],
    samples,
    { opLimit: 100_000, totalLimit: 100_000 },
  );
  assert.equal(fastQuota.quota.minRoundIntervalMs, 60);
  assert.equal(fastQuota.comparison.dominantBound, 'server_time');
});

test('批量模式按请求数计总量配额，acceptedCitiesRps 折算为城数', () => {
  const samples = [accepted(12, 50_000), accepted(15, 50_000)];
  const summary = summarizePollRun(
    { cities: 100, orders: 0, mode: 'batch', concurrency: 1 },
    2,
    [{ ms: 12, accepted: 1, rejected: 0, errors: 0 }, { ms: 15, accepted: 1, rejected: 0, errors: 0 }],
    samples,
    { opLimit: null, totalLimit: 2000 },
  );
  assert.equal(summary.quota.minRoundIntervalMs, 30);
  assert.equal(summary.throughput.acceptedRps, 1);
  assert.equal(summary.throughput.acceptedCitiesRps, 100);
  assert.equal(summary.requests.bytesPerAccepted, 50_000);
});

test('能力发现与批量请求构造：未集成时说明原因，集成后按清单字段填充且允许覆盖', () => {
  const v148: PollCapabilities = {
    protocolVersion: 148, getStateOp: 10, hasCityOnly: false, citiesStateOp: null, citiesStateRequestFields: [],
  };
  assert.match(unsupportedModeReason('light', v148) ?? '', /AISLG-329/);
  assert.match(unsupportedModeReason('batch', v148) ?? '', /AISLG-328/);
  assert.equal(unsupportedModeReason('full', v148), null);

  const v150: PollCapabilities = {
    protocolVersion: 150, getStateOp: 10, hasCityOnly: true, citiesStateOp: 161,
    citiesStateRequestFields: ['cityIds'],
  };
  assert.equal(unsupportedModeReason('light', v150), null);
  assert.equal(unsupportedModeReason('batch', v150), null);
  assert.deepEqual(buildBatchRequestData(v150, ['a', 'b']), { cityIds: ['a', 'b'] });
  assert.deepEqual(buildBatchRequestData(v150, ['a', 'b'], { custom: true }), { custom: true });
  assert.deepEqual(buildBatchRequestData(v150, ['a', 'b'], { cityIds: '$cityIds' }), { cityIds: ['a', 'b'] });
});
