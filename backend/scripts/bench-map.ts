// AISLG-306：从 backend/ 运行。只接受专用本地临时库，详见 docs/map-rate-benchmark.md。
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { Op } from '../common/src/protocol';
import { setFogEnabled } from '../common/src/fog-config';
import { databaseStats, openBenchAgent, percentile, seedBenchAccount, withBenchApi } from './bench-support';
import type { Client } from './smoke-client';

const url = 'postgresql://slg@127.0.0.1:17306/slg_bench_306';
assert.equal(process.env.DATABASE_URL, url, '请使用独立的 slg_bench_306 临时库');
const db = new pg.Pool({ connectionString: url });
const profiles = {
  normal: { batches: 30, interval: 2000 },
  burst: { batches: 40, interval: 300 },
};
type Profile = keyof typeof profiles;

async function measure(agents: Client[], limit: number, size: number, fog: boolean, profile: Profile) {
  const { batches, interval } = profiles[profile];
  const latency: number[] = [];
  const waits: number[] = [];
  let bytes = 0;
  let tiles = 0;
  const query = async (client: Client) => {
    const start = performance.now();
    const frame = await client.request(Op.GET_WORLD_MAP, { w: size, h: size });
    const elapsed = performance.now() - start;
    assert.equal(frame.rateLimit?.op?.limit, limit);
    bytes += Buffer.byteLength(JSON.stringify(frame));
    if (frame.ok) {
      assert.equal(frame.data?.fogEnabled, fog);
      assert.equal(frame.data?.w, size);
      tiles += (frame.data?.tiles as unknown[]).length;
      latency.push(elapsed);
    } else {
      assert.equal(frame.error?.code, 'RATE_LIMITED');
      assert.equal(frame.rateLimit?.limitedBy, 'op');
      waits.push(Number(frame.data?.retryAfterMs));
    }
  };
  const before = await databaseStats(db);
  const start = performance.now();
  // 开环定时发出，上一轮尚未完成也不延迟下一轮；模拟推送唤醒后的集中请求。
  await Promise.all(Array.from({ length: batches }, async (_, n) => {
    await sleep(n * interval);
    await Promise.all(agents.flatMap(c => Array.from({ length: 8 }, () => query(c))));
  }));
  const seconds = (performance.now() - start) / 1000;
  const after = await databaseStats(db);
  assert.equal(latency.length, agents.length * Math.min(limit, batches * 8));
  assert.equal(latency.length + waits.length, agents.length * batches * 8);
  console.log(JSON.stringify({
    profile, size, fog, limit, accounts: agents.length, seconds: +seconds.toFixed(2),
    accepted: latency.length, rejected: waits.length,
    wait50: percentile(waits, .5) ?? 0, wait95: percentile(waits, .95) ?? 0, waitMax: percentile(waits, 1) ?? 0,
    p95: percentile(latency, .95) ?? 0, max: percentile(latency, 1) ?? 0, bytes, tiles,
    sql: after.calls - before.calls, sqlMs: Math.round(after.ms - before.ms),
    dirty: after.dirty - before.dirty, wal: after.wal - before.wal,
  }));
}

async function run(limit: number, size: number, fog: boolean, profile: Profile, tokens: string[]) {
  // 新库首次启动前没有 settings 表，默认迷雾关闭。
  const { rows } = await db.query("SELECT to_regclass('public.settings') AS settings");
  if (rows[0].settings) await setFogEnabled(db, fog);
  else assert.equal(fog, false);
  // 独立 API 子进程只在内存中覆盖 Agent 地图配额，不提供生产环境开关。
  await withBenchApi(18306, `
    require('./common/src/rate-limit-config.ts').RATE_LIMIT_QUOTAS.agent.perOp[${Op.GET_WORLD_MAP}] = ${limit};
    require('./api/src/index.ts');
  `, process.env, async open => {
    while (tokens.length < 4) {
      tokens.push((await seedBenchAccount(open)).token);
    }
    const agents = await Promise.all(tokens.map(token => openBenchAgent(open, token)));
    await measure(agents, limit, size, fog, profile);
  });
}

async function main() {
  const tokens: string[] = [];
  await databaseStats(db);
  if (process.argv.includes('--smoke')) {
    await run(180, 10, false, 'burst', tokens);
    return;
  }
  for (const fog of [false, true]) {
    for (const size of [10, 20]) {
      for (const limit of size === 10 ? [180, 300] : [300, 180]) {
        await run(limit, size, fog, 'burst', tokens);
      }
    }
  }
  for (const limit of [180, 300]) await run(limit, 20, true, 'normal', tokens);
}

main().finally(() => db.end()).catch(err => { console.error(err); process.exitCode = 1; });
