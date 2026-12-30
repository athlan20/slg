# AISLG-374 迷雾探索分片

原有 Worker 主循环仍在相同位置调用 `processFogExploration`。单轮默认时间预算 `150ms`，去程最多领取 `20` 条，返程补标最多 `50` 条；每笔事务设置 `SET LOCAL lock_timeout = '100ms'`。达到时间预算后不再领取下一条去程任务，已开始的单笔事务保持原子收尾。

返程补标使用 `ORDER BY resolved_at, id LIMIT $1 FOR UPDATE SKIP LOCKED`，只补标 `fog_recorded_at`，不写入探索、不生成简报、不触发首探。去程保持原有 `recordMarchExploration` 语义，召回折算比例与首探奖励规则不变。

单笔去程失败（锁超时、死锁、语句超时或其它数据库错误）后进入进程内有界退避表（默认 `5s` 起步，指数退避封顶 `60s`，上限 `500` 条），退避期间跳过该记录，不阻塞后续健康记录。换季重置或进程重启时清空退避表，从数据库 `fog_recorded_at IS NULL` 自动恢复，不漏记、不重复。

低开销观测通过 `diagLogThrottled('fog-slice', 10000, 'fog', ...)` 每 10 秒最多输出一行，包含 `stop`（`idle`/`limit`/`budget`）、`budget_hit`、`elapsed_ms`、`max_item_ms`、`slow_items`、`return`、`attempted`、`recorded`、`skipped`、`failed`、`deferred`、`pending_outbound`、`pending_return` 和 `oldest_pending_ms`。单笔耗时达到 `100ms` 时额外限流输出 `kind=slow_single`，与整批超时区分；不记录敏感数据、SQL 原文或异常堆栈。积压探测复用 `idx_marches_fog_pending` 局部索引，每 10 秒最多查询一次，且仅在当前轮次仍有预算时执行。

无表结构调整，无对外协议变更。
