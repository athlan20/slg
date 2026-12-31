-- AISLG-377：API 出征（MARCH）按分钟分阶段耗时对比（只读聚合 SQL）
-- 表：api_performance_stats（op = 'march'）
--
-- 口径说明（与 backend/api/src/march-phase-timing.ts 的 MARCH_DISJOINT_PHASES 保持一致）：
-- 1. 按 (minute, role, outcome) 汇总，兼容多实例行：阶段均值 = sum(metrics->k->sum) / sum(n)。
--    （未出现该阶段的请求在该指标的 sum 中按 0 计入，与 metrics.<k>.avg = sum/n 口径一致。）
-- 2. 父子关系（切勿重复累加）：
--    - city_ms【父】包含 city_lock_ms + snapshot_ms + production_ms【子】以及其间微量胶水开销。
--    - 不重叠求和（covered_ms）只累加 MARCH_DISJOINT_PHASES：
--      queue_ms + pool_ms + city_ms + check_ms + tile_lock_ms + target_ms + visibility_ms
--      + hero_ms + army_ms + cargo_ms + insert_ms + event_ms + decree_ms + commit_ms
--      + error_state_ms + response_ms
--    - uncovered_ms = GREATEST(0, total_ms - covered_ms)。
--    - 说明：拒绝路径若触发 loadMarchErrorCity，其内部新事务的 cities FOR UPDATE 与 COMMIT
--      会同时落入 error_state_ms 与 commit_ms（仅 outcome='error' 可能微量重叠）；
--      outcome='ok' 路径无重叠。
-- 3. 结果分类（保留历史口径）：
--    - ok：成功
--    - error：失败（internal_err_n = error_internal 次数；business_reject_n = n - internal_err_n）
--    - limited：限流拒绝（不计 total_ms）
-- 4. 默认查最近 24 小时；排查历史窗口（如 12-30 08:00–09:00 vs 上线初期）可替换 WHERE 时间范围。

WITH agg AS (
  SELECT
    minute,
    role,
    outcome,
    SUM(n)::bigint AS n,
    SUM(COALESCE((metrics #>> '{error_internal,sum}')::numeric, 0))::bigint AS internal_err_n,
    SUM(COALESCE((metrics #>> '{rollbacks,sum}')::numeric, 0))::bigint AS rollbacks,
    SUM(COALESCE((metrics #>> '{deadlocks,sum}')::numeric, 0))::bigint AS deadlocks,
    -- 根耗时与不重叠阶段（sum/n）
    SUM(COALESCE((metrics #>> '{total_ms,sum}')::numeric, 0)) AS total_sum,
    SUM(COALESCE((metrics #>> '{queue_ms,sum}')::numeric, 0)) AS queue_sum,
    SUM(COALESCE((metrics #>> '{pool_ms,sum}')::numeric, 0)) AS pool_sum,
    SUM(COALESCE((metrics #>> '{city_ms,sum}')::numeric, 0)) AS city_sum,
    -- city_ms 子阶段（仅供下钻，不计入 covered_ms）
    SUM(COALESCE((metrics #>> '{city_lock_ms,sum}')::numeric, 0)) AS city_lock_sum,
    SUM(COALESCE((metrics #>> '{snapshot_ms,sum}')::numeric, 0)) AS snapshot_sum,
    SUM(COALESCE((metrics #>> '{production_ms,sum}')::numeric, 0)) AS production_sum,
    -- 其余不重叠阶段
    SUM(COALESCE((metrics #>> '{check_ms,sum}')::numeric, 0)) AS check_sum,
    SUM(COALESCE((metrics #>> '{tile_lock_ms,sum}')::numeric, 0)) AS tile_lock_sum,
    SUM(COALESCE((metrics #>> '{target_ms,sum}')::numeric, 0)) AS target_sum,
    SUM(COALESCE((metrics #>> '{visibility_ms,sum}')::numeric, 0)) AS visibility_sum,
    SUM(COALESCE((metrics #>> '{hero_ms,sum}')::numeric, 0)) AS hero_sum,
    SUM(COALESCE((metrics #>> '{army_ms,sum}')::numeric, 0)) AS army_sum,
    SUM(COALESCE((metrics #>> '{cargo_ms,sum}')::numeric, 0)) AS cargo_sum,
    SUM(COALESCE((metrics #>> '{insert_ms,sum}')::numeric, 0)) AS insert_sum,
    SUM(COALESCE((metrics #>> '{event_ms,sum}')::numeric, 0)) AS event_sum,
    SUM(COALESCE((metrics #>> '{decree_ms,sum}')::numeric, 0)) AS decree_sum,
    SUM(COALESCE((metrics #>> '{commit_ms,sum}')::numeric, 0)) AS commit_sum,
    SUM(COALESCE((metrics #>> '{error_state_ms,sum}')::numeric, 0)) AS error_state_sum,
    SUM(COALESCE((metrics #>> '{response_ms,sum}')::numeric, 0)) AS response_sum,
    -- 锁等待采样（辅助诊断，可能与 sql 阶段重叠，不计入 covered_ms）
    SUM(COALESCE((metrics #>> '{sampled_lock_ms,sum}')::numeric, 0)) AS sampled_lock_sum,
    -- 读写池原始等待（辅助诊断，并发时可能大于 pool_ms，不计入 covered_ms）
    SUM(COALESCE((metrics #>> '{read_pool_ms,sum}')::numeric, 0)) AS read_pool_sum,
    SUM(COALESCE((metrics #>> '{write_pool_ms,sum}')::numeric, 0)) AS write_pool_sum
  FROM api_performance_stats
  WHERE op = 'march'
    AND minute >= now() - interval '24 hours'
  GROUP BY minute, role, outcome
),
phases AS (
  SELECT
    minute,
    role,
    outcome,
    n,
    CASE WHEN outcome = 'error' THEN n - internal_err_n ELSE 0 END AS business_reject_n,
    internal_err_n,
    rollbacks,
    deadlocks,
    CASE WHEN outcome = 'limited' THEN 0 ELSE total_sum / n END AS total_ms,
    queue_sum / n AS queue_ms,
    pool_sum / n AS pool_ms,
    city_sum / n AS city_ms,
    city_lock_sum / n AS city_lock_ms,
    snapshot_sum / n AS snapshot_ms,
    production_sum / n AS production_ms,
    check_sum / n AS check_ms,
    tile_lock_sum / n AS tile_lock_ms,
    target_sum / n AS target_ms,
    visibility_sum / n AS visibility_ms,
    hero_sum / n AS hero_ms,
    army_sum / n AS army_ms,
    cargo_sum / n AS cargo_ms,
    insert_sum / n AS insert_ms,
    event_sum / n AS event_ms,
    decree_sum / n AS decree_ms,
    commit_sum / n AS commit_ms,
    error_state_sum / n AS error_state_ms,
    response_sum / n AS response_ms,
    sampled_lock_sum / n AS sampled_lock_ms,
    read_pool_sum / n AS read_pool_ms,
    write_pool_sum / n AS write_pool_ms,
    -- 只累加 MARCH_DISJOINT_PHASES，避免 city_ms 与其子阶段重复累加
    (
      queue_sum + pool_sum + city_sum + check_sum + tile_lock_sum + target_sum
      + visibility_sum + hero_sum + army_sum + cargo_sum + insert_sum + event_sum
      + decree_sum + commit_sum + error_state_sum + response_sum
    ) / n AS covered_ms
  FROM agg
)
SELECT
  minute,
  role,
  outcome,
  n,
  business_reject_n,
  internal_err_n,
  rollbacks,
  deadlocks,
  ROUND(total_ms, 2) AS total_ms,
  ROUND(queue_ms, 2) AS queue_ms,
  ROUND(pool_ms, 2) AS pool_ms,
  ROUND(city_ms, 2) AS city_ms,
  -- 以下三项为 city_ms 子阶段，已包含在 city_ms 内
  ROUND(city_lock_ms, 2) AS city_lock_ms,
  ROUND(snapshot_ms, 2) AS snapshot_ms,
  ROUND(production_ms, 2) AS production_ms,
  ROUND(GREATEST(0, city_ms - (city_lock_ms + snapshot_ms + production_ms)), 2) AS city_other_ms,
  ROUND(check_ms, 2) AS check_ms,
  ROUND(tile_lock_ms, 2) AS tile_lock_ms,
  ROUND(target_ms, 2) AS target_ms,
  ROUND(visibility_ms, 2) AS visibility_ms,
  ROUND(hero_ms, 2) AS hero_ms,
  ROUND(army_ms, 2) AS army_ms,
  ROUND(cargo_ms, 2) AS cargo_ms,
  ROUND(insert_ms, 2) AS insert_ms,
  ROUND(event_ms, 2) AS event_ms,
  ROUND(decree_ms, 2) AS decree_ms,
  ROUND(commit_ms, 2) AS commit_ms,
  ROUND(error_state_ms, 2) AS error_state_ms,
  ROUND(response_ms, 2) AS response_ms,
  ROUND(covered_ms, 2) AS covered_ms,
  CASE
    WHEN outcome = 'limited' THEN 0
    ELSE ROUND(GREATEST(0, total_ms - covered_ms), 2)
  END AS uncovered_ms,
  ROUND(sampled_lock_ms, 2) AS sampled_lock_ms,
  ROUND(read_pool_ms, 2) AS read_pool_ms,
  ROUND(write_pool_ms, 2) AS write_pool_ms
FROM phases
ORDER BY minute DESC, role, outcome;
