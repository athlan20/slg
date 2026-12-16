// AISLG-330：多城轮询压测的纯统计逻辑（可在不连数据库的单元测试中直接验证）。

import type { PollGroupConfig } from './bench-poll-config';

export type SampleKind = 'accepted' | 'rate_limited' | 'timeout' | 'closed' | 'error';

export interface PollSample {
  kind: SampleKind;
  ms: number;
  bytes: number;
  retryAfterMs?: number;
  limitedBy?: string;
  opLimit?: number;
  totalLimit?: number;
  windowMs?: number;
  errorCode?: string;
}

export interface PollRound {
  ms: number;
  accepted: number;
  rejected: number;
  errors: number;
}

export interface LatencyStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  avg: number;
}

export function latencyStats(values: readonly number[]): LatencyStats | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count: sorted.length,
    p50: Number(at(0.5).toFixed(1)),
    p95: Number(at(0.95).toFixed(1)),
    p99: Number(at(0.99).toFixed(1)),
    max: Number(at(1).toFixed(1)),
    avg: Number((sum / sorted.length).toFixed(1)),
  };
}

function roundValue(value: number): number {
  return Number(value.toFixed(2));
}

export interface PollSummary {
  config: PollGroupConfig;
  seconds: number;
  rounds: {
    attempted: number;
    fullAccepted: number;
    partial: number;
    allRejected: number;
  };
  roundMs: {
    first: number | null;
    all: LatencyStats | null;
    fullAccepted: LatencyStats | null;
  };
  requests: {
    attempted: number;
    accepted: number;
    rejected: number;
    rejectedPct: number;
    rateLimitedBy: Record<string, number>;
    timeouts: number;
    closed: number;
    errors: number;
    failuresByCode: Record<string, number>;
    responseBytes: number;
    bytesPerAccepted: number | null;
    acceptedMs: LatencyStats | null;
    rejectedMs: LatencyStats | null;
    retryAfterMs: LatencyStats | null;
  };
  quota: {
    expectedOpLimit: number | null;
    expectedTotalLimit: number | null;
    observedOpLimit: number | null;
    observedTotalLimit: number | null;
    windowMs: number | null;
    minRoundIntervalMs: number | null;
    maxFullRoundsPerMin: number | null;
  };
  throughput: {
    attemptedRps: number;
    acceptedRps: number;
    acceptedCitiesRps: number;
    fullAcceptedRoundsPerSec: number;
    fullAcceptedRoundsPerMin: number;
  };
  comparison: {
    serviceRoundP95Ms: number | null;
    quotaMinRoundIntervalMs: number | null;
    quotaOverServiceP95: number | null;
    dominantBound: 'rate_limit' | 'server_time' | 'unknown';
  };
}

export function summarizePollRun(
  config: PollGroupConfig,
  seconds: number,
  rounds: readonly PollRound[],
  samples: readonly PollSample[],
  expected: { opLimit: number | null; totalLimit: number | null },
): PollSummary {
  const accepted = samples.filter((sample) => sample.kind === 'accepted');
  const rejected = samples.filter((sample) => sample.kind === 'rate_limited');
  const timeouts = samples.filter((sample) => sample.kind === 'timeout');
  const closed = samples.filter((sample) => sample.kind === 'closed');
  const errors = samples.filter((sample) => sample.kind === 'error');
  const fullAcceptedRounds = rounds.filter((round) => round.accepted > 0 && round.rejected === 0 && round.errors === 0);
  const partialRounds = rounds.filter((round) => round.accepted > 0 && (round.rejected > 0 || round.errors > 0));
  const allRejectedRounds = rounds.filter((round) => round.accepted === 0 && round.rejected > 0 && round.errors === 0);

  const limitedBy: Record<string, number> = { op: 0, total: 0, both: 0 };
  const failuresByCode: Record<string, number> = {};
  for (const sample of rejected) {
    const key = sample.limitedBy ?? 'unknown';
    limitedBy[key] = (limitedBy[key] ?? 0) + 1;
  }
  for (const sample of [...errors, ...timeouts, ...closed]) {
    const key = sample.kind === 'error' ? (sample.errorCode ?? 'ERROR') : sample.kind.toUpperCase();
    failuresByCode[key] = (failuresByCode[key] ?? 0) + 1;
  }

  const observedOpLimit = samples.find((sample) => sample.opLimit !== undefined)?.opLimit ?? null;
  const observedTotalLimit = samples.find((sample) => sample.totalLimit !== undefined)?.totalLimit ?? null;
  const windowMs = samples.find((sample) => sample.windowMs !== undefined)?.windowMs ?? null;
  const acceptedMs = latencyStats(accepted.map((sample) => sample.ms));
  const rejectedMs = latencyStats(rejected.map((sample) => sample.ms));
  const retryAfterMs = latencyStats(rejected.map((sample) => sample.retryAfterMs ?? 0).filter((value) => value > 0));
  const fullRoundMs = latencyStats(fullAcceptedRounds.map((round) => round.ms));

  const opLimit = observedOpLimit ?? expected.opLimit;
  const totalLimit = observedTotalLimit ?? expected.totalLimit;
  const quotaLimit = opLimit ?? totalLimit;
  const requestsPerRound = config.mode === 'batch' ? 1 : config.cities;
  const quotaMinRoundIntervalMs = quotaLimit !== null && quotaLimit > 0
    ? roundValue((60_000 * requestsPerRound) / quotaLimit)
    : null;
  const maxFullRoundsPerMin = quotaMinRoundIntervalMs && quotaMinRoundIntervalMs > 0
    ? roundValue(60_000 / quotaMinRoundIntervalMs)
    : null;
  const serviceRoundP95Ms = fullRoundMs?.p95 ?? acceptedMs?.p95 ?? null;
  const quotaOverServiceP95 = quotaMinRoundIntervalMs !== null && serviceRoundP95Ms !== null && serviceRoundP95Ms > 0
    ? roundValue(quotaMinRoundIntervalMs / serviceRoundP95Ms)
    : null;
  const dominantBound = quotaMinRoundIntervalMs === null || serviceRoundP95Ms === null
    ? 'unknown'
    : quotaMinRoundIntervalMs > serviceRoundP95Ms
      ? 'rate_limit'
      : 'server_time';
  const acceptedCitiesRps = config.mode === 'batch'
    ? (accepted.length * config.cities) / seconds
    : accepted.length / seconds;

  return {
    config,
    seconds: roundValue(seconds),
    rounds: {
      attempted: rounds.length,
      fullAccepted: fullAcceptedRounds.length,
      partial: partialRounds.length,
      allRejected: allRejectedRounds.length,
    },
    roundMs: {
      first: rounds.length > 0 ? roundValue(rounds[0].ms) : null,
      all: latencyStats(rounds.map((round) => round.ms)),
      fullAccepted: fullRoundMs,
    },
    requests: {
      attempted: samples.length,
      accepted: accepted.length,
      rejected: rejected.length,
      rejectedPct: samples.length > 0 ? roundValue((rejected.length / samples.length) * 100) : 0,
      rateLimitedBy: limitedBy,
      timeouts: timeouts.length,
      closed: closed.length,
      errors: errors.length,
      failuresByCode,
      responseBytes: samples.reduce((sum, sample) => sum + sample.bytes, 0),
      bytesPerAccepted: accepted.length > 0
        ? roundValue(accepted.reduce((sum, sample) => sum + sample.bytes, 0) / accepted.length)
        : null,
      acceptedMs,
      rejectedMs,
      retryAfterMs,
    },
    quota: {
      expectedOpLimit: expected.opLimit,
      expectedTotalLimit: expected.totalLimit,
      observedOpLimit,
      observedTotalLimit,
      windowMs,
      minRoundIntervalMs: quotaMinRoundIntervalMs,
      maxFullRoundsPerMin,
    },
    throughput: {
      attemptedRps: roundValue(samples.length / seconds),
      acceptedRps: roundValue(accepted.length / seconds),
      acceptedCitiesRps: roundValue(acceptedCitiesRps),
      fullAcceptedRoundsPerSec: roundValue(fullAcceptedRounds.length / seconds),
      fullAcceptedRoundsPerMin: roundValue((fullAcceptedRounds.length / seconds) * 60),
    },
    comparison: {
      serviceRoundP95Ms,
      quotaMinRoundIntervalMs,
      quotaOverServiceP95,
      dominantBound,
    },
  };
}
