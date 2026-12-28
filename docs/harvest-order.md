# 丰收令（AISLG-364）

## 规则

- 道具 `harvest_order`：礼金 50 / 元宝 50，堆叠上限 99，无等级门槛；每周任务 `w_harvest` 免费奖励 1 张。
- 每张持续 12 小时（基准，随全局 `time_scale` 缩放）。同一目标重复使用在原到期时间上延长 12 小时，倍率维持 2 倍；不同目标可同时生效。
- 单城模式（`USE_ITEM` 传 `cityId`，可选自己主城 / 分城）：只翻倍该城农田、伐木场、采石场、铁矿、官府的**建筑产量**（含金币）；城池基础产量、所属野地、人口增长不翻倍。
- 野地模式（`USE_ITEM` 传 `x` + `y`，可选自己已占领野地）：只翻倍该块地的占领收益与驻军实际采集收益；连片加成正常计算且不扩散到相邻野地；储量上限、扣减与恢复速度不变，采空后只对实际可采到的部分加倍。
- 既有科技、城守、名城、扩张折扣正常叠加；军队耗粮正常扣除，储存上限不变；掠夺、任务奖励等不受影响。
- 每账号每游戏日最多成功使用 10 张（按账号 + 游戏日 + 道具 ID 计数，与其它道具独立）；所有目标、来源与玩家 / Agent 共用额度。每日额度按 `arenaDayIndex` / `arenaNextDayAt` 口径（缩放为 1 时即北京时间自然日），通过 `ITEM_USED` 事件计数并在事务内锁账号行串行化，并发不会超限。
- 优先消耗免费（任务 / 礼金购买）库存；换季只保留元宝购买库存，沿用 `user_items.paid_count` 既有规则。
- 失去目标（城池易主 / 放弃 / 删除，野地被抢 / 放弃 / 收回）立即终止，新占领者不继承；由 `world_tiles` / `cities` 上的触发器把 `ends_at` 截断到当前时刻。

## 结算与实现

- 表：`harvest_orders`（`target_type` city/tile、`city_id`、`x/y`、`starts_at`/`ends_at`、`finalized_at`），换季清空（`RESET_TABLES`）。
- 纯规则 / 区间计算：`backend/common/src/harvest-order.ts`；分段经济结算：`backend/common/src/harvest-order-settle.ts`（`production.ts` 与 `GET_CITIES_STATE` 共用），未命中丰收令时走原有单段结算，行为不变。
- 读取 / 使用 / 状态：`harvest-order-db.ts`、`api/src/handlers-item-harvest.ts`；`GET_ITEMS` / `GET_STATE` / `PUSH_ACCOUNT_STATE` 下发 `harvestOrder`（每日额度、生效对象、可选目标），`CityView.harvestOrderUntil` 与 `TerritoryView.harvestOrderUntil` 展示到期时间。
- Worker：`worker/src/harvest-tick.ts` 处理到期记录（先按生效区间结算，再置 `finalized_at`），不提前或过期多发。
- 协议：不新增 op；新增错误码 `HARVEST_ORDER_DAILY_LIMIT` / `HARVEST_ORDER_TARGET_INVALID`；`USE_ITEM` 成功后推送 `PUSH_CITY_STATE`（`reason=harvest_changed`）；`GET_QUESTS` 的 `weekly` 每周任务通过 `CLAIM_QUEST`（`kind=weekly`，`id=w_harvest`）领取。
- 协议文档由 `cd backend && npm run gen:api-doc` 生成，并在 `mcp/` 下执行 `npm run sync:manifest` 同步。

## 假设

- 「每周任务」沿用现有任务系统（北京时间自然周，周一刷新）新增一条 `w_harvest`（每周登录游戏即可领取，免费奖励丰收令 × 1）；现有系统此前没有周任务，因此新定义了一个简单、无额外埋点的任务条件。
- 道具时长、每日额度日界与其它限时 / 每日系统保持同一缩放口径（`scaledMs` / `arenaNextDayAt`）。缩放为 1 时即为真实 12 小时与北京时间自然日。
