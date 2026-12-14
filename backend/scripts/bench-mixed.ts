// AISLG-312：在 backend/ 运行，临时库搭建步骤见 docs/mixed-query-benchmark.md。
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import pg from 'pg';
import type { Coord } from '../common/src/fog-db';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { PROTOCOL_VERSION } from '../common/src/protocol-version';
import { RATE_LIMIT_WINDOW_MS } from '../common/src/rate-limit-config';
import { variants, type Variant } from './bench-mixed-api';
import { measure, plan, returnedTiles, type Scenario } from './bench-mixed-workload';
import { databaseStats, openBenchAgent, seedBenchAccount, withBenchApi, type BenchAccount, type OpenClient } from './bench-support';
import type { Client } from './smoke-client';

const databaseUrl = 'postgresql://slg@127.0.0.1:17312/slg_bench_312';
const accountCount = 4;

async function warm(open: OpenClient, { username, password }: BenchAccount, scenario: Scenario, fog: boolean) {
  const player = await open();
  try {
    const login = await player.request(Op.LOGIN, { username, password, asAgent: false });
    assert(login.ok, login.error?.code);
    const state = await player.request(Op.GET_STATE);
    assert(state.ok, state.error?.code);
    const home = (state.data?.cities as (Coord & { isMain: boolean })[]).find(city => city.isMain);
    assert(home && Number.isInteger(home.x) && Number.isInteger(home.y));
    const queries = plan({ x: home.x, y: home.y }, scenario);
    for (const query of queries) returnedTiles(query, await player.request(query.op, query.data), fog);
    return queries;
  } finally {
    player.close();
  }
}

async function fillQuota(count: number, request: () => Promise<ResponseFrame>) {
  assert(count >= 0);
  for (let sent = 0; sent < count; sent += 50) {
    const frames = await Promise.all(Array.from({ length: Math.min(count - sent, 50) }, request));
    for (const frame of frames) assert(frame.ok, frame.error?.code);
  }
}

async function checkTotal(agent: Client, variant: Variant) {
  const { perOp, total, detailDivisor } = variants[variant];
  const mapLimit = perOp[Op.GET_WORLD_MAP];
  const detailLimit = perOp[Op.GET_TILE];
  const points = Array.from({ length: 5 }, (_, x) => ({ x, y: 0 }));
  const summary = () => agent.request(Op.GET_TILES, { positions: points });
  const window = () => agent.request(Op.GET_WORLD_MAP, { x: 0, y: 0, w: 1, h: 1 });
  const rejected = (frame: ResponseFrame, reason: 'op' | 'total' | 'both') => {
    assert.equal(frame.error?.code, 'RATE_LIMITED');
    assert.equal(frame.rateLimit?.limitedBy, reason);
    const wait = Number(frame.data?.retryAfterMs);
    assert(wait > 0 && wait <= RATE_LIMIT_WINDOW_MS && wait % 100 === 0);
    return wait;
  };

  const first = await summary();
  assert(first.ok);
  assert.equal(first.rateLimit?.op?.remaining, mapLimit - 1);
  const detail = await agent.request(Op.GET_TILES, { detail: true, positions: [...points, points[0]] });
  assert(detail.ok);
  const remaining = detailLimit - Math.ceil(points.length / detailDivisor);
  assert.equal(detail.rateLimit?.op?.remaining, remaining);
  const single = await agent.request(Op.GET_TILE, points[0]);
  assert(single.ok);
  assert.equal(single.rateLimit?.op?.remaining, remaining - 1);
  const invalid = await agent.request(Op.GET_TILES, { detail: true, positions: [] });
  assert.equal(invalid.error?.code, 'INVALID_PARAMS');
  assert.equal(invalid.rateLimit?.op?.remaining, remaining - 2);
  assert.equal(invalid.rateLimit?.total.remaining, total - 4);

  await fillQuota(mapLimit - 1, summary);
  const mapOnly = await window();
  const opWaitMs = rejected(mapOnly, 'op');
  assert.equal(mapOnly.rateLimit?.total.remaining, total - mapLimit - 3);
  // 迷雾关时此查询不访问数据库，填总量窗口不会用额外查图放大压力。
  const filler = () => agent.request(Op.GET_VISIBLE_MARCHES);
  await fillQuota(total - mapLimit - 3, filler);
  const totalOnly = await agent.request(Op.GET_STATE);
  const totalWaitMs = rejected(totalOnly, 'total');
  const both = await window();
  const bothWaitMs = rejected(both, 'both');
  assert.equal(totalOnly.rateLimit?.total.remaining, 0);
  assert.equal(both.rateLimit?.total.remaining, 0);
  assert.equal(both.rateLimit?.op?.remaining, 0);
  console.log(JSON.stringify({ type: 'total-probe', variant, fog: false, total, mapLimit, detailLimit,
    fiveUniquePointCost: detailLimit - remaining, opWaitMs, totalWaitMs, bothWaitMs }));
}

async function main() {
  const { values } = parseArgs({ options: { smoke: { type: 'boolean' } } });
  assert(process.env.DATABASE_URL === databaseUrl, '仅接受 AISLG-312 专用临时库 DATABASE_URL');
  const db = new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
  try {
    const { rows: [server] } = await db.query(`SELECT current_setting('cluster_name') AS name,
      current_setting('server_version') AS version, inet_server_port() AS port, current_database() AS db`);
    assert.equal(server.name, 'slg_bench_312', '请先按文档启动带专用 cluster_name 的临时 PostgreSQL');
    assert.equal(server.port, 17312);
    assert.equal(server.db, 'slg_bench_312');
    await databaseStats(db);
    console.log(JSON.stringify({ type: 'environment', protocol: PROTOCOL_VERSION, node: process.version, postgres: server.version, variants }));
    const accounts: BenchAccount[] = [];
    let probe: BenchAccount | undefined;
    const scenarios: Scenario[] = values.smoke ? ['smoke'] : ['sustained', 'burst'];
    const order: Variant[] = ['current', 'candidate', 'candidate-group4'];
    for (const scenario of scenarios) {
      for (const fog of [false, true]) {
        const sequence = fog ? [...order].reverse() : order;
        for (const variant of sequence) {
          console.error(`运行 ${scenario} fog=${fog} ${variant}`);
          await withBenchApi(18312, `
            require('./scripts/bench-mixed-api.ts').configureMixedApi(${JSON.stringify(variant)}, ${fog});
            require('./api/src/index.ts');
          `, { DATABASE_URL: databaseUrl }, async open => {
            while (accounts.length < accountCount) accounts.push(await seedBenchAccount(open));
            probe ??= await seedBenchAccount(open);
            const traffic = [];
            for (const account of accounts) {
              const queries = await warm(open, account, scenario, fog);
              traffic.push({ queries, agent: await openBenchAgent(open, account.token) });
            }
            await measure(db, traffic, variant, fog, scenario);
            if (!fog && scenario !== 'sustained') {
              await checkTotal(await openBenchAgent(open, probe.token), variant);
            }
          });
        }
      }
    }
  } finally {
    await db.end();
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
