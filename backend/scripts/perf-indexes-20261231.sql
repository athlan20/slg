-- AISLG-395。用 psql 单独执行，不在事务或启动迁移内运行。
\set ON_ERROR_STOP on
SET lock_timeout = '5s';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_marches_marching_xy ON public.marches (x, y) WHERE status = 'marching';
RESET lock_timeout;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('public.idx_marches_marching_xy')
      AND i.indrelid = to_regclass('public.marches')
      AND i.indisvalid
      AND i.indnkeyatts = 2
      AND pg_get_indexdef(i.indexrelid, 1, true) = 'x'
      AND pg_get_indexdef(i.indexrelid, 2, true) = 'y'
      AND pg_get_expr(i.indpred, i.indrelid) = '(status = ''marching''::text)'
  ) THEN
    RAISE EXCEPTION 'idx_marches_marching_xy missing, invalid or unexpected';
  END IF;
END $$;
