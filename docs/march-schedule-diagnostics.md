# 行军调度与逾期排查（AISLG-362 / AISLG-366）

Worker 在现有 `march_batch` 分钟行中记录调度信息。时间单位均为毫秒，归属分钟按批次结束时间。设置 `DIAG_LOG=0` 启动时关闭采集，到期探针继续使用 EXISTS。没有可领取行军的成功轮次仍不写统计，失败批次单独看 `outcome='error'`。

## 如何解释

- `batch_gap_ms` 是两次相邻行军调用的开始时间差，含上一批耗时、其他任务和正常空闲时间。首次没有间隔，求平均用 `batch_gap_samples.sum` 作分母。进程重启后重新计时。
- `ticks_without_batch` 是期间未调用行军的主循环轮次，含无到期任务和换季。`timer_lag_ms` 取期间定时器相邻回调间隔超过配置周期的最大值，`skipped_ticks` 是回调时上轮未结束而跳过的次数。回调晚到和忙时跳过可同时发生。
- `other_work_ms` 累计上一批结束至本次调用之间主循环内的非行军步骤耗时，包含其等待时间。首批从进程首次主循环算起。`before_batch_ms` 只计本轮开始至发起本批，包含在前者中。独立定时任务与后台刷新不单独归因。
- `due_at_probe` 是本轮探针时刻已到期的行军数量，51 表示至少 51 队。`over_batch_limit` 为 1 表示当时超过单批容量，`full_batch` 为 1 表示随后实际领到 50 队。复用原探针 SQL，按到期条件限取 51 条，不新增查询或行锁。探针失败时记录 `probe_fallback`，不把未知积压记作零。探针与实际领取存在时间差，且领取会跳过锁定行，因此不能直接相减求剩余数。
- `start_overdue_ms` 是本批最早领取的行军在借连接之前已逾期多久，负值归零。与 `overdue_ms` 一样取 Worker 时钟与数据库到达时间之差，受时钟偏差影响。若批次开始已逾期，先看探针积压、定时器跳过和其他任务占用。若在批次中才出现显著逾期，检查 `pool_ms`、`transaction_ms` 与 `sampled_lock_ms`。通知在提交后发送，其耗时可能推迟下一轮。

## 主循环子任务拆分（AISLG-366）

主循环里每个非行军步骤按固定标签计时，标签只取下面这些值，失败信息也只记次数，不写动态文本。任务调用仍按原顺序串行执行，异常原样抛回原有 `try/catch`，不改变日志、事务、批次和错误处理，也不新增数据库查询。

| 标签 | 对应步骤 |
|---|---|
| `season` | `processSeasonTick` |
| `due_probe` | `probeDueWork` |
| `builds` / `recruits` / `defense_crafts` | `processDueBuilds` / `processDueRecruits` / `processDueDefenseCrafts` |
| `starvation` / `topup_orders` / `redeem_attempts` / `troop_pools` | `processStarvation` / `processTopupOrders` / `processRedeemAttempts` / `processTroopPools` |
| `reserves` / `harvest_orders` / `facilities` / `research` | `processDueReserves` / `processDueHarvestOrders` / `processDueFacilities` / `processDueResearch` |
| `hero_salaries` / `hero_loyalty` / `hero_training` / `arena_rewards` | `processHeroSalaries` / `processHeroLoyalty` / `processHeroTraining` / `processArenaRewards` |
| `alliances` / `alliance_rallies` / `alliance_helps` | `processAlliances` / `processAllianceRallies` / `processAllianceHelps` |
| `inactive_territories` / `luoyang` / `famous_tenure` / `market_orders` | `processInactiveTerritories` / `processLuoyang` / `processFamousTenure` / `processMarketOrders` |
| `battlefield` / `yellow_turban` / `moving_targets` | `processBattlefield` / `processYellowTurban` / `processMovingTargets` |
| `fog_exploration` / `npc_attacks` | `processFogExploration` / `processDueNpcAttacks` |
| `stratagem_purge` / `city_transfer_expire` / `city_transfer_notify` | `purgeExpiredStratagems` / `expirePendingCityTransfers` / `notifyCityTransfer` |

时间缩放 / 迷雾 / 势力开关的后台刷新是未等待的独立任务，和独立定时器一样仍不单独归因。

每个 `march_batch` 行按标签写入以下指标（该区间内没执行的任务不写键，不补零）：

- `task_<label>_ms`：区间内该任务总耗时。与 `other_work_ms` 同窗口，上一批结束后到本批开始之间（含跨 tick，行军步骤之后的任务计入下一批）。
- `task_<label>_max_ms`：区间内该任务单次执行的最大耗时。同一标签执行多次时，用它区分单次慢和累计多。
- `task_<label>_count`：区间内执行次数。
- `task_<label>_errors`：区间内抛错次数（异常仍由原 catch 处理）。

固定标签数量固定，每个批次最多 32 组指标；慢样本仍按每桶最多 5 条保留。`DIAG_LOG=0` 时 `schedule` 为空，包装函数直接调用业务函数，不收集任何任务指标。

### 关联行军启动前的逾期

分钟聚合里的各列最大值可能来自不同批次。为保留同批关系，`march_batch` 的慢样本除原有 `total_ms >= SLOW_REQ_MS` 或死锁外，还会在调度相关分值 `max(total_ms, before_batch_ms, other_work_ms, start_overdue_ms, timer_lag_ms) >= SLOW_REQ_MS` 时保留。慢样本排序仍优先死锁，其次按该分值取前 5 条。样本里的任务指标、`before_batch_ms`、`other_work_ms`、`start_overdue_ms`、`overdue_ms` 来自同一批次，可以直接判断哪个任务拖住了这一批的行军启动；分钟聚合仍用来看整体峰值和失败次数。

## 只读查询

按分钟找峰值。各列最大值可能属于不同批次，不能直接相加或相减。现有慢样本按批次执行时长、调度延迟或死锁留存。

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

按分钟拆分每个非行军任务的耗时、单次最大耗时、执行次数和失败次数，按单次最大耗时排序定位慢任务：

```sql
SELECT minute, outcome,
       regexp_replace(k, '^task_|_(max_ms|ms|count|errors)$', '', 'g') AS task,
       max((v->>'max')::numeric) FILTER (WHERE k ~ '_max_ms$') AS max_task_ms,
       sum((v->>'sum')::numeric) FILTER (WHERE k ~ '_ms$' AND k !~ '_max_ms$') AS total_task_ms,
       sum((v->>'sum')::bigint) FILTER (WHERE k ~ '_count$') AS runs,
       sum((v->>'sum')::bigint) FILTER (WHERE k ~ '_errors$') AS errors
FROM api_performance_stats CROSS JOIN LATERAL jsonb_each(metrics) AS e(k, v)
WHERE minute >= now() - interval '1 hour' AND op = 'march_batch'
  AND metrics ? 'before_batch_ms' AND k ~ '^task_'
GROUP BY minute, outcome, task
ORDER BY minute DESC, max_task_ms DESC NULLS LAST;
```

用慢样本关联同一批的任务最大耗时与行军启动前逾期（`sample` 为整批原始指标，可再查看 `overdue_ms` / `pool_ms` 等字段）：

```sql
SELECT minute, outcome,
       (sample->>'start_overdue_ms')::numeric AS start_overdue_ms,
       (sample->>'before_batch_ms')::numeric AS before_batch_ms,
       (sample->>'other_work_ms')::numeric AS other_work_ms,
       (sample->>'timer_lag_ms')::numeric AS timer_lag_ms,
       (sample->>'skipped_ticks')::int AS skipped_ticks,
       t.k AS slow_task_metric,
       (t.v)::numeric AS slow_task_ms
FROM api_performance_stats
CROSS JOIN LATERAL jsonb_array_elements(slow) AS s(sample)
CROSS JOIN LATERAL jsonb_each_text(sample) AS t(k, v)
WHERE minute >= now() - interval '1 hour' AND op = 'march_batch'
  AND metrics ? 'before_batch_ms' AND sample ? 'start_overdue_ms'
  AND t.k ~ '^task_.*_max_ms$'
ORDER BY minute DESC, start_overdue_ms DESC, (t.v)::numeric DESC
LIMIT 50;
```
