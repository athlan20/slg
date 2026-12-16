// AISLG-330：在 backend/ 运行的多城轮询隔离压测工具。
// 只接受本地专用临时库（slg_bench_330 / 端口 17330）与独立 API 端口 18330，
// 搭建方式与复测命令见 docs/poll-quota-benchmark.md。

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { detectPollCapabilities, unsupportedModeReason } from './bench-poll-capabilities';
import {
  DEFAULT_CITY_COUNTS, DEFAULT_CONCURRENCY, DEFAULT_DURATION_MS, DEFAULT_ORDER_COUNTS,
  DEFAULT_TIMEOUT_MS, POLL_BENCH, parseModeList, parseNumberList,
  type PollCapabilities, type PollGroupConfig, type PollMode,
} from './bench-poll-config';
import { assertDedicatedPollDatabase } from './bench-poll-db';
import { fixtureTag, seedPollFixture, type PollFixtureSet } from './bench-poll-fixture';
import { loginPollAgent, measurePollGroup, warmupPollApi } from './bench-poll-workload';
import { withBenchApi } from './bench-support';

interface CliOptions {
  smoke: boolean;
  cityCounts: number[];
  orderCounts: number[];
  modes: PollMode[];
  concurrency: number[];
  durationMs: number;
  timeoutMs: number;
  batchData?: Record<string, unknown>;
}

function readOptions(): CliOptions {
  const { values } = parseArgs({
    options: {
      smoke: { type: 'boolean' },
      cities: { type: 'string' },
      orders: { type: 'string' },
      modes: { type: 'string' },
      concurrency: { type: 'string' },
      'duration-ms': { type: 'string' },
      'timeout-ms': { type: 'string' },
      'batch-data': { type: 'string' },
    },
  });
  const smoke = values.smoke === true;
  const durationMs = Number(values['duration-ms'] ?? (smoke ? 2500 : DEFAULT_DURATION_MS));
  const timeoutMs = Number(values['timeout-ms'] ?? (smoke ? 5000 : DEFAULT_TIMEOUT_MS));
  assert.ok(Number.isFinite(durationMs) && durationMs >= 100, '--duration-ms 须 >= 100');
  assert.ok(Number.isFinite(timeoutMs) && timeoutMs >= 500, '--timeout-ms 须 >= 500');
  let batchData: Record<string, unknown> | undefined;
  if (values['batch-data'] !== undefined) {
    const parsed = JSON.parse(values['batch-data']) as unknown;
    assert.ok(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), '--batch-data 须为 JSON 对象');
    batchData = parsed as Record<string, unknown>;
  }
  return {
    smoke,
    cityCounts: smoke ? [1, 35] : parseNumberList(values.cities as string | undefined, DEFAULT_CITY_COUNTS),
    orderCounts: smoke ? [0, 3] : parseNumberList(values.orders as string | undefined, DEFAULT_ORDER_COUNTS, 0),
    modes: smoke ? ['full'] : parseModeList(values.modes as string | undefined),
    concurrency: smoke ? [1, 8] : parseNumberList(values.concurrency as string | undefined, DEFAULT_CONCURRENCY),
    durationMs,
    timeoutMs,
    batchData,
  };
}

function buildGroups(options: CliOptions, capabilities: PollCapabilities): { groups: PollGroupConfig[]; skipped: Array<{ mode: PollMode; reason: string }> } {
  const groups: PollGroupConfig[] = [];
  const skipped: Array<{ mode: PollMode; reason: string }> = [];
  for (const mode of options.modes) {
    const reason = unsupportedModeReason(mode, capabilities);
    if (reason) {
      skipped.push({ mode, reason });
      continue;
    }
    for (const cities of options.cityCounts) {
      for (const orders of options.orderCounts) {
        const conc = mode === 'batch' ? [1] : options.concurrency;
        for (const concurrency of conc) {
          groups.push({ cities, orders, mode, concurrency });
        }
      }
    }
  }
  return { groups, skipped };
}

async function resetPoolStats(resetFile: string, ackFile: string): Promise<void> {
  writeFileSync(resetFile, '1');
  const deadline = performance.now() + 2000;
  while (!existsSync(ackFile) && performance.now() < deadline) {
    await sleep(10);
  }
  if (existsSync(ackFile)) unlinkSync(ackFile);
  assert.ok(performance.now() < deadline, 'API 连接池统计重置超时');
}

async function main(): Promise<void> {
  const options = readOptions();
  const db = new pg.Pool({
    connectionString: POLL_BENCH.databaseUrl,
    max: 4,
    application_name: 'slg-bench-330',
    connectionTimeoutMillis: 5000,
  });
  const tempDir = mkdtempSync(join(tmpdir(), 'slg-bench-330-'));
  let failed = false;
  try {
    const server = await assertDedicatedPollDatabase(db);
    const tag = fixtureTag();
    let capabilities!: PollCapabilities;
    let fixtureSet!: PollFixtureSet;
    console.error('启动引导 API 并创建隔离夹具 ...');
    await withBenchApi(POLL_BENCH.apiPort, `require('./api/src/index.ts')`, {
      DATABASE_URL: POLL_BENCH.databaseUrl,
    }, async () => {
      capabilities = await detectPollCapabilities(POLL_BENCH.apiPort);
      fixtureSet = await seedPollFixture(db, options.cityCounts, options.orderCounts, tag);
    });

    const { groups, skipped } = buildGroups(options, capabilities);
    console.log(JSON.stringify({
      type: 'environment',
      ticket: POLL_BENCH.ticket,
      protocol: capabilities.protocolVersion,
      node: process.version,
      postgres: server.postgres,
      maxConnections: server.maxConnections,
      capabilities,
      matrix: { cityCounts: options.cityCounts, orderCounts: options.orderCounts, modes: options.modes,
        concurrency: options.concurrency, durationMs: options.durationMs, timeoutMs: options.timeoutMs },
      fixtures: [...fixtureSet.accounts.values()].map((fixture) => ({ cities: fixture.cities, orders: fixture.orders })),
    }));
    for (const skip of skipped) {
      console.log(JSON.stringify({ type: 'skipped', ticket: POLL_BENCH.ticket, protocol: capabilities.protocolVersion, ...skip }));
    }

    const wsUrl = `ws://${POLL_BENCH.host}:${POLL_BENCH.apiPort}/ws`;
    for (const config of groups) {
      const fixtures = fixtureSet.accounts;
      const fixture = fixtures.get(`${config.cities}:${config.orders}`);
      assert.ok(fixture, `缺少夹具：${config.cities} 城 / ${config.orders} 张令`);
      const prefix = join(tempDir, `pool-${config.cities}-${config.orders}-${config.mode}-${config.concurrency}`);
      const statsFile = `${prefix}.json`;
      const resetFile = `${prefix}.reset`;
      const ackFile = `${prefix}.ack`;
      console.error(`运行 cities=${config.cities} orders=${config.orders} mode=${config.mode} concurrency=${config.concurrency}`);
      try {
        const result = await withBenchApi(POLL_BENCH.apiPort, `
          require('./scripts/bench-poll-hook.ts');
          require('./api/src/index.ts');
        `, {
          DATABASE_URL: POLL_BENCH.databaseUrl,
          POLL_POOL_STATS_FILE: statsFile,
          POLL_POOL_RESET_FILE: resetFile,
          POLL_POOL_RESET_ACK_FILE: ackFile,
        }, async () => {
          await warmupPollApi(wsUrl, fixtureSet.probe, capabilities.protocolVersion, options.timeoutMs);
          await resetPoolStats(resetFile, ackFile);
          const client = await loginPollAgent(wsUrl, fixture, capabilities.protocolVersion, options.timeoutMs);
          try {
            return await measurePollGroup({
              db,
              client,
              config,
              cityIds: fixture.cityIds,
              capabilities,
              durationMs: options.durationMs,
              timeoutMs: options.timeoutMs,
              batchData: options.batchData,
            });
          } finally {
            client.close();
            await sleep(50);
          }
        });
        let poolWait: unknown = null;
        try {
          poolWait = JSON.parse(readFileSync(statsFile, 'utf8'));
        } catch {
          poolWait = { error: 'API 子进程未写出连接池统计' };
        }
        console.log(JSON.stringify({
          type: 'poll',
          ticket: POLL_BENCH.ticket,
          protocol: capabilities.protocolVersion,
          cities: config.cities,
          orders: config.orders,
          mode: config.mode,
          concurrency: config.concurrency,
          ...result,
          poolWait,
        }));
      } catch (err) {
        failed = true;
        const message = err instanceof Error ? err.message : String(err);
        console.log(JSON.stringify({
          type: 'poll-error',
          ticket: POLL_BENCH.ticket,
          cities: config.cities,
          orders: config.orders,
          mode: config.mode,
          concurrency: config.concurrency,
          message,
        }));
        console.error(`失败：${message}`);
      }
    }
  } finally {
    await db.end().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  }
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
