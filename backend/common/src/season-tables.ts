// 换季时各表的去向（AISLG-134，docs/season-system.md §2.3）：每一张表必须且只能归入一类。
// - KEEP：换季后保留（账号身份与登录、运行时配置、公告、聊天屏蔽等）；
// - RESET：换季时清空（世界数据与账号游戏态、榜单快照）；
// - ARCHIVE：赛季历史（名人堂存档与荣誉），换季只追加、永不清空。
// 新增表时必须同步归类：单测 test/season-tables.test.ts 对照 information_schema 断言“所有表都已归类”。
// 清空的执行顺序与方式（DELETE / TRUNCATE、外键顺序）由换季引擎决定，这里只定义集合。

/** 换季后保留的表（账号行保留，赛季字段在 accounts 上单独重置） */
export const KEEP_TABLES: readonly string[] = [
  'accounts',
  'sessions',
  'agent_tokens',
  'wechat_identities',
  'google_identities',
  'oauth_identities',
  'settings',
  'announcements',
  'announcement_reads',
  'chat_blocks',
  // 联盟（v66，AISLG-181）：联盟本身与成员关系跨季保留（账号保留，社交关系随之保留）
  'alliances',
  'alliance_members',
  // 联盟外交关系（v77，AISLG-195）：与联盟一致跨季保留
  'alliance_relations',
  // 道具背包（v108，AISLG-251 起从 RESET 移到 KEEP）：元宝买的道具是真金白银，不能季末作废——
  // 换季只用 UPDATE 把 count 收敛到 paid_count、删掉 count = 0 的行（见 worker/src/season-reset.ts），
  // 不整表清空。礼金买的 / 发放的仍然换季作废（paid_count = 0，换季后收敛成 0 并被删除）。
  'user_items',
  // 充值订单与回调去重（v108，AISLG-251）：跨季保留——退款 / 拒付可能在赛季结束之后才到，
  // 收据与去重记录也不能随换季消失（accounts.ingot 更不会被重置）
  'topup_orders',
  'theme_purchases',
  'payment_webhook_events',
  // 兑换码（v109，AISLG-253）：批次、码、领取记录与兑换尝试全部跨季保留——兑换记录不能随换季消失
  //（一次性码只被用一次、通用码每个账号只领一次这两条约束靠它们；一次性码不限制同账号兑同批多张，AISLG-256），
  // 尝试记录只按 7 天保留期清理。
  // 福利发的道具走 grantItem（只加 count），那部分仍然随换季作废，元宝（accounts.ingot）不清零。
  'redeem_batches',
  'redeem_codes',
  'redeem_claims',
  'redeem_attempts',
];

/** 换季时清空的表：世界级 + 账号级游戏态 + 榜单快照 */
export const RESET_TABLES: readonly string[] = [
  // 世界级
  'world_tiles',
  'tile_army',
  'native_garrison_state',
  'famous_cities',
  // 固定城池（v143，AISLG-316）：只记录本季刷出的 50 座固定城，换季清空后按静态配置重新落位
  //（见 common/src/fixed-cities-db.ts）；城池名单与坐标在 common/src/fixed-cities.ts，跨季不变
  'fixed_cities',
  'fixed_city_skips',
  'npc_attacks',
  'moving_targets',
  'yt_events',
  'yt_camps',
  'yt_contrib',
  'city_discards',
  // 战功榜每日计数（v135，AISLG-302）：攻方 × 守方 × 日的计分次数，随赛季清空（账号的 pvp_merit 在换季时单独清零）
  'pvp_merit_daily',
  // 名城任期到期封禁（v111，AISLG-259）：封禁随赛季清空——上一季到期失去的名城，新季可以直接占回
  'famous_expiry_bans',
  // 账号级游戏态
  'cities',
  'city_transfers',
  'capital_swaps',
  'city_buildings',
  'city_army',
  'builds',
  'recruits',
  'city_defenses',
  // 野地设施（望楼，AISLG-232，v97）：随城池 / 世界清空
  'wilderness_facilities',
  // 伤兵 / 俘虏 / 逃兵三池（v85，AISLG-212）：随城池清空
  'city_troop_pools',
  'defense_crafts',
  'city_assist',
  'marches',
  'battle_reports',
  'scout_intel',
  'events',
  'account_techs',
  'tech_research',
  'account_heroes',
  'tavern_candidates',
  'famous_heroes',
  'hero_unlocks',
  'hero_friendship',
  // 名将待领取资格（v172，AISLG-365）：只在本季有效，换季清空、不能跨季领取
  'hero_pending_grants',
  // 名将被俘频率限制（v94，AISLG-228）：每账号最近一次被俘时刻，换季清空
  'hero_capture_limits',
  'arena_entries',
  'arena_daily',
  'arena_matches',
  'star_tower_progress',
  'star_tower_matches',
  'quest_claims',
  'quest_claims_once',
  // 能工巧匠令每日使用额度（AISLG-363）：随赛季清空（跨游戏日也会自然归零）
  'artisan_order_daily_uses',
  // 丰收令生效记录（v171，AISLG-364）：随赛季清空
  'harvest_orders',
  'signin_state',
  'agent_plans',
  'agent_daily_reports',
  'win_streaks',
  'leaderboard_snapshots',
  'leaderboard_model_snapshots',
  'server_broadcasts',
  'chat_messages',
  'chat_reads',
  // 联盟的申请与邀请（v66，AISLG-181）：换季清空；联盟频道消息在 chat_messages 里一并清
  'alliance_requests',
  'alliance_invites',
  // 联盟友好邀请（v77，AISLG-195）：换季清空
  'alliance_friend_invites',
  // 联盟地图标记（v69，AISLG-184）：换季清空
  'alliance_marks',
  // 联盟集结（v167，AISLG-348）：换季清空
  'alliance_rallies',
  'alliance_rally_members',
  // 联盟资源求助与捐助（v168，AISLG-350）：换季清空
  'alliance_help_requests',
  'alliance_help_donations',
  // 联盟榜快照（v70，AISLG-185）：与 leaderboard_snapshots 同理，换季清空（换季前已存档前三）
  'alliance_leaderboard_snapshots',
  // 剧本战场（v75，AISLG-198）：战场、报名 / 队伍 / 据点 / 军功与商店额度都随赛季清空
  'battlefield_events',
  'battlefield_participants',
  'battlefield_squads',
  'battlefield_strongholds',
  'battlefield_merit',
  'battlefield_purchases',
  // 声望与爵位（v76，AISLG-197）：每日俸禄领取记录换季清空（accounts 的声望 / 爵位在换季时单独清零）
  'market_orders',
  'market_trades',
  'nobility_claims',
  // 计谋（v86，AISLG-211）：计谋令与军功一起换季清零；城效果与免疫行随城 / 行军（同在 RESET 表里）一并清空
  'account_stratagem_tokens',
  'city_stratagem_effects',
  'stratagem_immunity',
  // 战争迷雾（v92，AISLG-224）：探索位图与上次看到的快照随赛季清空（fog_enabled 设置保留在 settings）
  'fog_explored',
  'fog_seen',
  // 遗迹与首探（v93，AISLG-227）：遗迹随新世界重新生成，首探记录随赛季清空
  'fog_relics',
  'fog_first_explores',
  // 五方势力（v99，AISLG-239）：老巢与吞城进度随赛季清空，下一季按 faction_enabled 重新生成
  //（势力城的归属记在 world_tiles.npc 快照里，随 world_tiles 一起清空）
  'factions',
  // 势力出兵（v100，AISLG-240）：围攻记录（在围 / 已结算 / 每周吞城计数）随赛季清空
  'faction_sieges',
  // 攻破老巢（v101，AISLG-241）：老巢战况（营数 / 残血 / 每营战力 / 灭亡）与贡献榜随赛季清空，
  // 下一季五家全部重生、贡献清零
  'faction_lairs',
  'faction_contrib',
  // 记仇（v116，AISLG-264）：每家对每个账号的报复仇恨随赛季清空（基础仇恨是榜单派生值，不入库；
  // 前 20 名榜单快照存 settings，下次读取时按「早于本季开始」立即重算）
  'faction_hatred',
];

/** 赛季历史：只追加，换季不清空 */
export const ARCHIVE_TABLES: readonly string[] = [
  'seasons',
  'season_archives',
  'season_archive_models',
  'season_honors',
];
