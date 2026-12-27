# AISLG-360 出征与侦察内部错误

开启 DIAG_LOG 后，API 和 Worker 在原有维护连接上幂等地给 api_performance_stats 增加可空的 internal_samples 列。存量数据为 NULL，不回填。初始化的锁等待上限为 2 秒，失败会在下次上报时重试，不阻塞游戏请求。读写旧版数据时仍使用原有字段。

每进程、每分钟、每操作、角色和结果单独保留最近 5 条内部错误样本，独立于 slow 的 5 条慢样本。慢且失败的请求可以同时出现在两边，不能相加计数。次数看 metrics，样本看单次的阶段、时间和计数。两处均不写入账号、坐标、错误文本或 SQL 参数。

- internal_reason_city_missing 和 internal_reason_coordinates_missing 对应锁城未查到行和城池缺坐标。
- internal_reason_database 对应 PostgreSQL 异常、常见连接故障、查询超时或借连接阶段异常。其他 Error 归 application，不能判定的归 unknown。分类只能指示排查方向。
- internal_stage_ 后缀标识异常时的处理阶段。route 包括分发和城池归属预检，city 是锁城与载入快照，production 是生产结算，error_state 是错误回包前补查，response 是提交后回包或推送。阶段不代表一定发生锁等待。

按分钟统计原因和阶段。它们是同一失败的两个维度，应分别汇总。

```sql
SELECT minute, op, role, k, sum((v->>'sum')::bigint) AS hits
FROM api_performance_stats CROSS JOIN LATERAL jsonb_each(metrics) AS m(k,v)
WHERE minute >= now() - interval '1 hour' AND op IN ('march','scout')
  AND k ~ '^internal_(reason|stage)_'
GROUP BY minute, op, role, k ORDER BY minute DESC, op, role, k;
```

查看快速失败的样本。用单条样本关联原因和阶段。

```sql
SELECT minute, op, role, sample
FROM api_performance_stats CROSS JOIN LATERAL jsonb_array_elements(internal_samples) AS s(sample)
WHERE minute >= now() - interval '1 hour' AND op IN ('march','scout')
ORDER BY minute DESC LIMIT 30;
```
