# AISLG-372 / AISLG-394 / AISLG-411 战报、事件与历史行军清理

## 部署和回退

先在已建表的数据库上执行 `psql -X "$DATABASE_URL" -f backend/scripts/retention-indexes.sql`。使用能建索引的维护账号，低峰期执行，预留磁盘空间。并发建索引语句不能放在事务里。脚本可重跑，检查四个索引的表、列和有效性（含 `idx_events_high_freq_retention` 与 `idx_marches_retention` 的部分索引谓词）。若遇中断，先查 `pg_index` 和 `pg_indexes`，确认仅删除本次留下的无效索引再重建。**先执行本脚本建好 `idx_events_high_freq_retention` 与 `idx_marches_retention`，再启动新版 API/Worker**，确保启动迁移里的 `CREATE INDEX IF NOT EXISTS` 为空操作，避免在大表上持锁建索引。缺索引可能造成扫描或超时。

回退时先停止新版 Worker 再运行旧版，索引可保留。确需撤销时，确认来源后在事务外分别执行以下命令。回退代码无法恢复已过保留期并删除的数据。

```sql
DROP INDEX CONCURRENTLY IF EXISTS public.idx_events_retention;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_events_high_freq_retention;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_battle_reports_retention;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_marches_retention;
```

## 运维观察

专用池 `slg-retention` 最多占 1 条连接，与 Worker 主结算池（`WORKER_POOL_MAX`，默认 4，范围 1..10）及维护池完全隔离。启动 10 分钟后首次运行，结束后 5 分钟再跑。四个清理队列轮流按最旧优先删除严格早于各自截止时间的记录：

- `events`（非高频兜底）、`battle_reports`：按 `(created_at, id)` 删除严格早于 7 天前的记录。
- `events_high_freq`（AISLG-411）：`events` 表中 `type IN ('march_started', 'march_completed')` 的高频行军流水，保留期默认 **1 天**（可通过环境变量 `EVENTS_HIGH_FREQ_RETAIN_DAYS` 配置，范围 1..365）。其余事件（建造、征兵、占领、武将、充值、7 天活跃判定用的 `agent_connected`/`agent_disconnected` 等）保持 7 天不变。
  - **已知业务边界**：每日出征任务查当日 00:00–24:00（≤24h），不受影响；主/支线与成就中的累计出征次数（`m5`、`s_scout`、`a_war`、`act_launch:2`）读取 `march_started`，以及离线日报（`GET_OFFLINE_REPORT`）汇总 `march_completed`，仅覆盖最近 1 天内记录。
- `marches`：保留期默认 7 天（可通过环境变量 `MARCH_RETAIN_DAYS` 配置，范围 1..365）。严格只删除终态 `status IN ('arrived', 'returned', 'completed')`、且 `resolved_at IS NOT NULL`、且 `fog_recorded_at IS NOT NULL`（避免误删尚未写入迷雾探索的历史记录）、且 `resolved_at < cutoff` 的记录；绝不删除 `marching` 在途行军。
  - **已知历史边界**：`market_trades` 通过 `LEFT JOIN marches` 读取 `deliveredAt`，没有外键约束；删除超过 7 天的商队终态行不会报错，仅令 7 天前的历史成交记录 `deliveredAt` 显示为 `null`。

每队列每轮最多 10 批，每批 1000 行，批间隔 100ms。3 秒后不再发起新批次，已启动的 SQL 可以收尾，单条语句超时 2 秒。换季、停机等待在途工作。每批独立提交，失败后下轮从最老的过期记录继续。

在日志中查 `retention: deleted`、`worker retention failed`。`truncated=true` 表示可能仍有积压或某队列未完成检查。`oldest_deleted_*` 是本轮实际删除的最老记录时间。若持续多轮截断且时间不前进，核对索引、超时和每轮过期新增量。可单独执行下例检查最早剩余时间，避免全表计数。

```sql
SELECT created_at FROM events ORDER BY created_at, id LIMIT 1;
SELECT created_at FROM events
WHERE type IN ('march_started', 'march_completed')
ORDER BY created_at, id LIMIT 1;
SELECT created_at FROM battle_reports ORDER BY created_at, id LIMIT 1;
SELECT resolved_at FROM marches
WHERE status IN ('arrived', 'returned', 'completed')
  AND resolved_at IS NOT NULL
  AND fog_recorded_at IS NOT NULL
ORDER BY resolved_at, id LIMIT 1;
```

## PostgreSQL 参数建议（配合 AISLG-383 / AISLG-411）

随着发兵吞吐提升至每小时 2–3 万队，`events` / `battle_reports` / `marches` / `fog_seen` 的更新与清理会产生大量死元组，建议生产库在维护窗口调整：

- **`max_wal_size`**：从默认的 `1GB` 调至 `2GB–4GB`，降低高频 checkpoint 导致的写入 I/O 尖峰（修改后 `SELECT pg_reload_conf();` 生效）。
- **大表表级 autovacuum 阈值**：降低 `autovacuum_vacuum_scale_factor`，避免数百万行表攒满 20% 死元组后集中扫描全堆与多索引引发整机 I/O 停顿：

```sql
ALTER TABLE public.marches SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);
ALTER TABLE public.events SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);
ALTER TABLE public.battle_reports SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);
ALTER TABLE public.fog_seen SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);
```
