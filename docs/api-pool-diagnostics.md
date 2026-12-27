# AISLG-359 分开排查读写池

API 在分钟统计、慢样本和 `[slow-req]` 中按实际借用的池记录等待、借用尝试和失败。
未配置独立读池时，读请求归到写池。每次借用（包括 `pool.query` 内部借用）只计一次。
`*_checkouts` 包含失败，`*_checkout_failures` 仅统计借连接失败，不含借到后执行 SQL 报错。
旧字段 `checkouts` 是两池尝试数之和，`pool_ms` 仍按请求总耗时封顶。
两池分别累计借用等待，并行时相加可能超过请求耗时。

下例按分钟合并相同操作、角色和结果的多实例数据，仅查询已有分池指标的记录。
等待均值按请求量加权，未借用该池的请求也计入分母。

```sql
SELECT minute, op, role, outcome, sum(n) AS requests,
       round(sum((metrics #>> '{read_pool_ms,sum}')::numeric) / sum(n), 2) AS read_avg_ms,
       round(sum((metrics #>> '{write_pool_ms,sum}')::numeric) / sum(n), 2) AS write_avg_ms,
       sum((metrics #>> '{read_checkouts,sum}')::bigint) AS read_attempts,
       sum((metrics #>> '{write_checkouts,sum}')::bigint) AS write_attempts,
       sum((metrics #>> '{read_checkout_failures,sum}')::bigint) AS read_failures,
       sum((metrics #>> '{write_checkout_failures,sum}')::bigint) AS write_failures
FROM api_performance_stats
WHERE minute >= now() - interval '1 hour' AND metrics ? 'read_pool_ms'
GROUP BY minute, op, role, outcome
ORDER BY minute DESC, op, role, outcome;
```
