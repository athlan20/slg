// AISLG-384：小地图总览 includeNpc=false（网页）与缺省完整模式的隔离压测对比。
// 仅接受本机专用临时库 slg_bench_384；脚本会清空该库业务表并生成 10k 城池 / 20k 快照 / 1k 视野来源夹具。
// 运行（backend/ 下）：
//   BENCH_DATABASE_URL=postgresql://postgres@127.0.0.1:<port>/slg_bench_384 npx tsx scripts/bench-map-overview.ts
import assert from 'node:assert/strict';
import pg from 'pg';
import type { MapOverviewResponseData } from '../common/src/protocol';
import { Op } from '../common/src/protocol';
import { setFogEnabled, setFogEnabledCache } from '../common/src/fog-config';
import type { ConnectionRegistry, ConnInfo } from '../api/src/connections';
import type { HandlerContext } from '../api/src/handlers';
import { handleGetMapOverview, loadMapOverviewBase, resetMapOverviewCache, type BaseOverviewRow } from '../api/src/map-overview';
import { fogOverviewWithSites } from '../api/src/fog-site-overview';
import type { OverviewRow } from '../api/src/fog-overview';
import { withFogRequest } from '../api/src/fog-view';
import { seedMapOverviewFixture } from './bench-map-overview-fixture';

const rawUrl = process.env.BENCH_DATABASE_URL ?? '';
assert(rawUrl, '请设置 BENCH_DATABASE_URL 指向专用临时库 slg_bench_384');
const parsed = new URL(rawUrl);
assert(
  (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') && parsed.pathname === '/slg_bench_384',
  '只允许本机专用临时库 slg_bench_384，禁止指向共用 / 开发 / 生产库',
);

const db = new pg.Pool({ connectionString: rawUrl, max: 16 });
const COLD_RUNS = 8;
const WARM_RUNS = 30;

interface Frame {
  op?: number;
  seq?: number;
  ok?: boolean;
  data?: MapOverviewResponseData;
  error?: unknown;
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2));
}

interface Counters {
  snapshotRows: number;
  seenQueries: number;
}

function wrapClient(client: pg.PoolClient, counters: Counters) {
  return {
    async query(...args: unknown[]) {
      const res = await (client.query as (...a: unknown[]) => Promise<pg.QueryResult>)(...args);
      const first = args[0];
      const sql = typeof first === 'string' ? first : ((first as { text?: string } | undefined)?.text ?? '');
      if (sql.includes('FROM fog_seen')) {
        counters.seenQueries += 1;
        counters.snapshotRows += res.rows.length;
      }
      return res;
    },
    release: (...args: unknown[]) => (client.release as (...a: unknown[]) => void)(...args),
  };
}

function wrapPool(pool: pg.Pool, counters: Counters): pg.Pool {
  return {
    async query(...args: unknown[]) {
      return (pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
    },
    async connect() {
      const client = await pool.connect();
      return wrapClient(client, counters);
    },
  } as unknown as pg.Pool;
}

async function main() {
  const fixture = await seedMapOverviewFixture(db);
  await setFogEnabled(db, true);
  setFogEnabledCache(true);
  resetMapOverviewCache();
  console.log(JSON.stringify({ fixture: fixture.counts, coldRuns: COLD_RUNS, warmRuns: WARM_RUNS }));

  const conn = { accountId: fixture.accountId, role: 'player' as const } as unknown as ConnInfo;

  async function measureMode(includeNpc: boolean, label: 'full' | 'trimmed') {
    const frames: Frame[] = [];
    const counters: Counters = { snapshotRows: 0, seenQueries: 0 };
    const pool = wrapPool(db, counters);
    const registry = {
      send: (_conn: ConnInfo, frame: Frame) => frames.push(frame),
      broadcast: () => 0,
    } as unknown as ConnectionRegistry;
    const ctx = { pool, registry } as unknown as HandlerContext;
    const data = includeNpc ? undefined : { includeNpc: false };
    const request = async (): Promise<Frame> => {
      frames.length = 0;
      await handleGetMapOverview(ctx, conn, Op.GET_MAP_OVERVIEW, 1, data);
      const frame = frames[frames.length - 1];
      assert.equal(frame.ok, true, `overview request failed: ${JSON.stringify(frame)}`);
      return frame;
    };

    const cold: number[] = [];
    counters.snapshotRows = 0;
    counters.seenQueries = 0;
    for (let i = 0; i < COLD_RUNS; i += 1) {
      resetMapOverviewCache();
      const start = performance.now();
      await request();
      cold.push(performance.now() - start);
    }
    assert.equal(counters.seenQueries, COLD_RUNS, '每次请求应只读一次 fog_seen 快照');
    const snapshotRowsRead = counters.snapshotRows / COLD_RUNS;

    resetMapOverviewCache();
    await request(); // 预热底表缓存
    counters.snapshotRows = 0;
    counters.seenQueries = 0;
    const warm: number[] = [];
    let responseBytes = 0;
    const cpu0 = process.cpuUsage();
    for (let i = 0; i < WARM_RUNS; i += 1) {
      const start = performance.now();
      const frame = await request();
      warm.push(performance.now() - start);
      if (i === 0) responseBytes = Buffer.byteLength(JSON.stringify(frame));
    }
    const cpu = process.cpuUsage(cpu0);
    const cpuMsPerRequest = (cpu.user + cpu.system) / 1000 / WARM_RUNS;

    // 单独用可计数的 VisionIndex 包一层，精确统计同口径裁剪过程中的视野判定次数。
    const base = await loadMapOverviewBase(db);
    const rows: OverviewRow[] = base.map((b: BaseOverviewRow) => ({
      x: b.x,
      y: b.y,
      kind: b.kind,
      famous: b.famous,
      owner_city_id: b.owner_city_id,
      owner_account_id: b.owner_account_id,
      owner_is_ally: false,
      owner_relation: b.owner_account_id === fixture.accountId ? 'own' : b.owner_account_id ? 'enemy' : null,
    }));
    let visionChecks = 0;
    let instrumentedSnapshotRows = 0;
    const fog = await withFogRequest(db, fixture.accountId, async (req) => {
      const vision = req.vision;
      assert(vision, '压测应开启迷雾');
      const countedVision = {
        has(x: number, y: number) {
          visionChecks += 1;
          return vision.has(x, y);
        },
      };
      const client = wrapClient(req.client, { snapshotRows: 0, seenQueries: 0 });
      let rowsRead = 0;
      const countedClient = {
        async query(...args: unknown[]) {
          const res = (await (client.query as (...a: unknown[]) => Promise<pg.QueryResult>)(...args)) as pg.QueryResult;
          const first = args[0];
          const sql = typeof first === 'string' ? first : ((first as { text?: string } | undefined)?.text ?? '');
          if (sql.includes('FROM fog_seen')) rowsRead += res.rows.length;
          return res;
        },
        release: client.release,
      };
      const out = await fogOverviewWithSites(
        { ...req, client: countedClient as unknown as pg.PoolClient, vision: countedVision },
        rows,
        { includeNpc },
      );
      instrumentedSnapshotRows = rowsRead;
      return out;
    });
    assert.equal(instrumentedSnapshotRows, snapshotRowsRead, '计数包裹与实际请求读取的快照行数应一致');
    assert.equal(fog.exploredPercent, 100);

    console.log(JSON.stringify({
      mode: label,
      includeNpc,
      coldP50Ms: percentile(cold, 0.5),
      coldP95Ms: percentile(cold, 0.95),
      warmP50Ms: percentile(warm, 0.5),
      warmP95Ms: percentile(warm, 0.95),
      responseBytes,
      outputCities: frames[frames.length - 1].data?.cities.length ?? 0,
      snapshotRowsRead,
      visionChecks,
      cpuMsPerRequest: Number(cpuMsPerRequest.toFixed(3)),
    }));
  }

  await measureMode(true, 'full');
  await measureMode(false, 'trimmed');
}

main().finally(() => db.end()).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
