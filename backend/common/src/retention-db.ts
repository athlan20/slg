// AISLG-372 / AISLG-394 / AISLG-411：战报、事件（含高频行军事件独立保留期）与终态历史行军轮流清理，
// 每条语句独立提交。索引见 scripts/retention-indexes.sql。
import type pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';

export const REPORT_EVENT_RETAIN_DAYS = 7;
export const HIGH_FREQ_EVENT_RETAIN_DAYS = 1;
export const MARCH_RETAIN_DAYS = 7;
export const RETENTION_BATCH_ROWS = 1000;
export const RETENTION_MAX_BATCHES = 10;
export const HIGH_FREQ_EVENT_TYPES = ['march_started', 'march_completed'] as const;
export const MARCH_TERMINAL_STATUSES = ['arrived', 'returned', 'completed'] as const;
const TABLES = ['battle_reports', 'events', 'events_high_freq', 'marches'] as const;
export type RetentionTable = typeof TABLES[number];

function readRetainDays(raw: string | undefined, fallback: number): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) {
    return fallback;
  }
  const value = Number(raw.trim());
  return value >= 1 && value <= 365 ? value : fallback;
}

export function readMarchRetainDays(env: NodeJS.ProcessEnv = process.env): number {
  return readRetainDays(env.MARCH_RETAIN_DAYS, MARCH_RETAIN_DAYS);
}

export function readHighFreqEventRetainDays(env: NodeJS.ProcessEnv = process.env): number {
  return readRetainDays(env.EVENTS_HIGH_FREQ_RETAIN_DAYS, HIGH_FREQ_EVENT_RETAIN_DAYS);
}

export interface RetentionOptions {
  retainDays?: number;
  highFreqEventRetainDays?: number;
  marchRetainDays?: number;
  tables?: readonly RetentionTable[];
  batchRows?: number;
  maxBatches?: number;
  budgetMs?: number;
  pauseMs?: number;
  shouldStop?: () => boolean;
  onBatch?: (table: RetentionTable, count: number, ms: number, oldest: Date | null) => void;
  onFailure?: (table: RetentionTable, error: unknown) => void;
}

export interface RetentionResult {
  battleReports: number;
  events: number;
  highFreqEvents: number;
  marches: number;
  /** 尚有表未确认清空全部过期记录，含满批、提前停止及单表失败。 */
  truncated: boolean;
}

const HIGH_FREQ_EVENTS_DELETE_SQL = `WITH expired AS (
  SELECT id FROM events
  WHERE type IN ('march_started', 'march_completed')
    AND created_at < $1::timestamptz
  ORDER BY created_at, id
  LIMIT $2
), removed AS (
  DELETE FROM events t USING expired e
  WHERE t.id = e.id
    AND t.type IN ('march_started', 'march_completed')
    AND t.created_at < $1::timestamptz
  RETURNING t.created_at
)
SELECT count(*)::int AS n, min(created_at) AS oldest FROM removed`;

const MARCH_DELETE_SQL = `WITH expired AS (
  SELECT id FROM marches
  WHERE status IN ('arrived', 'returned', 'completed')
    AND resolved_at IS NOT NULL
    AND fog_recorded_at IS NOT NULL
    AND resolved_at < $1::timestamptz
  ORDER BY resolved_at, id
  LIMIT $2
), removed AS (
  DELETE FROM marches t USING expired e
  WHERE t.id = e.id
    AND t.status IN ('arrived', 'returned', 'completed')
    AND t.resolved_at IS NOT NULL
    AND t.fog_recorded_at IS NOT NULL
    AND t.resolved_at < $1::timestamptz
  RETURNING t.resolved_at
)
SELECT count(*)::int AS n, min(resolved_at) AS oldest FROM removed`;

function tableDeleteSql(table: RetentionTable): string {
  if (table === 'marches') {
    return MARCH_DELETE_SQL;
  }
  if (table === 'events_high_freq') {
    return HIGH_FREQ_EVENTS_DELETE_SQL;
  }
  // 只拼接固定表名。按时间选取并复核到期条件，ID 与时间乱序时也不误删。
  return `WITH expired AS (
    SELECT id FROM ${table} WHERE created_at < $1::timestamptz
    ORDER BY created_at, id LIMIT $2
  ), removed AS (
    DELETE FROM ${table} t USING expired e
    WHERE t.id = e.id AND t.created_at < $1::timestamptz RETURNING t.created_at
  )
  SELECT count(*)::int AS n, min(created_at) AS oldest FROM removed`;
}

export async function pruneExpiredReportsAndEvents(
  q: pg.Pool | pg.PoolClient, opts: RetentionOptions = {},
): Promise<RetentionResult> {
  const batchRows = opts.batchRows ?? RETENTION_BATCH_ROWS;
  const maxBatches = opts.maxBatches ?? RETENTION_MAX_BATCHES;
  const deadline = performance.now() + (opts.budgetMs ?? 3000);
  const pause = opts.pauseMs ?? 100;
  const stop = () => performance.now() >= deadline || opts.shouldStop?.();
  const result: RetentionResult = { battleReports: 0, events: 0, highFreqEvents: 0, marches: 0, truncated: true };
  if (stop()) return result;
  const retainDays = opts.retainDays ?? REPORT_EVENT_RETAIN_DAYS;
  const highFreqEventRetainDays = opts.highFreqEventRetainDays ?? readHighFreqEventRetainDays();
  const marchRetainDays = opts.marchRetainDays ?? opts.retainDays ?? readMarchRetainDays();
  // 保留 PostgreSQL 的微秒精度。固定截止时刻，避免长轮次逐批漂移。
  const { rows } = await q.query<{ cutoff: string; high_freq_cutoff: string; march_cutoff: string }>(
    `SELECT (now() - make_interval(days => $1))::text AS cutoff,
            (now() - make_interval(days => $2))::text AS high_freq_cutoff,
            (now() - make_interval(days => $3))::text AS march_cutoff`,
    [retainDays, highFreqEventRetainDays, marchRetainDays],
  );
  const cutoff = rows[0].cutoff;
  const highFreqCutoff = rows[0].high_freq_cutoff;
  const marchCutoff = rows[0].march_cutoff;
  const pending = new Set<RetentionTable>(opts.tables ?? TABLES);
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
      const targetCutoff = table === 'marches'
        ? marchCutoff
        : table === 'events_high_freq'
          ? highFreqCutoff
          : cutoff;
      try {
        const batch = await q.query<{ n: number; oldest: Date | null }>(
          tableDeleteSql(table),
          [targetCutoff, batchRows],
        );
        const { n, oldest } = batch.rows[0];
        if (table === 'events') result.events += n;
        else if (table === 'events_high_freq') result.highFreqEvents += n;
        else if (table === 'battle_reports') result.battleReports += n;
        else result.marches += n;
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
