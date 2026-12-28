# AISLG-360 出征与侦察内部错误

开启 DIAG_LOG 后，API 和 Worker 在原有维护连接上幂等地给 api_performance_stats 增加可空的 internal_samples 列。存量数据为 NULL，不回填。初始化的锁等待上限为 2 秒，失败会在下次上报时重试，不阻塞游戏请求。读写旧版数据时仍使用原有字段。

每进程、每分钟、每操作、角色和结果单独保留最近 5 条内部错误样本，独立于 slow 的 5 条慢样本。慢且失败的请求可以同时出现在两边，不能相加计数。次数看 metrics，样本看单次的阶段、时间和计数。两处均不写入账号、坐标、错误文本或 SQL 参数。

- internal_reason_city_missing 和 internal_reason_coordinates_missing 对应锁城未查到行和城池缺坐标。
- internal_reason_database 对应 PostgreSQL 异常、常见连接故障、查询超时或借连接阶段异常。其他 Error 归 application，不能判定的归 unknown。分类只能指示排查方向。
- internal_stage_ 后缀标识异常时的处理阶段。route 包括分发和城池归属预检，city 是锁城与载入快照，production 是生产结算，check 是锁城后读取账号免战牌与城池计谋效果，target 是目标判定与地块加锁，error_state 是错误回包前补查，response 是提交后回包或推送。阶段不代表一定发生锁等待。
- AISLG-367 起，`internal_sql_` 后缀标识实际报错 SQL 语句的固定类别（如 `account_truce_read`、`city_effect_read`、`city_lock`、`tile_lock`、`ddl`、`truncate` 等），由语句形状映射，不保存 SQL 原文、参数、异常文本或玩家信息。同一请求若有多条 SQL 报错会分别累加。
- AISLG-367 起，`internal_wait_ms_` 记录内部失败请求在 200ms 锁等待采样里观察到的等待锁路径：`relation_<表面>` 是等待表级锁（例如启动建表或维护 DDL），`tuple_<表面>` 是元组锁，`transaction` 是 transactionid 锁（行锁 / UPDATE 冲突常见形态），`other` 是无法进一步归类的锁；表面只保留固定白名单，其余归 `other`。没有明细的等待累计到 `internal_wait_ms_unclassified`。这是采样下界，不是完整锁等待，也不能证明死锁对端；只与失败语句类别一起指示排查方向。

按分钟统计原因和阶段。它们是同一失败的两个维度，应分别汇总。语句类别与等待路径适合和原因、阶段在同一行对照，但不要相加成请求数。

```sql
SELECT minute, op, role, k, sum((v->>'sum')::numeric) AS value
FROM api_performance_stats CROSS JOIN LATERAL jsonb_each(metrics) AS m(k,v)
WHERE minute >= now() - interval '1 hour' AND op IN ('march','scout')
  AND k ~ '^internal_(reason|stage|sql|wait_ms)_'
GROUP BY minute, op, role, k ORDER BY minute DESC, op, role, k;
```

例如 `internal_stage_check` 同时出现 `internal_sql_account_truce_read` 与 `internal_wait_ms_relation_accounts`，指向免战牌读取在等 accounts 的表级锁，应优先查同期的启动建表 / 维护 DDL；若等待路径是 `transaction`，则应查行锁持有方（出征 / Worker / 维护事务）。线上具体对端仍需服务端数据库日志的 deadlock detail 或再次复现确认，不能仅凭阶段下结论。

查看快速失败的样本。用单条样本关联原因、阶段、语句类别和等待路径。

```sql
SELECT minute, op, role, sample
FROM api_performance_stats CROSS JOIN LATERAL jsonb_array_elements(internal_samples) AS s(sample)
WHERE minute >= now() - interval '1 hour' AND op IN ('march','scout')
ORDER BY minute DESC LIMIT 30;
```
