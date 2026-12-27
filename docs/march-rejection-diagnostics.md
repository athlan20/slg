# AISLG-361 出征与侦察失败原因

出征和侦察在请求结束时按最终结果计数。成功与限流不计入失败。失败行的 `classified_errors.sum` 等于请求数 `n`，并且每次失败只落到一个 `error_<协议错误码小写>`。原有 `error_deploy_limit`、`error_insufficient_troops`、`error_plunder_cooldown` 和 `error_internal` 可继续查询。

- 服务端异常计入 `error_internal`。未知码或缺失码计入 `error_other`。诊断字段只由服务器协议枚举生成。
- 多次失败回包取首次原因，内部错误优先。未处理的抛错也计入内部错误。限流继续优先归入 `limited`。
- `error_state_ms` 是补查城池快照的耗时，不能加到错误次数中。新指标不回填历史数据。

以下只读查询按分钟合并多进程数据。只查看带分类标记的新版本失败行。先看 `gap` 是否为零，再查 `reasons`。区分掠夺冷却、兵力不足等规则拒绝和 `error_internal`，不要把所有拒绝都当作系统故障。

```sql
WITH failures AS (
  SELECT minute, op, role, n, metrics
  FROM api_performance_stats
  WHERE minute >= now() - interval '1 hour'
    AND op IN ('march', 'scout') AND outcome = 'error'
    AND metrics ? 'classified_errors'
), totals AS (
  SELECT minute, op, role, sum(n) AS failed
  FROM failures GROUP BY minute, op, role
), counts AS (
  SELECT minute, op, role, k, sum((v->>'sum')::bigint) AS hits
  FROM failures CROSS JOIN LATERAL jsonb_each(metrics) AS e(k, v)
  WHERE k ~ '^error_' AND k <> 'error_state_ms'
  GROUP BY minute, op, role, k
)
SELECT minute, op, role, failed, failed - coalesce(sum(hits), 0) AS gap,
       jsonb_object_agg(k, hits) FILTER (WHERE k IS NOT NULL) AS reasons
FROM totals LEFT JOIN counts USING (minute, op, role)
GROUP BY minute, op, role, failed
ORDER BY minute DESC, op, role;
```
