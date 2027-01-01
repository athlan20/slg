# 2027-01-01 发布运维手册（迷雾探索快路径、查图站点缓存与高频事件 1 天留存：AISLG-409～411）

本批涵盖 3 项后端性能与存储治理优化（**无协议变更、无前端改动、无需发新版 `slg-mcp` 或刷新 Cloudflare 缓存**）：
- **AISLG-409**：Worker 迷雾探索无新区块快路径与合批提交。对占生产 **99.93%** 的已探索去程行军跳过主城 `FOR UPDATE` 锁、跳过 `fog_explored` 锁、跳过 `ownVisionSources` 全量扫描、非斥候跳过科技查询，并合并同账号连续已探索行军为单次事务提交（降低 Worker `task_fog_exploration_ms`、API 主城锁阻塞与全库 `COMMIT` 压力）。
- **AISLG-410**：地图站点视图静态坐标索引缓存与按需查首探。进程内缓存本季 200 处遗迹与 8 处名将处所的静态坐标（60s TTL + 换季自动清空），普通格直接跳过查询，命中坐标时仍实时查库（零脏读）；不含名城时跳过 `fog_first_explores`，砍掉 `tiles_detail` / `tiles_summary` 约 30% 无效 SQL。
- **AISLG-411**：高频行军流水事件（`march_started`、`march_completed`）保留期从 7 天缩短为默认 **1 天**（环境变量 `EVENTS_HIGH_FREQ_RETAIN_DAYS`，范围 `1..365`），其余所有事件与战报维持 7 天不变，且不改事件 JSON 结构；补齐部分索引 `idx_events_high_freq_retention`，稳态下预计将 `events` 表从 **6.44GB 压降至约 1.5GB**，缓解 16G 生产机内存与 Swap 压力。

> **重要前置说明**：生产库 `events` 表目前已有 **~600 万行（6.44GB）**。**重启新版 API / Worker 之前，务必先执行第 1 节的无锁 `CONCURRENTLY` 建索引脚本**，确保启动迁移里的 `CREATE INDEX IF NOT EXISTS` 为空操作，避免在大表上持锁建索引阻塞线上写入！

---

## 1. 重启前：在线无锁建 `events` 高频留存部分索引（必做，不锁表）

直接用 `psql` 独立执行（**切勿放进 `BEGIN ... COMMIT` 事务块**，`CONCURRENTLY` 不阻塞读写）：

```bash
cd /Users/ling/www/slg
git pull origin main
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -X -f backend/scripts/retention-indexes.sql
```

或者手动单独执行新增的索引语句并校验（脚本自带有效性检查，幂等可重跑）：

```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -v ON_ERROR_STOP=1 <<'SQL'
SET lock_timeout = '5s';

-- AISLG-411：支持 march_started / march_completed 1 天分批清理，避免扫描 2–6 天非高频事件
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_high_freq_retention
  ON public.events (created_at, id)
  WHERE type IN ('march_started', 'march_completed');

RESET lock_timeout;
SQL
```

校验索引已生效且状态有效（`indisvalid = true`）：

```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -c "
SELECT c.relname AS index_name, i.indisvalid, pg_size_pretty(pg_relation_size(c.oid)) AS size
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE c.relname IN (
  'idx_events_retention',
  'idx_events_high_freq_retention',
  'idx_battle_reports_retention',
  'idx_marches_retention'
)
ORDER BY c.relname;
"
```

> 若因罕见锁超时出现 `indisvalid = false`，直接执行 `DROP INDEX CONCURRENTLY IF EXISTS public.idx_events_high_freq_retention;` 后重跑即可。

---

## 2. 强烈推荐：大表 `autovacuum` 化整为零调优（在线生效，无需重启 PG）

`events`（6.44GB、7 个索引）与 `battle_reports`（1.79GB）、`fog_seen` 目前仍使用默认 `autovacuum_vacuum_scale_factor = 0.20`。随着高频删除开始消化存量约 500 万条历史行军流水，默认阈值会攒到上百万死元组才集中扫描全堆与多索引，容易引发类似 12-31 `19:32` 的整机 I/O 停顿。调小表级阈值即可化整为零（在线生效，无需重启 PostgreSQL）：

```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -v ON_ERROR_STOP=1 <<'SQL'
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
SQL
```

核对生效：

```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -c "
SELECT relname, reloptions
FROM pg_class
WHERE relname IN ('events', 'battle_reports', 'fog_seen', 'marches')
ORDER BY relname;
"
```

---

## 3. 编译纯 JS 并重启 API 与 Worker

> **注意**：生产通过原生 `node` 运行 `backend/dist/`，**重启前务必执行 `npm run build`**。

```bash
cd /Users/ling/www/slg/backend
npm run build
ls -lh dist/api/src/index.js dist/worker/src/index.js
```

可选环境变量（`backend/.env`，不配即使用默认值）：
- `EVENTS_HIGH_FREQ_RETAIN_DAYS=1`（AISLG-411 默认 `1` 天，合法范围 `1..365`；仅影响 `march_started` / `march_completed`）

重载重启 API 与 Worker（**确保同一时刻只运行一个 Worker**）：

```bash
launchctl kickstart -k gui/$(id -u)/cc.slg.api
launchctl kickstart -k gui/$(id -u)/cc.slg.worker
```

（若 `kickstart -k` 不适用，沿用 `launchctl bootout` + `launchctl bootstrap` 重载两个 plist。）

启动后立刻核对：

```bash
# 1）接口探活
curl -sS http://127.0.0.1:18080/health && echo ""

# 2）确认 API 与 Worker 正常启动、无启动报错
tail -n 20 /Users/ling/Library/Logs/slg-api.log
tail -n 20 /Users/ling/Library/Logs/slg-worker.log
```

---

## 4. 上线后 15 分钟～1 小时验收清单

### 4.1 验证 `AISLG-409`（Worker 迷雾探索降耗 & 主城锁冲突下降）与 `AISLG-410`（查图 SQL 降幅）

```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -c "
-- 1）对比近 30 分钟 tiles_detail / batch_march / march / march_batch 均耗与 SQL 次数
SELECT op, outcome, sum(n) AS reqs,
       round((sum((metrics->'total_ms'->>'sum')::numeric) / NULLIF(sum(n), 0))::numeric, 1) AS avg_ms,
       round((sum((metrics->'sql_calls'->>'sum')::numeric) / NULLIF(sum(n), 0))::numeric, 2) AS avg_sqls
FROM api_performance_stats
WHERE minute >= now() - interval '30 minutes'
  AND op IN ('tiles_detail', 'tiles_summary', 'batch_march', 'march', 'march_batch')
GROUP BY op, outcome
ORDER BY op, outcome;

-- 2）检查 Worker task_fog_exploration_ms 与 API 被 Worker 阻塞计数
SELECT round(sum((metrics->'task_fog_exploration_ms'->>'sum')::numeric) / 1000.0, 1) AS fog_total_s,
       round(max((metrics->'task_fog_exploration_ms'->>'max')::numeric), 1) AS fog_max_ms
FROM api_performance_stats
WHERE minute >= now() - interval '30 minutes' AND op = 'march_batch';

SELECT op, sum(COALESCE((metrics->'db_blocked_by_worker_ticks'->>'sum')::numeric, 0)) AS blocked_by_worker
FROM api_performance_stats
WHERE minute >= now() - interval '30 minutes'
  AND op IN ('march', 'batch_march', 'scout')
GROUP BY op;
"
```

10 秒采样确认 `fog_first_explores` 与 `fog_relics` 扫描近乎归零：

```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -c "
CREATE TEMP TABLE _t1 AS
  SELECT relname, seq_scan, idx_scan FROM pg_stat_user_tables
  WHERE relname IN ('fog_first_explores', 'fog_relics');
SELECT pg_sleep(10);
SELECT pg_stat_clear_snapshot();
SELECT t2.relname,
       (t2.seq_scan - t1.seq_scan) AS d_seq_10s,
       (t2.idx_scan - t1.idx_scan) AS d_idx_10s
FROM pg_stat_user_tables t2 JOIN _t1 t1 USING (relname);
"
```

预期观察：
- `task_fog_exploration_ms` 累计耗时显著回落（基线约 `356s/h`，预计降至 `< 100s/h`），`db_blocked_by_worker_ticks` 明显下降；
- `tiles_detail` 平均 `sql_calls` 从 `~9.53` 降至 `~6.5`，`fog_first_explores` / `fog_relics` 10 秒增量扫描近乎为 0。

### 4.2 验证 `AISLG-411`（高频行军事件 1 天平滑清理）

Worker 启动 10 分钟后执行首次清理，之后每 5 分钟运行一轮：

```bash
grep "retention:" /Users/ling/Library/Logs/slg-worker.log | tail -n 10
```

预期可见 `events_high_freq` 每轮平滑删除约 `5,000–10,000` 条，`oldest_deleted_events_high_freq` 从 7 天前逐步前推。存量约 500 万条超期行军流水会在独立单连接池（`slg-retention`，单轮上限 3 秒、单条超时 2 秒）下平滑消化约 **2–3 天**，期间不影响主业务；稳态后可用以下只读 SQL 核对边界：

```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -c "
SELECT 'events_all_oldest' AS item, min(created_at) AT TIME ZONE 'Asia/Shanghai' AS ts FROM events
UNION ALL
SELECT 'events_high_freq_oldest', (
  SELECT created_at AT TIME ZONE 'Asia/Shanghai' FROM events
  WHERE type IN ('march_started', 'march_completed')
  ORDER BY created_at, id LIMIT 1
);
"
```

---

## 5. 可选维护项：消除 macOS `launchd` 节能定时器合并延迟（~195ms）

`AISLG-402` 的 `process_health` 观测显示，`slg-worker` 的 `event_loop_window_max_ms` 常驻 `~215ms`、`timer_lag_ms` 常驻 `~195ms`，属于 macOS `launchd` 默认节能定时器合并（Timer Coalescing），并非主线程死循环。如希望进一步收紧 Worker 1 秒 tick 精度（降低行军结算基准逾期 ~200ms），可在后续维护窗口给 `cc.slg.worker` 的 plist 增加：

```xml
<key>ProcessType</key>
<string>Interactive</string>
<key>LegacyTimers</key>
<true/>
```

修改后使用 `launchctl bootout` + `launchctl bootstrap` 重载生效。

---

## 6. 回滚说明

- **代码回滚**：`git checkout <上一版本提交>` → `cd backend && npm run build` → 重启 `cc.slg.api` / `cc.slg.worker`。
- **索引与参数**：`idx_events_high_freq_retention` 及 `events` / `battle_reports` / `fog_seen` 表级 autovacuum 参数均完全向后兼容，回滚代码时**无需删除索引或回退参数**。
- **数据边界**：已超过 1 天并被清理的高频行军事件（`march_started` / `march_completed`）回滚后无法恢复；如仅需临时放宽保留天数，可在 `backend/.env` 设置 `EVENTS_HIGH_FREQ_RETAIN_DAYS=7` 后重启 Worker。
