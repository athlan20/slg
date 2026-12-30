# 2026-12-30 发布（第二阶段降 CPU 与纯 JS 生产运行：AISLG-385～388）

本批改动已合入 `main`（`61e3933`），涵盖 4 项纯后端性能与运维优化：
- **AISLG-385**：后端新增 TypeScript 编译构建（输出纯 JS 到 `backend/dist/`），生产淘汰 `tsx` 与常驻 `esbuild --service` 子进程；修复 `chat-words.ts` 在 `dist/` 下的词表路径兼容。
- **AISLG-386**：新增历史伤兵/俘虏碎片分批合桶脚本 `dist/scripts/compact-troop-pools.js`，立即把 `AISLG-379` 上线前遗留的 ~29 万行旧碎片压成 ~2,000 行。
- **AISLG-387**：消除 `tile-select` 对 `cities` 表的全表 `GROUP BY` 扫描；为 `famous_cities`（60s）与 `ownVisionSources`（3s）加进程内缓存；消除 `withFogRequest` 稳定态双 `BEGIN/COMMIT` 事务。
- **AISLG-388**：默认关闭 Fastify 常规 `1xx/2xx/3xx` 快请求访问日志噪音，保留 `4xx/5xx`、`>= 1000ms` 慢 HTTP 请求（含 `code`/`state`/`mini_app_token` 脱敏）及全部诊断日志。

> **发布范围说明**：本批无协议变更、无表结构迁移、无前端改动——**无需发布 `slg-mcp`、无需刷新 CDN、无需手工迁移数据库**。

---

## 1. 拉取代码并编译后端纯 JS

> **以后每次后端发版**：在重启 API / Worker 之前，都先在 `backend/` 下跑一次 `npm run build` 更新 `dist/`。

```bash
cd /Users/ling/www/slg
git pull origin main
cd backend
npm run build
ls -lh dist/api/src/index.js dist/worker/src/index.js dist/scripts/compact-troop-pools.js
```

---

## 2. 将 `launchd` 服务从 `tsx` 切为原生 `node`（一次性改动）

编辑 `~/Library/LaunchAgents/cc.slg.api.plist` 与 `~/Library/LaunchAgents/cc.slg.worker.plist`（保持 `WorkingDirectory` 为 `/Users/ling/www/slg/backend` 与原有环境变量/日志路径不变），将 `ProgramArguments` 改为直接调用 `node` 运行 `dist/`：

- **`cc.slg.api.plist`**：
  ```xml
  <array>
    <string>/usr/local/bin/node</string>
    <string>--env-file=.env</string>
    <string>dist/api/src/index.js</string>
  </array>
  ```
- **`cc.slg.worker.plist`**：
  ```xml
  <array>
    <string>/usr/local/bin/node</string>
    <string>--env-file=.env</string>
    <string>dist/worker/src/index.js</string>
  </array>
  ```

校验语法并重载重启（**确保同一时刻只运行一个 Worker**）：

```bash
plutil -lint ~/Library/LaunchAgents/cc.slg.api.plist ~/Library/LaunchAgents/cc.slg.worker.plist

launchctl bootout gui/$(id -u)/cc.slg.api 2>/dev/null || true
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/cc.slg.api.plist

launchctl bootout gui/$(id -u)/cc.slg.worker 2>/dev/null || true
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/cc.slg.worker.plist
```

启动后立刻核对：

```bash
# 1）确认已运行 dist/ 纯 JS，且不再有 tsx / esbuild 子进程
ps -axo pid,pcpu,pmem,command | grep -E "dist/(api|worker)|tsx|esbuild" | grep -v grep

# 2）接口探活
curl -sS http://127.0.0.1:18080/health && echo ""

# 3）确认聊天敏感词从 backend/config/chat-banned-words.txt 正常加载、无报错
grep -E "chat banned words|listening|error|Error" /Users/ling/Library/Logs/slg-api.log | tail -n 15
```

---

## 3. 执行历史伤兵/俘虏碎片分批合桶（一次性在线维护）

服务重启稳定后，在 `/Users/ling/www/slg/backend` 下执行（逐城加 `cities FOR UPDATE` 短锁、每城事务内自带兵力总量零误差硬断言、支持重复执行幂等）：

```bash
cd /Users/ling/www/slg/backend

# 1）只读预演（默认 --dry-run，不写库），核对预计压缩行数
/usr/local/bin/node --env-file=.env dist/scripts/compact-troop-pools.js --dry-run

# 2）正式分批合桶（每城提交后暂停 20ms，不影响线上业务）
/usr/local/bin/node --env-file=.env dist/scripts/compact-troop-pools.js --apply --pause-ms 20

# 3）在线回收死元组并更新统计信息（普通 VACUUM 不锁表）
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -c "VACUUM (ANALYZE) city_troop_pools;"
```

验收检查：
```bash
/usr/local/opt/postgresql@18/bin/psql -p 18424 -d slg -c "
SELECT count(*) AS active_pool_rows, pg_size_pretty(pg_total_relation_size('city_troop_pools')) AS size
FROM city_troop_pools WHERE expires_at > now();
"
```
预期 `active_pool_rows` 从 ~29 万行降至几千行量级；再次跑 `--dry-run` 应显示 `0` 城待处理。

---

## 4. 日志开关与轮转注意事项

- **访问日志降噪（AISLG-388）**：默认关闭正常 `1xx/2xx/3xx` 快请求的 `incoming request` / `request completed` 日志（`4xx/5xx`、`>= 1000ms` 慢 HTTP 请求及所有 `[db-pool]`/`[loop-lag]`/`[slow-req]`/`[req-stats]`/`[ws-close]` 诊断日志均保留）。排障如需临时打开全量访问日志，在 `backend/.env` 中加入 `HTTP_REQUEST_LOG=1` 并重启 API。
- **日志轮转避坑**：macOS 自带 `newsyslog` 不支持 `copytruncate`，直接轮转 `launchd` 打开的 `StandardOutPath` 会导致新文件长期 0 字节且磁盘不释放。建议用 `logrotate`（配置 `copytruncate`）或定时执行：
  ```bash
  cp /Users/ling/Library/Logs/slg-api.log "/Users/ling/Library/Logs/slg-api.$(date +%Y%m%d-%H%M).log" && : > /Users/ling/Library/Logs/slg-api.log
  ```

---

## 5. 上线后核对与回滚

- **核对项**：观察 10–15 分钟，重点看 `slg-api` / PG CPU 负载与温度、`cities` 表 `seq_scan` 增速是否大幅回落、`city_troop_pools` 活跃行数是否稳定在几千行、`slg-api.log` 体积增速是否明显下降。
- **快速回滚**：
  - 若需回退纯 JS 运行方式，只需把两个 plist 的 `ProgramArguments` 改回原 `tsx` 命令并重载；
  - `compact-troop-pools.js` 已保证各城各兵种总数严格守恒且不提前过期，合桶结果与 `AISLG-379` 线上实时写入口径完全一致，无需回滚数据。
