// AISLG-372：两表轮流清理，每条语句独立提交。索引见 scripts/retention-indexes.sql。
import type pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';

export const REPORT_EVENT_RETAIN_DAYS = 7;
export const RETENTION_BATCH_ROWS = 1000;
export const RETENTION_MAX_BATCHES = 10;
const TABLES = ['battle_reports', 'events'] as const;
type Table = typeof TABLES[number];

export interface RetentionOptions {
  retainDays?: number;
  batchRows?: number;
  maxBatches?: number;
  budgetMs?: number;
  pauseMs?: number;
  shouldStop?: () => boolean;
  onBatch?: (table: Table, count: number, ms: number, oldest: Date | null) => void;
  onFailure?: (table: Table, error: unknown) => void;
}

export interface RetentionResult {
  battleReports: number;
  events: number;
  /** 尚有表未确认清空全部过期记录，含满批、提前停止及单表失败。 */
  truncated: boolean;
}

export async function pruneExpiredReportsAndEvents(
  q: pg.Pool | pg.PoolClient, opts: RetentionOptions = {},
): Promise<RetentionResult> {
  const batchRows = opts.batchRows ?? RETENTION_BATCH_ROWS;
  const maxBatches = opts.maxBatches ?? RETENTION_MAX_BATCHES;
  const deadline = performance.now() + (opts.budgetMs ?? 3000);
  const pause = opts.pauseMs ?? 100;
  const stop = () => performance.now() >= deadline || opts.shouldStop?.();
  const result = { battleReports: 0, events: 0, truncated: true };
  if (stop()) return result;
  // 保留 PostgreSQL 的微秒精度。固定截止时刻，避免长轮次逐批漂移。
  const { rows } = await q.query('SELECT (now() - make_interval(days => $1))::text AS cutoff',
    [opts.retainDays ?? REPORT_EVENT_RETAIN_DAYS]);
  const pending = new Set<Table>(TABLES);
  let failed = false;
  let first = true;
  for (let round = 0; round < maxBatches && pending.size; round++) {
    for (const table of pending) {
      if (stop()) return result;
      if (!first && pause > 0) {
        await sleep(Math.min(pause, deadline - performance.now()));
        if (stop()) return result;
      }
      first = false;
      const start = performance.now();
      try {
        // 只拼接固定表名。按时间选取并复核到期条件，ID 与时间乱序时也不误删。
        const batch = await q.query<{ n: number; oldest: Date | null }>(
          `WITH expired AS (
             SELECT id FROM ${table} WHERE created_at < $1::timestamptz
             ORDER BY created_at, id LIMIT $2
           ), removed AS (
             DELETE FROM ${table} t USING expired e
             WHERE t.id = e.id AND t.created_at < $1::timestamptz RETURNING t.created_at
           )
           SELECT count(*)::int AS n, min(created_at) AS oldest FROM removed`,
          [rows[0].cutoff, batchRows],
        );
        const { n, oldest } = batch.rows[0];
        result[table === 'events' ? 'events' : 'battleReports'] += n;
        if (n < batchRows) pending.delete(table);
        opts.onBatch?.(table, n, performance.now() - start, oldest);
      } catch (error) {
        if (!opts.onFailure) throw error;
        pending.delete(table);
        failed = true;
        opts.onFailure(table, error);
      }
    }
  }
  result.truncated = failed || pending.size > 0;
  return result;
}
