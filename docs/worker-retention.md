# AISLG-372 战报和事件清理

## 部署和回退

先在已建表的数据库上执行 `psql -X "$DATABASE_URL" -f backend/scripts/retention-indexes.sql`。使用能建索引的维护账号，低峰期执行，预留磁盘空间。两条并发建索引语句不能放在事务里。脚本可重跑，检查两个索引的表、列和有效性。若遇中断，先查 pg_index 和 pg_indexes，确认仅删除本次留下的无效索引再重建。确认完成后再启动新 Worker。脚本不在服务启动时执行。缺索引可能造成扫描或超时。

回退时先停止新版 Worker 再运行旧版，索引可保留。确需撤销时，确认来源后在事务外分别执行以下命令。回退代码无法恢复已过保留期并删除的数据。

```sql
DROP INDEX CONCURRENTLY IF EXISTS public.idx_events_retention;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_battle_reports_retention;
```

## 运维观察

专用池 slg-retention 最多占 1 条连接，普通池仍为 2。启动 10 分钟后首次运行，结束后 5 分钟再跑。两表轮流按 created_at、id 最旧优先，删除严格早于同一数据库截止时间（7 天前）的记录。每表最多 10 批，每批 1000 行，批间隔 100ms。3 秒后不再发起新批次，已启动的 SQL 可以收尾，单条语句超时 2 秒。换季、停机等待在途工作。每批独立提交，失败后下轮从最老的过期记录继续。

在日志中查 `retention: deleted`、`worker retention failed`。truncated=true 表示可能仍有积压或某表未完成检查。oldest_deleted_* 是本轮实际删除的最老记录时间。若持续多轮截断且时间不前进，核对索引、超时和每轮过期新增量。可单独对两表执行下例检查最早剩余时间，避免全表计数。

```sql
SELECT created_at FROM events ORDER BY created_at, id LIMIT 1;
SELECT created_at FROM battle_reports ORDER BY created_at, id LIMIT 1;
```
