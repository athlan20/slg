// AISLG-405：隔离库中对照迷雾快照复用前后的查询、行数和服务端请求延时。
import assert from 'node:assert/strict';
import path from 'node:path';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { createTempDatabase } from './season-test-db';

type FogViews = typeof import('../api/src/fog-view');
type FogConfig = typeof import('../common/src/fog-config');

const ROOT = path.resolve(__dirname, '..');
const WARMUP = 30;
const SAMPLES = 150;
const HOSTS = ['localhost', '127.0.0.1', '[::1]'];

async function main() {
  const baseUrl = new URL(process.env.BENCH_DATABASE_URL ?? '');
  assert(HOSTS.includes(baseUrl.hostname), '仅使用临时 PostgreSQL 集群');
  const baseline = process.argv[2];
  assert(baseline, '请传入 0dd522c 基线 worktree 的绝对路径');
  const tmp = await createTempDatabase(baseUrl.toString(), 'bench_seen_405');
  const pool = new pg.Pool({ connectionString: tmp.url });
  try {
    await ensureSchema(pool);
    const [observer, owner] = (await pool.query(
      "INSERT INTO accounts(username,password_hash) VALUES ('observer','x'),('owner','x') RETURNING id",
    )).rows;
    const [city] = (await pool.query(
      "INSERT INTO cities(account_id,name,gold,wood,food,x,y) VALUES ($1,'Observer',1,1,1,500,500),($2,'Owner',1,1,1,800,800) RETURNING id",
      [observer.id, owner.id],
    )).rows.slice(1);
    await pool.query(`INSERT INTO world_tiles(x,y,kind,terrain,level,owner_city_id)
      SELECT x,y,'wilderness','plain',1,CASE WHEN x BETWEEN 501 AND 510 AND y BETWEEN 500 AND 509 THEN $1::uuid END
      FROM generate_series(0,999) x CROSS JOIN generate_series(0,999) y`, [city.id]);
    await pool.query('ANALYZE world_tiles');
    const points = Array.from({ length: 100 }, (_, i) => ({ x: 501 + i % 10, y: 500 + Math.floor(i / 10) }));
    const one = points[0];
    console.log(JSON.stringify({ tiles: 1_000_000, warmup: WARMUP, samples: SAMPLES, workers: 1 }));

    for (const [version, backend] of [
      ['baseline', path.join(path.resolve(baseline), 'backend')], ['candidate', ROOT],
    ]) {
      const views: FogViews = await import(path.join(backend, 'api/src/fog-view.ts'));
      const config: FogConfig = await import(path.join(backend, 'common/src/fog-config.ts'));
      config.setFogEnabledCache(true);
      const cases = {
        window: () => views.loadFogWindow(observed, observer.id, 501, 500, 10, 10),
        summary: () => views.loadFogWindow(observed, observer.id, points),
        detail: () => views.loadFogTileDetail(observed, observer.id, one.x, one.y),
        batchDetail: () => views.loadFogTileDetails(observed, observer.id, points),
      };
      let counters = fresh();
      const observed = {
        async connect() {
          const client = await pool.connect();
          return {
            async query(sql: string, params?: unknown[]) {
              const result = await client.query(sql, params);
              counters.sql++;
              if (/^\s*SELECT\b[\s\S]*?FROM fog_seen\b/i.test(sql)) counters.historyRows += result.rowCount ?? 0;
              if (sql.includes('JOIN world_tiles wt ON wt.x = t.x')) {
                counters.factSql++;
                counters.factRows += result.rowCount ?? 0;
              }
              if (/^\s*(?:DELETE FROM|INSERT INTO) fog_seen\b/i.test(sql)) counters.writeRows += result.rowCount ?? 0;
              return result;
            },
            release: () => client.release(),
          };
        },
      } as unknown as pg.Pool;

      for (const [mode, request] of Object.entries(cases)) {
        // 重新填满历史状态后再采样，初始化与变更夹具写入不计入请求。
        await views.loadFogWindow(pool, observer.id, 501, 500, 10, 10);
        const samples: number[] = [];
        for (let i = 0; i < WARMUP + SAMPLES; i++) {
          if (mode === 'detail') {
            if (i % 10 === 0) await pool.query(
              'UPDATE world_tiles SET level=3-level WHERE x=$1 AND y=$2', [one.x, one.y],
            );
          } else {
            await pool.query('UPDATE world_tiles SET level=3-level WHERE x=$1 AND y BETWEEN 500 AND 509', [501 + i % 10]);
          }
          if (i === WARMUP) counters = fresh();
          const start = performance.now();
          await request();
          if (i >= WARMUP) samples.push(performance.now() - start);
        }
        samples.sort((a, b) => a - b);
        console.log(JSON.stringify({
          version, mode, samples: samples.length, updateRatio: 0.1, ...counters,
          p95Ms: Number(samples[Math.ceil(samples.length * .95) - 1].toFixed(2)),
        }));
      }
    }
  } finally {
    await pool.end();
    await tmp.drop();
  }
}

function fresh() {
  return { sql: 0, historyRows: 0, factSql: 0, factRows: 0, writeRows: 0 };
}

main().catch(error => { console.error(error); process.exitCode = 1; });
