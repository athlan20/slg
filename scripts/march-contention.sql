-- AISLG-402. psql -X "service=slg_prod_ro" -f scripts/march-contention.sql
-- 重查上线窗口传 -v start_at='2027-01-01 17:09+08' -v end_at='2027-01-01 17:23+08'。
-- 输出仅含固定操作、角色、时间和数值。用 psql -X -o PATH 保存输出，保留期为 7 天。
\set ON_ERROR_STOP on
\if :{?start_at}
\else
\set start_at '2026-12-31 15:18+08'
\endif
\if :{?end_at}
\else
\set end_at '2026-12-31 17:48+08'
\endif

BEGIN READ ONLY;
SET LOCAL timezone = 'Asia/Shanghai';
SET LOCAL statement_timeout = '15s';

-- 正常响应的 n、加权均值和整个窗口的最大值。受限与失败另计。
SELECT op, outcome, sum(n) AS n,
       round(sum((metrics #>> '{total_ms,sum}')::numeric) / sum(n),2) AS avg_ms,
       max((metrics #>> '{total_ms,max}')::numeric) AS max_ms,
       sum((metrics #>> '{over_batch_limit,sum}')::bigint) AS over_limit,
       sum((metrics #>> '{deadlocks,sum}')::bigint) AS deadlocks
FROM api_performance_stats
WHERE minute >= :'start_at'::timestamptz AND minute < :'end_at'::timestamptz
  AND op IN ('march', 'batch_march', 'tiles_detail', 'march_batch')
GROUP BY op, outcome ORDER BY op, outcome;

-- 逐分钟时间线。峰值可能来自不同样本，阶段存在重叠。
SELECT minute, op, outcome, sum(n) AS n,
       round(sum((metrics #>> '{total_ms,sum}')::numeric) / sum(n),2) AS avg_ms,
       max((metrics #>> '{total_ms,max}')::numeric) AS max_ms,
       max((metrics #>> '{pool_ms,max}')::numeric) AS pool_peak_ms,
       max((metrics #>> '{sampled_lock_ms,max}')::numeric) AS sampled_lock_peak_ms,
       max((metrics #>> '{transaction_ms,max}')::numeric) AS transaction_peak_ms,
       max((metrics #>> '{other_work_ms,max}')::numeric) AS other_work_peak_ms,
       max((metrics #>> '{timer_lag_ms,max}')::numeric) AS timer_lag_peak_ms,
       max((metrics #>> '{start_overdue_ms,max}')::numeric) AS start_overdue_peak_ms,
       max((metrics #>> '{overdue_ms,max}')::numeric) AS overdue_peak_ms,
       max((metrics #>> '{due_at_probe,max}')::int) AS due_peak_capped,
       sum((metrics #>> '{over_batch_limit,sum}')::bigint) AS over_limit
FROM api_performance_stats
WHERE minute >= :'start_at'::timestamptz AND minute < :'end_at'::timestamptz
  AND op IN ('march', 'batch_march', 'tiles_detail', 'march_batch')
GROUP BY minute, op, outcome ORDER BY minute, op, outcome;

-- 诊断采样按操作和分钟汇总。process_health 的探针与事件循环采样频率不同。
SELECT minute, op, role, k, sum((v->>'sum')::numeric) AS metric_sum, max((v->>'max')::numeric) AS metric_max
FROM api_performance_stats
CROSS JOIN LATERAL jsonb_each(metrics) AS entries(k, v)
WHERE minute >= :'start_at'::timestamptz AND minute < :'end_at'::timestamptz
  AND op IN ('march', 'batch_march', 'tiles_detail', 'march_batch', 'process_health')
  AND k ~ '^(db_observed_[a-z_]+_ticks|db_blocked_by_[a-z_]+_ticks|db_sample_errors|sample_errors|db_probe_[a-z_]+|event_loop_window_[a-z_]+|((read|write)_)?pool_(full_checkouts|waiting_at_checkout)|sql_(elapsed|max)_ms|sql_calls)$'
GROUP BY minute, op, role, k ORDER BY minute, op, role, k;

-- 每操作取全窗口最值得对照的五个样本。仅投影指标白名单里的数值。
WITH samples AS (
  SELECT minute, op, outcome, sample, row_number() OVER (PARTITION BY op ORDER BY
    (sample->>'deadlocks')::numeric DESC NULLS LAST,
    greatest((sample->>'total_ms')::numeric, (sample->>'start_overdue_ms')::numeric,
             (sample->>'overdue_ms')::numeric) DESC NULLS LAST, minute) AS rank
  FROM api_performance_stats
  CROSS JOIN LATERAL jsonb_array_elements(slow) AS items(sample)
  WHERE minute >= :'start_at'::timestamptz AND minute < :'end_at'::timestamptz
    AND op IN ('march', 'batch_march', 'tiles_detail', 'march_batch')
)
SELECT minute, op, outcome,
       to_timestamp((sample->>'started_at_ms')::numeric / 1000) AS started_at,
       to_timestamp((sample->>'finished_at_ms')::numeric / 1000) AS finished_at,
       (SELECT jsonb_object_agg(k, round((v #>> '{}')::numeric, 2))
        FROM jsonb_each(sample) AS values(k, v)
        WHERE jsonb_typeof(v) = 'number' AND k ~
          '^((total|transaction|notify|overdue|start_overdue|before_batch|other_work|timer_lag|city_lock|tile_lock|production|reserve|commit|event|queue|sampled_lock|pool|read_pool|write_pool|response|slowest)_ms|cities|marches|points|batch_size|over_batch_limit|due_at_probe|skipped_ticks|unsampled|sample_errors|deadlocks|wait_(stage_)?ms_[a-z_]+|task_[a-z_]+_max_ms|db_[a-z_]+_(ticks|errors)|((read|write)_)?pool_(full_checkouts|waiting_at_checkout)|sql_(calls|(elapsed|max|slow)_ms(_[a-z_]+)?))$') AS metrics
FROM samples WHERE rank <= 5 ORDER BY minute, op, rank;

COMMIT;
