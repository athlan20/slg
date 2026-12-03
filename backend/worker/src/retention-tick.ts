// 战报与事件保留期清理（AISLG-285）：启动后几分钟跑一次，之后每小时一次。
// 失败只打日志，不影响其它 tick；换季进行中顺延（换季会清空这两张表）。

import type pg from 'pg';
import { pruneExpiredReportsAndEvents, REPORT_EVENT_RETAIN_DAYS } from '../../common/src/retention-db';
import { isSeasonResetting, trackWorkerJob } from './season-busy';

/** 首次运行延迟：避开启动期的迁移、建图与换季检查 */
const FIRST_DELAY_MS = 5 * 60 * 1000;
/** 之后的运行间隔 */
const INTERVAL_MS = 60 * 60 * 1000;
/** 换季进行中时的重试间隔 */
const SEASON_RETRY_MS = 60 * 1000;

export function startRetentionTimer(pool: pg.Pool): () => void {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  const schedule = (delay: number): void => {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      if (isSeasonResetting()) {
        schedule(SEASON_RETRY_MS);
        return;
      }
      void trackWorkerJob(run()).finally(() => schedule(INTERVAL_MS));
    }, delay);
  };

  const run = async (): Promise<void> => {
    try {
      const r = await pruneExpiredReportsAndEvents(pool);
      console.log(
        `retention: deleted battle_reports ${r.battleReports}, events ${r.events} (retain ${REPORT_EVENT_RETAIN_DAYS}d)${r.truncated ? ', more pending' : ''}`,
      );
    } catch (err) {
      console.error('worker retention tick failed:', err instanceof Error ? err.message : err);
    }
  };

  schedule(FIRST_DELAY_MS);
  return () => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
