// AISLG-330：专用临时库安全校验、pg_stat_statements 差值与连接池活动采样。

import assert from 'node:assert/strict';
import type pg from 'pg';
import { POLL_BENCH } from './bench-poll-config';

export interface DbStatementStats {
  calls: number;
  ms: number;
  hit: number;
  read: number;
  dirty: number;
  wal: number;
}

export async function pollDatabaseStats(db: pg.Pool): Promise<DbStatementStats> {
  const result = await db.query<{
    calls: number; ms: number; hit: number; read: number; dirty: number; wal: number;
  }>(`
    SELECT coalesce(sum(calls), 0)::float8 AS calls, coalesce(sum(total_exec_time), 0) AS ms,
           coalesce(sum(shared_blks_hit), 0)::float8 AS hit, coalesce(sum(shared_blks_read), 0)::float8 AS read,
           coalesce(sum(shared_blks_dirtied), 0)::float8 AS dirty, coalesce(sum(wal_bytes), 0)::float8 AS wal
    FROM pg_stat_statements
    WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND query NOT LIKE '%pg_stat_statements%'
      AND query NOT LIKE '%pg_stat_activity%'`);
  return result.rows[0];
}

export async function assertDedicatedPollDatabase(db: pg.Pool): Promise<{ postgres: string; maxConnections: number }> {
  assert.equal(process.env.DATABASE_URL, POLL_BENCH.databaseUrl, '仅接受 AISLG-330 专用临时库 DATABASE_URL');
  const { rows: [server] } = await db.query<{
    name: string; version: string; port: number; db: string; maxConnections: number;
  }>(`SELECT current_setting('cluster_name') AS name, current_setting('server_version') AS version,
             inet_server_port() AS port, current_database() AS db,
             current_setting('max_connections')::int AS "maxConnections"`);
  assert.equal(server.name, POLL_BENCH.clusterName, '临时集群 cluster_name 必须为 slg_bench_330');
  assert.equal(server.port, POLL_BENCH.pgPort, '临时集群端口必须为 17330');
  assert.equal(server.db, POLL_BENCH.databaseName, '数据库名必须为 slg_bench_330');
  const ext = await db.query(`SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements'`);
  assert.equal(ext.rowCount, 1, '专用临时库须启用 pg_stat_statements');
  return { postgres: server.version, maxConnections: server.maxConnections };
}

export interface ActivityAppMetrics {
  samples: number;
  avgActive: number;
  maxActive: number;
  avgTotal: number;
  maxTotal: number;
  maxIdle: number;
}

export interface ActivitySampler {
  stop: () => Promise<{ samples: number; byApp: Record<string, ActivityAppMetrics>; peakActive: number; peakTotal: number }>;
}

/** 每 intervalMs 抓一次 pg_stat_activity，统计 API 各连接池同时活跃 / 已建连接峰值。 */
export function startActivitySampler(db: pg.Pool, intervalMs = 250): ActivitySampler {
  interface Acc { ticks: number; activeSum: number; totalSum: number; maxActive: number; maxTotal: number; maxIdle: number }
  const acc = new Map<string, Acc>();
  let samples = 0;
  let inFlight: Promise<void> | null = null;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (stopped && inFlight === null) return;
    try {
      const res = await db.query<{ app: string; state: string | null; n: number }>(`
        SELECT coalesce(application_name, '') AS app, state, count(*)::int AS n
        FROM pg_stat_activity
        WHERE datname = current_database() AND application_name LIKE 'slg-api%'
        GROUP BY application_name, state`);
      samples += 1;
      const perApp = new Map<string, { active: number; total: number; idle: number }>();
      for (const row of res.rows) {
        const rec = perApp.get(row.app) ?? { active: 0, total: 0, idle: 0 };
        rec.total += row.n;
        if (row.state === 'active') rec.active += row.n;
        if (row.state === 'idle') rec.idle += row.n;
        perApp.set(row.app, rec);
      }
      for (const [app, rec] of perApp) {
        const cur = acc.get(app) ?? { ticks: 0, activeSum: 0, totalSum: 0, maxActive: 0, maxTotal: 0, maxIdle: 0 };
        cur.ticks += 1;
        cur.activeSum += rec.active;
        cur.totalSum += rec.total;
        cur.maxActive = Math.max(cur.maxActive, rec.active);
        cur.maxTotal = Math.max(cur.maxTotal, rec.total);
        cur.maxIdle = Math.max(cur.maxIdle, rec.idle);
        acc.set(app, cur);
      }
    } catch {
      // 采样查询失败不影响压测主流程
    }
  };

  const timer = setInterval(() => {
    inFlight = tick().finally(() => { inFlight = null; });
  }, intervalMs);
  timer.unref?.();

  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      if (inFlight) await inFlight;
      const byApp: Record<string, ActivityAppMetrics> = {};
      let peakActive = 0;
      let peakTotal = 0;
      for (const [app, cur] of acc) {
        const ticks = Math.max(1, cur.ticks);
        byApp[app] = {
          samples: cur.ticks,
          avgActive: Number((cur.activeSum / ticks).toFixed(2)),
          maxActive: cur.maxActive,
          avgTotal: Number((cur.totalSum / ticks).toFixed(2)),
          maxTotal: cur.maxTotal,
          maxIdle: cur.maxIdle,
        };
        peakActive = Math.max(peakActive, cur.maxActive);
        peakTotal = Math.max(peakTotal, cur.maxTotal);
      }
      return { samples, byApp, peakActive, peakTotal };
    },
  };
}
