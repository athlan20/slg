import type pg from 'pg';
import { buffer } from './perf';
import { diagEnabled, diagLogThrottled } from './diag-log';

// 新建独立表，不参与游戏事务、赛季清理或启动依赖。两个进程可同时启动。
export const PERF_SCHEMA = `
SET LOCAL lock_timeout = '2s';
SELECT pg_advisory_xact_lock(354, 1);
CREATE TABLE IF NOT EXISTS public.api_performance_stats (
  minute timestamptz NOT NULL, op text NOT NULL, role text NOT NULL,
  outcome text NOT NULL, n integer NOT NULL, metrics jsonb NOT NULL, slow jsonb NOT NULL
);
ALTER TABLE public.api_performance_stats ADD COLUMN IF NOT EXISTS internal_samples jsonb;
CREATE INDEX IF NOT EXISTS idx_perf_minute ON public.api_performance_stats (minute);
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='slgreader') THEN
    GRANT SELECT ON public.api_performance_stats TO slgreader;
  END IF;
END $$;`;

export interface PerfMetric {
  sum: number;
  avg: number;
  max: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface PerfStatRow {
  minute: string;
  op: string;
  role: string;
  outcome: string;
  n: number;
  metrics: Record<string, Record<string, number>>;
  slow: unknown[];
  internal_samples: unknown[];
}

export function startPerfReporter(pool: pg.Pool, extraDrain?: (before: number) => PerfStatRow[]) {
  if (!diagEnabled()) return async () => {};
  let ready = false;
  let pending: Promise<void> | undefined;
  async function write(final: boolean) {
    try {
      if (!ready) {
        await pool.query(PERF_SCHEMA);
        ready = true;
      }
      const before = final ? Infinity : Math.floor(Date.now() / 60000) * 60000;
      const rows: PerfStatRow[] = buffer.drain(before);
      if (extraDrain) {
        rows.push(...extraDrain(before));
      }
      if (rows.length) {
        await pool.query(`INSERT INTO public.api_performance_stats (minute,op,role,outcome,n,metrics,slow,internal_samples)
          SELECT minute,op,role,outcome,n,metrics,slow,internal_samples FROM jsonb_to_recordset($1::jsonb)
          AS r(minute timestamptz,op text,role text,outcome text,n integer,metrics jsonb,slow jsonb,internal_samples jsonb)`,
          [JSON.stringify(rows)]);
      }
      await pool.query("DELETE FROM public.api_performance_stats WHERE minute < now() - interval '7 days'");
    } catch (err) {
      ready = false;
      diagLogThrottled('perf-store', 60000, 'perf-store', 'write failed code=' + (err as {code?:string})?.code, 'warn');
    }
  }
  function flush() {
    if (!pending) pending = write(false).finally(() => { pending = undefined; });
  }
  flush();
  const timer = setInterval(flush, 60000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await pending;
    await write(true);
  };
}
