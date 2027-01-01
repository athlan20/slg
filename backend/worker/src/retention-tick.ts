// 独立单连接池，定时器串行执行。换季和停机允许当前语句收尾，停止领取下一批。
import type pg from 'pg';
import { createPool } from '../../common/src/db';
import { dbErrorReason } from '../../common/src/db-diag';
import { pruneExpiredReportsAndEvents, readHighFreqEventRetainDays, readMarchRetainDays } from '../../common/src/retention-db';
import { isSeasonResetting, trackWorkerJob } from './season-busy';

const FIRST_DELAY_MS = 10 * 60_000;
const INTERVAL_MS = 5 * 60_000;
const SEASON_RETRY_MS = 60_000;

export async function runRetention(pool: pg.Pool, stopped: () => boolean) {
  const shouldStop = () => stopped() || isSeasonResetting();
  if (shouldStop()) return;
  const start = performance.now();
  const client = await pool.connect();
  try {
    // 专用连接的会话设置，不影响普通池、维护池。
    await client.query("SET statement_timeout = '2s'");
    let batches = 0;
    let maxMs = 0;
    const oldest = new Map<string, string>();
    const result = await pruneExpiredReportsAndEvents(client, {
      highFreqEventRetainDays: readHighFreqEventRetainDays(),
      marchRetainDays: readMarchRetainDays(),
      shouldStop,
      budgetMs: Math.max(0, 3000 - (performance.now() - start)),
      onBatch(table, _count, ms, date) {
        batches++;
        maxMs = Math.max(maxMs, ms);
        if (date && !oldest.has(table)) oldest.set(table, date.toISOString());
      },
      onFailure(table, err) {
        console.error(`worker retention failed table=${table} reason=${dbErrorReason(err)}`);
      },
    });
    console.log(`retention: deleted battle_reports ${result.battleReports}, events ${result.events},` +
      ` events_high_freq ${result.highFreqEvents}, marches ${result.marches}` +
      ` batches=${batches} truncated=${result.truncated} elapsed_ms=${Math.round(performance.now() - start)}` +
      ` max_batch_ms=${Math.round(maxMs)} oldest_deleted_events=${oldest.get('events') ?? '-'}` +
      ` oldest_deleted_events_high_freq=${oldest.get('events_high_freq') ?? '-'}` +
      ` oldest_deleted_reports=${oldest.get('battle_reports') ?? '-'}` +
      ` oldest_deleted_marches=${oldest.get('marches') ?? '-'}`);
    return result;
  } finally {
    client.release();
  }
}

export function startRetentionTimer(): () => Promise<void> {
  const pool = createPool('slg-retention', 1);
  let timer: NodeJS.Timeout;
  let stopped = false;
  let active: Promise<void> | undefined;
  function schedule(delay: number) {
    if (stopped) return;
    timer = setTimeout(() => {
      if (isSeasonResetting()) {
        schedule(SEASON_RETRY_MS);
        return;
      }
      active = trackWorkerJob(runRetention(pool, () => stopped))
        .then(() => undefined, err => console.error('worker retention tick failed:', dbErrorReason(err)))
        .finally(() => schedule(INTERVAL_MS));
    }, delay);
  }
  schedule(FIRST_DELAY_MS);
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await active;
    await pool.end();
  };
}
