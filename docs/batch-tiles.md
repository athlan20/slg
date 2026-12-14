# 批量刷新分散的地图目标

协议 v140。GET_TILES（op 160）供玩家和 Agent 使用，MCP 同名工具的参数就是下方的 data。

```json
{"op":160,"seq":7,"data":{"positions":[{"x":12,"y":17},{"x":812,"y":900},{"x":12,"y":17}]}}
```

- 默认每批 1～32 个坐标，长度在去重前检查。按第一次出现的顺序返回地图摘要。按坐标匹配结果，未探索普通格会省略，全部不可见时 tiles 为空数组。已探索、黄巾营地、遗迹和名将处所沿用地图的可见性规则。
- 摘要整批（去重后 1～32 个坐标）只消耗 1 份 GET_WORLD_MAP 共用额度，玩家和 Agent 相同。1 个点、16 个点、32 个点都是 1 份（v137～v138 曾为每 8 个不同坐标 1 份，v139 起改为整批一份）。无论能看到几个格、请求里有多少重复坐标，整批占 1 次账号总量。
- 不能从扣费结果推断视野：摘要的扣费与点数、可见格数无关。只有 1 份地图额度时，32 点的摘要批次仍可放行；额度为 0 时按 data.retryAfterMs 等最早一笔过期。连续区域可直接请求一个地图窗口。
- 后端按成对坐标参数化查询，地块、侦察、探索快照和遗迹沿用窗口的处理流程。只改变 SQL 的坐标过滤条件，不查询两点间的外接矩形。

## 批量详情与迷雾（AISLG-308、AISLG-310）

```json
{"op":160,"seq":8,"data":{"detail":true,"positions":[{"x":12,"y":17},{"x":812,"y":900}]}}
```

传入布尔值 `detail: true`，每批 1～16 个原始坐标。`data.tiles[]` 的每一项与同一时刻、同一账号查 `GET_TILE` 得到的 `data.tile` 一致，包括保护、掠夺时间、原住守军战力、驻军明细、NPC 侦察结果和野地收益。按去重后的坐标数消耗 GET_TILE 额度（每个不同坐标 1 份，最多 16 份），整批占一次总量。额度不足整批时不会部分扣费：返回 RATE_LIMITED 且零扣费，按 data.retryAfterMs 等缺少的那几笔恢复，不能用下一份额度的恢复时间替代。省略开关或传 false 时仍返回摘要。

详情模式还返回 `data.visibility[]`，每个去重后的坐标一项，按首次出现的顺序排列。上面的请求在第一格已探索、第二格仍在黑雾中时，可以得到以下 `visibility`：

```json
[
  {"x":12,"y":17,"status":"explored","hasTile":true,"seenAt":"2026-12-14T08:00:00.000Z","scoutedAt":null,"garrisonSource":"unknown"},
  {"x":812,"y":900,"status":"hidden","hasTile":false,"seenAt":null,"scoutedAt":null,"garrisonSource":"unknown"}
]
```

先读 `visibility`，再按 `x`、`y` 匹配 `tiles`。`visible` 表示实时视野（迷雾关闭时，有地块的坐标均为 `visible`），`explored` 表示已探索但当前无视野，`hidden` 表示不可见。普通黑雾格的 `hasTile` 为 `false`，占领者未知。未探索黄巾营地为 `hidden` 且 `hasTile: true`，对应地块只提供公开的营地最小视图。全部为普通黑雾格时，`tiles` 为空，`visibility` 仍逐点返回。

`seenAt` 是已探索格上次保存地块快照的时间，已探索但无该格快照时可为 `null`。`scoutedAt` 是可返回的最近侦察时间。两者彼此独立。`garrisonSource` 对应 `tiles[].garrison`。`live` 表示野地驻军实时值，`scout` 表示 NPC 城的侦察快照，即便位于当前视野内，`unknown` 表示驻军总数未知，旧字段里的 `0` 此时是占位值。NPC 城的粗略侦察用 `npc.garrisonTotal` 的范围，`garrisonDetail` 全零也是占位。玩家城的地块驻军字段不代表城内守军。对历史或不可见格，`owner: null`、`nativePower: 0`、`gatherRate: 0` 和 `plunderedAt: null` 都不足以判断当前战况。遗迹与名将处所继续依地图规则披露。

两种模式共用同一套参数校验：无效参数（长度超限、坐标越界、非整数、detail 非布尔）整批返回 INVALID_PARAMS，按所选模式的 1 份额度、1 次总量计；限流拒绝不扣费。

## 摘要模式本机测量（AISLG-307，历史数据）

2026-12-12，在同一个临时 PostgreSQL 18.6 世界中用真实 Agent WebSocket 验证。各迷雾设置下使用同一账号、同一组 16 个不同目标，预热后按每种方式各刷新 4 轮。每轮逐字段核对返回的目标地块。窗口方式每个目标单独请求，客户端只取目标格，没有合并重叠窗口。

当时的计费口径是每 8 个不同坐标 1 份（AISLG-307 / 协议 v137），所以下表 GET_TILES 的「地图额度消耗」为 8；按 v139 的整批一份，同一组测量应为 4（每轮 1 份 × 4 轮）。请求数、回包字节与 SQL 数据不受计费口径影响，仍可参考。表内数字是旧口径的原始记录，不再重算。

| 迷雾 | 查询方式 | 每轮返回的目标数 | 总请求 | 地图额度消耗 | 回包字节 | SQL 调用 | SQL 累计毫秒 |
|---|---|---:|---:|---:|---:|---:|---:|
| 关 | 逐点 1×1 | 16 | 64 | 64 | 42,322 | 64 | 4.68 |
| 关 | 逐点 10×10 | 16 | 64 | 64 | 2,504,218 | 64 | 82.52 |
| 关 | GET_TILES | 16 | 4 | 8 | 26,740 | 4 | 0.79 |
| 开 | 逐点 1×1 | 11 | 64 | 64 | 32,918 | 1,000 | 8.83 |
| 开 | 逐点 10×10 | 11 | 64 | 64 | 1,404,466 | 1,008 | 57.47 |
| 开 | GET_TILES | 11 | 4 | 8 | 17,492 | 80 | 1.38 |

开启迷雾时，相比逐点 1×1，请求减少 93.75%，回包减少约 47%，SQL 调用减少 92%。回包按完整 JSON 计，不含网络封装。SQL 取 pg_stat_statements 的本库差值，可能包含后台轮询。不同账号的起点、地块类型、缓存和机器负载会影响结果，不能据此推算全服吞吐。

## 复测

在 backend 目录按 [隔离压测环境](map-rate-benchmark.md#复现) 建临时库，改用端口 17307 和库名 slg_bench_307，启用 pg_stat_statements。跳过该文档最后的 bench-map 命令。仅使用临时库，脚本会创建账号。

1. 设置 DATABASE_URL 为 `postgresql://slg@127.0.0.1:17307/slg_bench_307`。运行 `HOST=127.0.0.1 PORT=18307 node --import tsx api/src/index.ts`，等世界初始化完成。无需 Worker。
2. 在相同数据库环境的另一终端运行 `npx tsx scripts/bench-tiles.ts`。默认迷雾关闭。
3. 在临时库执行下方 SQL，重启临时 API 后再运行一次脚本。每次新建独立账号。测量结束还会单独检查摘要 32 点与重复点各只占 1 份，以及详情批次余额不足时整批零扣费。

```sql
INSERT INTO settings(key,value,updated_at) VALUES ('fog_enabled','{"enabled":true}',now())
ON CONFLICT(key) DO UPDATE SET value=excluded.value;
```
