# AISLG-362 行军调度与逾期排查

Worker 在现有 `march_batch` 分钟行中记录调度信息。时间单位均为毫秒，归属分钟按批次结束时间。设置 `DIAG_LOG=0` 启动时关闭采集，到期探针继续使用 EXISTS。没有可领取行军的成功轮次仍不写统计，失败批次单独看 `outcome='error'`。

## 如何解释

- `batch_gap_ms` 是两次相邻行军调用的开始时间差，含上一批耗时、其他任务和正常空闲时间。首次没有间隔，求平均用 `batch_gap_samples.sum` 作分母。进程重启后重新计时。
- `ticks_without_batch` 是期间未调用行军的主循环轮次，含无到期任务和换季。`timer_lag_ms` 取期间定时器相邻回调间隔超过配置周期的最大值，`skipped_ticks` 是回调时上轮未结束而跳过的次数。回调晚到和忙时跳过可同时发生。
- `other_work_ms` 累计上一批结束至本次调用之间主循环内的非行军步骤耗时，包含其等待时间。首批从进程首次主循环算起。`before_batch_ms` 只计本轮开始至发起本批，包含在前者中。独立定时任务与后台刷新不单独归因。
- `due_at_probe` 是本轮探针时刻已到期的行军数量，51 表示至少 51 队。`over_batch_limit` 为 1 表示当时超过单批容量，`full_batch` 为 1 表示随后实际领到 50 队。复用原探针 SQL，按到期条件限取 51 条，不新增查询或行锁。探针失败时记录 `probe_fallback`，不把未知积压记作零。探针与实际领取存在时间差，且领取会跳过锁定行，因此不能直接相减求剩余数。
- `start_overdue_ms` 是本批最早领取的行军在借连接之前已逾期多久，负值归零。与 `overdue_ms` 一样取 Worker 时钟与数据库到达时间之差，受时钟偏差影响。若批次开始已逾期，先看探针积压、定时器跳过和其他任务占用。若在批次中才出现显著逾期，检查 `pool_ms`、`transaction_ms` 与 `sampled_lock_ms`。通知在提交后发送，其耗时可能推迟下一轮。

## 只读查询

按分钟找峰值。各列最大值可能属于不同批次，不能直接相加或相减。现有慢样本按批次执行时长或死锁留存，调度晚到但执行很快的批次可能仅有聚合数据。

```sql
SELECT minute, outcome, sum(n) AS batches,
       round(sum((metrics #>> '{batch_gap_ms,sum}')::numeric)
         / nullif(sum((metrics #>> '{batch_gap_samples,sum}')::numeric), 0), 1) AS avg_gap_ms,
       max((metrics #>> '{timer_lag_ms,max}')::numeric) AS max_timer_lag_ms,
       sum((metrics #>> '{skipped_ticks,sum}')::int) AS skips,
       max((metrics #>> '{other_work_ms,max}')::numeric) AS max_other_work_ms,
       max((metrics #>> '{before_batch_ms,max}')::numeric) AS max_before_batch_ms,
       max((metrics #>> '{due_at_probe,max}')::int) AS peak_due_capped,
       sum((metrics #>> '{over_batch_limit,sum}')::int) AS over_limit_probes,
       max((metrics #>> '{start_overdue_ms,max}')::numeric) AS max_start_overdue_ms,
       max((metrics #>> '{overdue_ms,max}')::numeric) AS max_overdue_ms,
       max((metrics #>> '{transaction_ms,max}')::numeric) AS max_tx_ms
FROM api_performance_stats
WHERE minute >= now() - interval '1 hour' AND op = 'march_batch' AND metrics ? 'before_batch_ms'
GROUP BY minute, outcome ORDER BY minute DESC, outcome;
```
