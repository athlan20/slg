# AISLG-367 出征前置校验与启动建表死锁

## 现象与证据边界

12 月 28 日 13:47 一次 MARCH 内部错误夹带 PostgreSQL 死锁与回滚记录，`internal_stage_check=1`，耗时 1520ms，锁等待采样约 1000ms、读池等待约 405ms。阶段标签只能说明异常发生在锁城后的前置校验查询附近，不能单独证明冲突 SQL 或线上对端。本次没有生产数据库日志，下述结论来自隔离库复现与代码审查。

## 已复现的锁环

1. `handleMarch` 在事务内先执行 `lockCityForMarch`（`SELECT ... FROM cities ... FOR UPDATE`，随后生产结算会 `UPDATE cities`），此时持有 `cities` 的 RowShareLock 与 RowExclusiveLock。
2. 进入 `internal_stage_check` 阶段后读取账号免战牌：`SELECT item_truce_until FROM accounts ...`，需要 `accounts` 的 AccessShareLock。
3. 旧版 `ensureSchema` 把整段幂等建表脚本作为一次多语句 simple query 执行。PostgreSQL 把这条消息放在同一个隐式事务里，先后执行 `ALTER TABLE accounts`（持有 `accounts` AccessExclusiveLock）以及 `CREATE INDEX / ALTER TABLE cities`（需要 `cities` 的表锁），中间不提交、不释放。
4. 如果 MARCH 在建表事务已经拿到 `accounts` 表锁、但尚未去等 `cities` 的窗口内先进入 `CHECK` 等待，随后建表事务走到 `cities` 等待 MARCH，就形成：

```text
MARCH 事务：持 cities 行锁/表锁 → 等 accounts 表锁（AccessShareLock）
ensureSchema：持 accounts 表锁（AccessExclusiveLock）→ 等 cities 表锁
```

隔离库回归 `backend/test/march-precheck-lock.test.ts` 用 `oauth_identities` 表锁把建表脚本暂停在 `accounts` 之后、`cities` 之前，再让真实 `handleMessage(MARCH)` 进入前置校验，可稳定复现。修复前测试失败，`handleMessage error op=32 reason=database`，返回 `INTERNAL`；临时库 PostgreSQL 日志的 deadlock detail 为 MARCH 等待 `accounts` 的 `AccessShareLock`，建表连接等待 `cities` 的 `ShareLock`。这与线上 `internal_stage_check` + 约 1 秒死锁检测等待的形态一致，但仍不能据此断定线上 13:47 的建表连接就是唯一对端。

## 最小修复

- `ensureSchema` 将建表脚本用 `splitSqlStatements` 拆成单条语句逐条执行、逐条提交（保留 dollar quote 函数体、字符串与注释中的分号）。单条 `ALTER TABLE` 只锁单表，不再跨表形成一个事务；运行中的 MARCH 最多短暂等待某一条 DDL，不会与另一张表的等待构成环。
- `harvest-order-schema.ts` 的三组触发器替换改为单个 `DO` 块内完成 DROP + CREATE，拆条后不出现「触发器已删除、尚未重建」的窗口。
- 旧库升级时先建立通用码和非在野名将的部分唯一索引，再移除兑换旧约束、放宽名将旧主键。建索引失败时旧约束继续生效，重启可重试。
- 保留 `ensureSchema` 原有的幂等脚本与 40P01 短暂退避（仅启动建表流程），不给 MARCH 请求增加自动重试、额外加锁或改锁序；失败仍回滚整笔出征并向客户端返回 `INTERNAL`。
- 未改动 Worker 调度与行军批次结算逻辑。

## 回归与前后对照

前置条件：本机独立临时 PostgreSQL（非共享库），设置 `TEST_DATABASE_URL` 指向临时集群，再执行：

```bash
cd backend
npx tsx --test test/march-precheck-lock.test.ts test/schema-unique-upgrade.test.ts
```

| 版本 | 结果 | MARCH 返回 | 单次测试耗时（观测） |
| --- | --- | --- | --- |
| 基线 ac82e4e | 失败（1/1） | `INTERNAL`，数据库死锁回滚 | 1442.9ms（含约 1s 死锁检测） |
| 修复后 | 通过（5/5） | `ok: true` | 461–478ms（五次观测） |

这是主动构造锁冲突的回归，耗时不是线上吞吐对比。测试同时检查：修复后 `militia` 只扣一次（50→45）、出发城木材只扣一次（1000→990，无木产建筑且短耗时不足 1 单位产出）、只插入 1 条 `transport` 行军与 1 条 `march_started` 事件。失败路径仍由既有事务回滚保证不扣兵、不扣资源、不落事件；相关既有用例（`march-internal`、`march-batch-locks`、`harvest-order-db`、`perf`、`request-timing`、`request-lock-wait` 等）保持通过。

## 新增脱敏诊断

在既有 `internal_reason_*` / `internal_stage_*` 基础上，AISLG-367 增加两个固定维度，详见 `docs/march-internal-diagnostics.md`：

- `internal_sql_<类别>`：实际报错 SQL 的固定类别（如 `account_truce_read`、`city_effect_read`、`city_lock`、`tile_lock`、`ddl`、`truncate`），不写 SQL 原文、参数、异常文本。
- `internal_wait_ms_<路径>`：内部失败请求在锁等待采样中观察到的等待路径（`relation_<表面>` 表级锁、`tuple_<表面>`、`transaction` 行锁、`other`），表面名走白名单，其余归 `other`；无明细部分归 `internal_wait_ms_unclassified`。采样为 200ms 下界估计，不等于完整等待，也不能直接给出对端。

只读查询（按分钟合并多进程，数据库为只读核对，不要输出玩家信息）：

```sql
SELECT minute, op, role, k, sum((v->>'sum')::numeric) AS value
FROM api_performance_stats CROSS JOIN LATERAL jsonb_each(metrics) AS m(k,v)
WHERE minute >= now() - interval '1 hour' AND op IN ('march','scout')
  AND k ~ '^internal_(reason|stage|sql|wait_ms)_'
GROUP BY minute, op, role, k ORDER BY minute DESC, op, role, k;
```

下一次出现 `internal_stage_check` 时，用同一 `internal_samples` 样本里的 `internal_sql_*` 区分是 `account_truce_read` 还是 `city_effect_read`，再用 `internal_wait_ms_relation_*` 与 `internal_wait_ms_transaction` 区分表级锁（优先查启动建表 / 维护 DDL）和行锁（查并发出征 / Worker / 维护事务）。若要确认对端，仍需数据库服务端日志中 PostgreSQL 输出的 deadlock detail（含双方 SQL 与锁类型），不能仅凭阶段或等待时长判断。

## 审查范围、限制与待核实点

- **并发 Worker**：审查了行军批次领取与 `lockMarchBatchCities` 的既有预锁顺序（城池 ID 升序，保持 cities→world_tiles），本次未改 Worker 调度。静态审查另见联盟集结城战 `worker/src/rally-battle-city.ts` 先锁 `world_tiles` 再锁 `cities`，与出征的 city→tile 顺序相反；这是否在线触发需要另立需求在隔离库复现，本次未修改。
- **其他维护操作**：换季 `TRUNCATE RESET_TABLES` 目前表顺序把 `world_tiles` 放在 `cities` 前，理论上与在途 MARCH（city→tile）存在反序风险；维护态缓存约 2 秒，不能保证所有在途请求已退出。本次未改换季流程，保留为待核实点。`migrateDataOnce` 仍按设计在单事务内执行一次性数据迁移（大部分启动为零操作）；如后续出现类似锁环，可再评估把其中可拆的无操作 DDL 移出多表事务。
- **线上对端未证实**：没有生产数据库日志，不能确认 13:47 的具体建表连接、进程或部署动作；建议对照 13:47 前后的 API/Worker 重启与 `ensureSchema` 时间窗，并检查 PostgreSQL 服务端 `deadlock detected` 明细。新诊断上线后可记录真实失败语句类别与等待锁路径，再决定是否需要进一步拆分其他维护事务。
