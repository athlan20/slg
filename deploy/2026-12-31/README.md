# 2026-12-31 发布运维手册（60 城发兵提速、批量出征与降 CPU 优化：AISLG-390～395）

本批涵盖 6 项后端性能、协议与运维护栏优化（协议升级至 **v176**，向后兼容只加不改，无前端必需改动）：
- **AISLG-390**：离线日报（`op=41`）事件查询改按 `created_at DESC` 命中 `idx_events_account_created` 并全链路切至只读池，消除 10.8 秒写池慢查。
- **AISLG-391**：出征 `MARCH` 锁城与快照 SQL 合并（单次写 SQL `27 → 11`），去除 `march-error-city` 失败回查的写池二次加锁事务。
- **AISLG-392（协议 v175）**：地图摘要（`GET_WORLD_MAP` / `GET_TILES` 摘要）对实时视野补出 `plunderedAt`（复用已有查询列，零额外 SQL；迷雾探索快照恒 `null`），大幅减少 60 城调 `GET_TILES(detail)` 撞限流。
- **AISLG-393（协议 v176）**：新增同城 PvE 批量出征协议 `BATCH_MARCH`（`op=180`，单批 `1..10` 队，限流 1:1 扣 `total`，事务内 O(1) 条批量 SQL，10 队写 SQL `100 → 10`）。
- **AISLG-394**：全接口 `RATE_LIMITED` 分钟级落盘至 `api_performance_stats`（`op='rl:<OP>'`）；Worker 结算池默认 `2 → 4`（支持 `WORKER_POOL_MAX`）；新增终态历史 `marches` 7 天分批清理与部分索引 `idx_marches_retention`。
- **AISLG-395（降 CPU 三板斧）**：为 `marches` 补在途坐标部分索引 `idx_marches_marching_xy`；改造 `quests.ts` / `quest.ts` 事件查询为有界计数 / `EXISTS` 并切只读池；消除 `cities-state-data.ts` 与 `views-troop-pools.ts` 对 `world_tiles` / `tile_army` 的 3 遍重复扫描。

> **重要前置说明**：生产库 `marches` 表已有 **320 万+ 行（1.73 GB）**。**重启 API / Worker 之前，务必先执行第 1 节的无锁 `CONCURRENTLY` 建索引脚本**，避免进程启动迁移时同步建索引短暂锁住行军写入！

---

## 1. 重启前：在线无锁建 `marches` 两个部分索引（必做，不锁表）

直接用 `psql` 独立执行（**切勿放进 `BEGIN ... COMMIT` 事务块**，`CONCURRENTLY` 不阻塞读写）：

```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -v ON_ERROR_STOP=1 <<'SQL'
SET lock_timeout = '5s';

-- 1）AISLG-394：支持终态历史行军 7 天分批清理（覆盖已结算且迷雾已补录的终态行）
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_marches_retention
  ON public.marches (resolved_at, id)
  WHERE status IN ('arrived', 'returned', 'completed')
    AND resolved_at IS NOT NULL
    AND fog_recorded_at IS NOT NULL;

-- 2）AISLG-395：支持 GET_STATE / GET_CITIES_STATE / 免战卡按 (x, y) 查在途来袭行军，消灭每秒 7.8 万行全服行军扫描
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_marches_marching_xy
  ON public.marches (x, y)
  WHERE status = 'marching';

RESET lock_timeout;
SQL
```

校验两个索引均已生效且状态有效（`indisvalid = true`）：

```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -c "
SELECT c.relname AS index_name, i.indisvalid, pg_size_pretty(pg_relation_size(c.oid)) AS size
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE c.relname IN ('idx_marches_retention', 'idx_marches_marching_xy')
ORDER BY c.relname;
"
```

> 若其中任一索引因罕见锁超时出现 `indisvalid = false`，直接执行 `DROP INDEX CONCURRENTLY IF EXISTS public.<索引名>;` 后重跑对应 `CREATE INDEX CONCURRENTLY` 即可。

---

## 2. 可选但推荐：PostgreSQL 平滑 I/O 与 autovacuum 调优（不需重启 PG）

`marches` 表当前 320 万行、死元组常达 15%，默认 `autovacuum_vacuum_scale_factor = 0.2` 会导致单次清理过重引发短时毛刺；同时 `max_wal_size = 1GB` 偏小容易频繁 checkpoint。在线调整后 reload 即可生效（无需重启 PostgreSQL）：

```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -v ON_ERROR_STOP=1 <<'SQL'
-- 让 marches 的 autovacuum 更小步快跑，减少大表回收毛刺
ALTER TABLE public.marches SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

-- 放宽 WAL 检查点窗口，平滑高并发写入 I/O 尖峰（16GB 机 / 983GB 空余磁盘）
ALTER SYSTEM SET max_wal_size = '4GB';
SELECT pg_reload_conf();
SQL
```

核对生效：
```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -c "
SHOW max_wal_size;
SELECT relname, reloptions FROM pg_class WHERE relname = 'marches';
"
```

---

## 3. 拉取代码、编译纯 JS 并重启服务

> **注意**：`AISLG-385` 起生产通过原生 `node` 运行 `backend/dist/`，**重启前务必执行 `npm run build`**。

```bash
cd /Users/ling/www/slg
git pull origin main
cd backend
npm run build
ls -lh dist/api/src/index.js dist/worker/src/index.js
```

确认 `backend/.env` 中可选环境变量（均已有合理默认值，按需覆写）：
- `WORKER_POOL_MAX=4`（AISLG-394 默认已为 `4`，范围 `1..10`）
- `MARCH_RETAIN_DAYS=7`（AISLG-394 默认 `7` 天，范围 `1..365`）

重载重启 API 与 Worker（**确保同一时刻只运行一个 Worker**）：

```bash
launchctl kickstart -k gui/$(id -u)/cc.slg.api
launchctl kickstart -k gui/$(id -u)/cc.slg.worker
```

（若 `kickstart -k` 不适用，沿用 `launchctl bootout` + `launchctl bootstrap` 重载两个 plist。）

启动后立刻核对：

```bash
# 1）接口探活与协议版本（确认已生效为 v176）
curl -sS http://127.0.0.1:18080/health && echo ""
curl -sS http://127.0.0.1:18080/agent-api.md | head -n 5

# 2）确认 Worker 已按 pool_max=4 启动、无启动报错
tail -n 20 /Users/ling/Library/Logs/slg-worker.log
tail -n 20 /Users/ling/Library/Logs/slg-api.log
```

---

## 4. 协议升级配套发布（v175 / v176：MCP 与公网文档确认）

本批包含协议变更（`AISLG-392` v175、`AISLG-393` v176），**上线后需完成两步**：

1. **发布新版 `slg-mcp`**（在本机 `main` 操作，**切勿在本机 `npm publish`**）：
   - 将 `mcp/package.json`、`mcp/package-lock.json`、`mcp/server.json` 的版本号同步更新为下一个发布版本（例如 `0.2.46`）；
   - 提交后在 `main` 打 tag（如 `git tag v0.2.46 && git push origin main v0.2.46`），由 GitHub Actions（`.github/workflows/publish-mcp.yml`）自动发布到 npm；
   - 执行 `gh run list --limit 5` 与 `npm view slg-mcp version` 确认发布成功。
2. **确认国际站公网文档已刷新（`slg.yuntianyou.cc`，Cloudflare）**：
   - 如 Cloudflare 对文档路径配了边缘缓存，按需在 Cloudflare Purge 以下路径：
     - `https://slg.yuntianyou.cc/agent-api.md`
     - `https://slg.yuntianyou.cc/agent-api/changes/*`
   - 验证公网返回已升至 **v176**：
     ```bash
     curl -sS https://slg.yuntianyou.cc/agent-api.md | head -n 5
     ```

---

## 5. 上线后 15 分钟验收清单

### 5.1 检查 CPU、温度与三板斧扫描降幅
观察主机 CPU 负载是否从 43–45% 明显回落、温度是否从 ~78°C 下降，并在数据库跑 10 秒实时索引增量采样核对：

```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -c "
CREATE TEMP TABLE _i1 AS SELECT relname, indexrelname, idx_scan, idx_tup_read, idx_tup_fetch FROM pg_stat_user_indexes;
SELECT pg_sleep(10);
SELECT pg_stat_clear_snapshot();
SELECT i2.relname, i2.indexrelname,
       (i2.idx_scan - i1.idx_scan) AS d_scan_10s,
       (i2.idx_tup_read - i1.idx_tup_read) AS d_read_10s,
       (i2.idx_tup_fetch - i1.idx_tup_fetch) AS d_fetch_10s
FROM pg_stat_user_indexes i2 JOIN _i1 i1 USING (relname, indexrelname)
WHERE i2.indexrelname IN (
  'idx_events_account_type_created',
  'idx_world_tiles_owner',
  'idx_marches_due',
  'idx_marches_marching_xy',
  'idx_marches_retention'
)
ORDER BY d_read_10s DESC;
"
```

预期对比（10 秒窗口）：
- `idx_events_account_type_created`：读条目数从 **~267 万** 降至数万以内；
- `idx_marches_due`：读条目数从 **~78 万** 骤降至仅 Worker 正常到期探测；`idx_marches_marching_xy` 接管坐标入站查询；
- `idx_world_tiles_owner`：堆表抓取量显著回落；
- `marches` 终态清理在 `slg-worker.log` 中按轮平滑删出超 7 天历史记录，无慢锁或 `truncated` 告警。

### 5.2 检查新指标（`MARCH` 瘦身、`batch_march`、限流落盘 `rl:%`）

```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -c "
SELECT op, role, outcome, sum(n) AS reqs,
       round((sum((metrics->'total_ms'->>'sum')::numeric) / NULLIF(sum(n), 0))::numeric, 1) AS avg_ms
FROM api_performance_stats
WHERE minute >= now() - interval '30 minutes'
GROUP BY op, role, outcome
ORDER BY reqs DESC;
"
```

预期可见：
- `march | agent | error` 均耗不再高于 `march | agent | ok`（原本 `86.3ms vs 72.5ms`），且两者耗时均明显下降；
- 若有账号触发限流，可见 `op LIKE 'rl:%'` 且 `outcome = 'limited'` 的明细统计，不再存在监控盲区。

---

## 6. 回滚说明
- **代码回滚**：`git checkout <上一版本提交>` → `cd backend && npm run build` → 重启 `cc.slg.api` / `cc.slg.worker`。
- **索引与参数**：`idx_marches_retention`、`idx_marches_marching_xy` 及 `max_wal_size` / `marches` autovacuum 参数均完全向后兼容，回滚代码时**无需删除索引或回退参数**。

## AISLG-396 补充部署说明（千里江山图片 404）

默认域名为 `https://slg.yuntianyou.cc`。网页和 Linux.do 微应用 1.0.34 共用
`/theme-assets/qianli-jiangshan/593af2cdb89f651f/{preview,active}/*.webp`，共 10 张。
可直接使用游戏 API 托管，无需另开域名或改写 URL。仅复制文件到旧 API 仍会 404。

1. 更新到含静态路由修复的代码。先在发布目录构建，不要直接清空正在服务的 dist。
   从仓库根目录运行以下命令，构建并比对网页目录与独立清单。

   ```bash
   (cd frontend && npm run build && npm run stage:theme-assets)
   (cd backend && npm run build)
   diff -qr frontend/dist/theme-assets/qianli-jiangshan/593af2cdb89f651f frontend/dist-theme-assets/theme-assets/qianli-jiangshan/593af2cdb89f651f
   ```

2. 网页构建自动生成 `frontend/dist/theme-assets/`。部署整个网页 dist 到 API 的静态根目录
   （默认 `frontend/dist`，如设置了 `FRONTEND_DIST_DIR` 则用其值）。
   保留旧微应用仍引用的历史版本目录，避免清理或覆盖旧文件。单独发布时将
   `frontend/dist-theme-assets/theme-assets/` 的内容合入静态根的 `theme-assets/`，避免多套一层。
   确认静态托管已开启，先发布素材和新版 API，再切换网页入口。
   按第 3 节重启 API 即可，本修复无需重启 Worker 或迁移数据库。
3. Cloudflare 对该目录关闭图片转码和自动优化，清理对应 URL 已缓存的 404。
   在仓库根目录执行以下核验，先测源站，再测公网。10 个地址均须返回 200、
   image/webp、允许 Linux.do 读取，字节数和 SHA-256 与清单一致。

   ```bash
   node --input-type=module <<'JS'
   import { readFileSync } from 'node:fs';
   import { createHash } from 'node:crypto';
   import assert from 'node:assert/strict';
   const assets = JSON.parse(readFileSync('frontend/dist-theme-assets/remote-assets.json', 'utf8'));
   assert.ok(Object.keys(assets).length);
   for (const local of [true, false]) {
     for (const [path, item] of Object.entries(assets)) {
       const url = local ? 'http://127.0.0.1:18080/' + path : item.url;
       console.log(url);
       const r = await fetch(url, { headers: { Origin: 'https://linux.do' }, redirect: 'error' });
       assert.equal(r.status, 200);
       assert.equal(r.headers.get('content-type')?.split(';')[0], item.mime);
       assert.ok(['*', 'https://linux.do'].includes(r.headers.get('access-control-allow-origin')));
       const bytes = Buffer.from(await r.arrayBuffer());
       assert.equal(bytes.length, item.size);
       assert.equal(createHash('sha256').update(bytes).digest('hex'), item.sha256);
     }
   }
   JS
   ```

4. 网页刷新查看「主题皮肤」预览、启用后的城池与建筑详情。再在 Linux.do 官方沙箱复测。
   本次 URL 和文件内容均未变，微应用 1.0.34 无需因静态托管修复重新打包。
