-- AISLG-372 / AISLG-394 / AISLG-411。用 psql 单独执行，不在事务或启动迁移内运行。
\set ON_ERROR_STOP on
SET lock_timeout = '5s';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_retention ON public.events (created_at, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_high_freq_retention
  ON public.events (created_at, id)
  WHERE type IN ('march_started', 'march_completed');
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_battle_reports_retention ON public.battle_reports (created_at, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_marches_retention
  ON public.marches (resolved_at, id)
  WHERE status IN ('arrived', 'returned', 'completed')
    AND resolved_at IS NOT NULL
    AND fog_recorded_at IS NOT NULL;
RESET lock_timeout;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (VALUES ('events'),('battle_reports')) t(name)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_index i
      WHERE i.indexrelid = to_regclass('public.idx_' || name || '_retention')
        AND i.indrelid = to_regclass('public.' || name)
        AND i.indisvalid AND i.indpred IS NULL AND i.indnkeyatts = 2
        AND pg_get_indexdef(i.indexrelid, 1, true) = 'created_at'
        AND pg_get_indexdef(i.indexrelid, 2, true) = 'id'
    )
  ) THEN RAISE EXCEPTION 'retention index missing, invalid or unexpected';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('public.idx_events_high_freq_retention')
      AND i.indrelid = to_regclass('public.events')
      AND i.indisvalid AND i.indpred IS NOT NULL AND i.indnkeyatts = 2
      AND pg_get_indexdef(i.indexrelid, 1, true) = 'created_at'
      AND pg_get_indexdef(i.indexrelid, 2, true) = 'id'
  ) THEN RAISE EXCEPTION 'events high freq retention index missing, invalid or unexpected';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('public.idx_marches_retention')
      AND i.indrelid = to_regclass('public.marches')
      AND i.indisvalid AND i.indpred IS NOT NULL AND i.indnkeyatts = 2
      AND pg_get_indexdef(i.indexrelid, 1, true) = 'resolved_at'
      AND pg_get_indexdef(i.indexrelid, 2, true) = 'id'
  ) THEN RAISE EXCEPTION 'marches retention index missing, invalid or unexpected';
  END IF;
END $$;
