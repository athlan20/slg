// AISLG-330：单组轮询负载执行：按城逐个 GET_STATE（全量 / 轻量）或一次 GET_CITIES_STATE（批量），
// 支持串行与受控并发；同时采样 PostgreSQL 活跃连接与 pg_stat_statements 差值。

import assert from 'node:assert/strict';
import type pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';
import { agentRateLimitQuota } from '../common/src/rate-limit-config';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { buildBatchRequestData } from './bench-poll-capabilities';
import type { PollCapabilities, PollFixtureAccount, PollGroupConfig, PollMode } from './bench-poll-config';
import { PollClient } from './bench-poll-client';
import { pollDatabaseStats, startActivitySampler, type ActivityAppMetrics, type DbStatementStats } from './bench-poll-db';
import { summarizePollRun, type PollRound, type PollSample, type PollSummary } from './bench-poll-metrics';

interface PollQuery {
  op: number;
  data?: Record<string, unknown>;
}

export interface MeasureOptions {
  db: pg.Pool;
  client: PollClient;
  config: PollGroupConfig;
  cityIds: readonly string[];
  capabilities: PollCapabilities;
  durationMs: number;
  timeoutMs: number;
  batchData?: Record<string, unknown>;
}

export interface SqlMetrics extends DbStatementStats {
  callsPerAccepted: number | null;
  execMsPerAccepted: number | null;
  walBytesPerAccepted: number | null;
}

export interface PollGroupResult {
  summary: PollSummary;
  sql: SqlMetrics;
  dbActivity: { samples: number; byApp: Record<string, ActivityAppMetrics>; peakActive: number; peakTotal: number };
  stopReason: 'duration' | 'rejected_threshold' | 'closed';
  preflight: { protocolVersion: number; cityFields: number; cityCount: number };
}

export function buildRoundQueries(
  config: PollGroupConfig,
  cityIds: readonly string[],
  capabilities: PollCapabilities,
  batchData?: Record<string, unknown>,
): PollQuery[] {
  if (config.mode === 'batch') {
    const op = capabilities.citiesStateOp;
    assert.ok(op !== null, '批量模式不可用：缺少 GET_CITIES_STATE');
    return [{ op, data: buildBatchRequestData(capabilities, cityIds, batchData) }];
  }
  return cityIds.map((cityId) => ({
    op: capabilities.getStateOp,
    data: config.mode === 'light' ? { cityId, cityOnly: true } : { cityId },
  }));
}

function findCityArray(data: Record<string, unknown> | undefined, count: number): unknown[] | null {
  if (!data) return null;
  for (const key of ['cities', 'states', 'cityStates', 'results']) {
    const value = data[key];
    if (Array.isArray(value) && value.length === count) return value;
  }
  for (const value of Object.values(data)) {
    if (Array.isArray(value) && value.length === count) return value;
  }
  return null;
}

function validateAccepted(mode: PollMode, frame: ResponseFrame, cityId: string | undefined, cityCount: number): void {
  assert.equal(frame.ok, true, `业务失败：${frame.error?.code}`);
  if (mode === 'batch') {
    const list = findCityArray(frame.data, cityCount);
    assert.ok(list, `GET_CITIES_STATE 响应未找到长度为 ${cityCount} 的城池数组`);
    return;
  }
  const city = frame.data?.city as { id?: string } | undefined;
  assert.equal(city?.id, cityId, `${mode} 响应城池 id 不匹配`);
}

function quotaExpectation(config: PollGroupConfig): { opLimit: number | null; totalLimit: number } {
  const quota = agentRateLimitQuota(config.orders);
  const totalLimit = quota.total;
  if (config.mode === 'batch') return { opLimit: null, totalLimit };
  return { opLimit: quota.perOp[Op.GET_STATE], totalLimit };
}

async function issueQuery(
  client: PollClient,
  query: PollQuery,
  options: MeasureOptions,
  expected: { opLimit: number | null; totalLimit: number },
): Promise<PollSample> {
  const reply = await client.request(query.op, query.data, options.timeoutMs);
  if (reply.kind === 'timeout') return { kind: 'timeout', ms: reply.ms, bytes: 0 };
  if (reply.kind === 'closed') return { kind: 'closed', ms: reply.ms, bytes: 0 };
  const frame = reply.frame;
  const rateLimit = frame.rateLimit;
  const snapshot = {
    opLimit: rateLimit?.op?.limit,
    totalLimit: rateLimit?.total.limit,
    windowMs: rateLimit?.windowMs,
  };
  if (frame.ok) {
    validateAccepted(options.config.mode, frame, query.data?.cityId as string | undefined, options.cityIds.length);
    if (options.config.mode !== 'batch' && expected.opLimit !== null) {
      assert.equal(rateLimit?.op?.limit, expected.opLimit, 'GET_STATE 单项额度与幕僚令张数不符（夹具未生效？）');
    }
    assert.equal(rateLimit?.total.limit, expected.totalLimit, '账号总量额度与幕僚令张数不符');
    return { kind: 'accepted', ms: reply.ms, bytes: reply.bytes, ...snapshot };
  }
  if (frame.error?.code === 'RATE_LIMITED') {
    const retryAfterMs = Number(frame.data?.retryAfterMs);
    assert.ok(Number.isFinite(retryAfterMs) && retryAfterMs > 0, 'RATE_LIMITED 缺少 retryAfterMs');
    return {
      kind: 'rate_limited', ms: reply.ms, bytes: reply.bytes,
      retryAfterMs, limitedBy: rateLimit?.limitedBy ?? 'unknown', ...snapshot,
    };
  }
  return {
    kind: 'error', ms: reply.ms, bytes: reply.bytes,
    errorCode: frame.error?.code ?? 'UNKNOWN', ...snapshot,
  };
}

async function runConcurrency<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const width = Math.max(1, Math.min(limit, items.length));
  const runners = Array.from({ length: width }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function measurePollGroup(options: MeasureOptions): Promise<PollGroupResult> {
  const { db, client, config, cityIds, capabilities } = options;
  const expected = quotaExpectation(config);
  const queries = buildRoundQueries(config, cityIds, capabilities, options.batchData);
  const rejectStop = Math.max(100, config.cities * 2);
  const sampler = startActivitySampler(db);
  const before = await pollDatabaseStats(db);
  const started = performance.now();
  const rounds: PollRound[] = [];
  const samples: PollSample[] = [];
  let rejectedTotal = 0;
  let stopReason: PollGroupResult['stopReason'] = 'duration';

  while (performance.now() - started < options.durationMs) {
    const roundStart = performance.now();
    const results = await runConcurrency(queries, config.mode === 'batch' ? 1 : config.concurrency, (query) =>
      issueQuery(client, query, options, expected));
    const roundMs = performance.now() - roundStart;
    let accepted = 0;
    let rejected = 0;
    let errors = 0;
    for (const sample of results) {
      samples.push(sample);
      if (sample.kind === 'accepted') accepted += 1;
      else if (sample.kind === 'rate_limited') {
        rejected += 1;
        rejectedTotal += 1;
      } else {
        errors += 1;
      }
    }
    rounds.push({ ms: roundMs, accepted, rejected, errors });
    if (results.some((sample) => sample.kind === 'closed')) {
      stopReason = 'closed';
      break;
    }
    if (rejectedTotal >= rejectStop && samples.length >= config.cities * 2) {
      stopReason = 'rejected_threshold';
      break;
    }
  }
  const seconds = (performance.now() - started) / 1000;
  const activity = await sampler.stop();
  const after = await pollDatabaseStats(db);

  const summary = summarizePollRun(config, seconds, rounds, samples, expected);
  const accepted = summary.requests.accepted;
  const calls = after.calls - before.calls;
  const execMs = Number((after.ms - before.ms).toFixed(1));
  const wal = after.wal - before.wal;
  const sql: SqlMetrics = {
    calls,
    ms: execMs,
    hit: after.hit - before.hit,
    read: after.read - before.read,
    dirty: after.dirty - before.dirty,
    wal,
    callsPerAccepted: accepted > 0 ? Number((calls / accepted).toFixed(2)) : null,
    execMsPerAccepted: accepted > 0 ? Number((execMs / accepted).toFixed(3)) : null,
    walBytesPerAccepted: accepted > 0 ? Number((wal / accepted).toFixed(1)) : null,
  };
  return {
    summary,
    sql,
    dbActivity: activity,
    stopReason,
    preflight: {
      protocolVersion: capabilities.protocolVersion,
      cityFields: config.mode === 'batch' ? capabilities.citiesStateRequestFields.length : 0,
      cityCount: cityIds.length,
    },
  };
}

export async function loginPollAgent(
  wsUrl: string,
  account: PollFixtureAccount,
  protocolVersion: number,
  timeoutMs: number,
): Promise<PollClient> {
  const client = await PollClient.connect(wsUrl);
  const reply = await client.request(Op.LOGIN, {
    token: account.token,
    asAgent: true,
    docVersion: protocolVersion,
  }, timeoutMs);
  if (reply.kind !== 'frame' || !reply.frame.ok) {
    const code = reply.kind === 'frame' ? reply.frame.error?.code : reply.kind;
    client.close();
    throw new Error(`Agent 登录失败：${code}`);
  }
  return client;
}


/** 在测量前用独立 probe 账号预热 API 进程（JIT、连接池、语句缓存），不消耗目标账号额度。 */
export async function warmupPollApi(
  wsUrl: string,
  probe: PollFixtureAccount,
  protocolVersion: number,
  timeoutMs: number,
  count = 64,
): Promise<void> {
  const client = await loginPollAgent(wsUrl, probe, protocolVersion, timeoutMs);
  try {
    const cityId = probe.cityIds[0];
    const jobs = Array.from({ length: count }, () => () => client.request(Op.GET_STATE, { cityId }, timeoutMs));
    await runConcurrency(jobs, 8, async (job) => {
      const reply = await job();
      assert.ok(reply.kind === 'frame' && reply.frame.ok, '预热请求失败');
    });
  } finally {
    client.close();
    await sleep(100);
  }
}
