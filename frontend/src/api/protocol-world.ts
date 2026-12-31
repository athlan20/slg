// 世界地图、野地与 NPC 协议的类型镜像（v12 起，v13 更新）：唯一事实来源是
// backend/common/src/protocol-world.ts 与 protocol-battle.ts，对外文档为 docs/agent-api.md；
// protocol.ts 以 `export type { ... } from` 原名再导出，既有 import 路径不变。

import type { ArmyCounts, InitiatorRole, Resources, TroopKind } from './protocol';
import type { YtTileCampView } from './protocol-yt';
import type { FactionTileView } from './protocol-faction';
import type { BattleHeroView } from './protocol-hero';
import type { DefenseScoutView, DefenseUseView } from './protocol-defense';

/** 地形清单（v19 新增金矿 gold_mine）：平原 / 草原 / 森林 / 丘陵 / 荒漠 / 沼泽 / 湖泊 / 金矿 */
export type TerrainKind = 'plain' | 'grass' | 'forest' | 'hill' | 'desert' | 'marsh' | 'lake' | 'gold_mine';

export const TERRAIN_KINDS = [
  'plain',
  'grass',
  'forest',
  'hill',
  'desert',
  'marsh',
  'lake',
  'gold_mine',
] as const;

/** 野地加成可作用的资源（v19 起含金币：金矿地形） */
export type TerrainResource = 'food' | 'wood' | 'stone' | 'iron' | 'gold';

/** 地块类别：野地 / NPC 城池 / 玩家城池（主城与分城） */
export type TileKind = 'wilderness' | 'npc_city' | 'city';

/** 地块占领者（占领野地的城，或城池地块的城主） */
export interface TileOwnerView {
  accountId: string;
  username: string;
  cityId: string;
  cityName: string;
  /** 占领者爵位（v76，AISLG-197） */
  nobility: number;
  nobilityName: string;
  /** 展示称号（v119，AISLG-271）：该账号自动挑选的 1 个称号原文，没有称号为 null；已探索但不在实时视野内的格恒为 null */
  displayTitle: string | null;
  /** 有任意一个冠军称号（v119；亚军 / 季军不算） */
  champion: boolean;
  /** 这座城是否为该账号的主城（v119）：冠军金色描边只画主城，分城不描 */
  mainCity: boolean;
  /** 占领者与自己同属一个联盟（v67，AISLG-182）：盟友的地块不能攻击 / 侦察，地图单独着色；自己的地块为 false */
  ally: boolean;
  /** v77（AISLG-195）：与占领者的关系 self / ally / friendly / hostile / neutral */
  relation: 'self' | 'ally' | 'friendly' | 'hostile' | 'neutral';
  /** v95（AISLG-226）：本账号现在能否向该占领者协防；解除友好冷却期内 relation 仍为 friendly，但为 false */
  canAssist: boolean;
}

/** NPC 城池库存档位（v23 AISLG-55；相对该城初始库存，不给精确数值） */
export type NpcStockTier = 'rich' | 'normal' | 'low' | 'empty';

/** 名城独有效果（v62，AISLG-166）：kind 种类，percent 数值（城墙为额外百分点），resources 仅 territory 有（野地产出的资源） */
export interface FamousEffectView {
  kind: 'wall' | 'tower' | 'territory' | 'march' | 'warehouse';
  percent: number;
  resources: Array<keyof Resources> | null;
}

/** 名城标识与当前阶段（v24，AISLG-56） */
export interface FamousTileView {
  /** 名城首探者（v93）：迷雾关闭时缺省；尚无人首探为 null */
  firstExplorer?: string | null;
  name: string;
  /** outer=外围阶段（须先清外围）；keeper=外围已清、可攻城守并占领 */
  stage: 'outer' | 'keeper' | null;
  /** 占领后的独占加成：该城产量 +N% */
  bonusPercent: number;
  /** 城守阶段：外围恢复满编的时刻（ISO 8601）；外围阶段为 null */
  recoversAt: string | null;
  /** 占领后得到的名城独有效果（v62，AISLG-166） */
  effect: FamousEffectView | null;
}

/** 野地上的设施（v97，AISLG-232）：对所有人可见的部分——有望楼、几级 */
export interface TileFacilityView {
  kind: 'watchtower';
  /** 已建成的等级（1..3） */
  level: number;
}

/** 进行中的建造 / 升级（v97，AISLG-232；只有主人能看到） */
export interface FacilityBuildingView {
  /** 目标等级（1..3） */
  toLevel: number;
  /** 完成时刻（ISO 8601） */
  finishAt: string;
}

/** 本城名下野地的设施（CityView.territory[].facility；含建造进度，主人可见） */
export interface TerritoryFacilityView {
  kind: 'watchtower';
  /** 已建成的最高等级；正在新建第一级时为 0 */
  level: number;
  /** 已建成等级的视野半径（切比雪夫距离，格）；level 为 0 时为 0。
   *  丘陵上的野地是**加成后的有效半径**（1 / 2 / 3 级 8 / 10 / 12，AISLG-233） */
  visionRadius: number;
  /** 进行中的建造 / 升级；没有则为 null */
  building: FacilityBuildingView | null;
}

/** 地图窗口内一格的视图 */
export interface TileView {
  /** 遗迹（v93，AISLG-227）：已探索或视野内且未领取才有 */
  relic: RelicTileView | null;
  /** 名将处所（v93，AISLG-227）：已探索或视野内才有 */
  heroSite: HeroSiteView | null;
  /** 野地上的设施（v97，AISLG-232）：只要能看到这块地就能看到有望楼与它的等级（不含建造进度）；
   *  没盖、或还在建第一级时为 null */
  facility: TileFacilityView | null;
  /** 势力归属（v99，AISLG-239）：被某方势力吞并的 NPC 城（isLair=false）或老巢地块（isLair=true）；
   *  其余地块、开关关闭、已探索但不在视野内为 null */
  faction: FactionTileView | null;
  x: number;
  y: number;
  terrain: TerrainKind;
  kind: TileKind;
  /** 野地 / NPC 城池等级；玩家城池为 0 */
  level: number;
  owner: TileOwnerView | null;
  /** 地块驻军总数 */
  garrison: number;
  /** NPC 城池库存档位（v23 AISLG-55）；非 NPC 城为 null */
  npcStockTier: NpcStockTier | null;
  /** 名城信息（v24，AISLG-56）；非名城为 null */
  famous: FamousTileView | null;
  /** 名城任期到期时刻（v111，AISLG-259）：被玩家占领的名城格才有值，到期重归无主；其余为 null */
  famousExpiresAt: string | null;
  /** 本账号在这座名城上的到期封禁截止（v111，AISLG-259）：到期失去这座城后 48 小时内不能占回；无封禁为 null */
  bannedUntil: string | null;
  /** 黄巾营地 / 张角老巢（v29 AISLG-76）：地块上有进行中的营地时给出；其余为 null */
  camp: YtTileCampView | null;
  /** 玩家城的保护状态（v38 AISLG-122）：新手保护 / 被动免战 / 主动免战的截止时刻；
   *  非玩家城地块、自己的城为 null */
  protection: TileProtectionView | null;
  /** 他人分城的当前城防值（v40，AISLG-124；非 null 即可被「占领」攻打的分城）；
   *  主城 / 野地 / NPC 城 / 自己的城为 null */
  durability: number | null;
  /** 在野名将标记（v54，AISLG-144）：该野地落有尚未被获得的在野名将 */
  wildFamous: boolean;
  /** 野地储量（v61，AISLG-165）：仅野地有值；数值与预计时刻只对归属方与侦察过的账号给出 */
  reserve: ReserveView | null;
  /** 最近一次成功掠夺的时间（v16 详情；v175 AISLG-392 实时视野地图摘要同步透出，ISO 8601）：
   *  野地 18 小时、NPC 城 24 小时冷却；迷雾下 explored 或未探索黄巾营地恒为 null */
  plunderedAt?: string | null;
  /** 战争迷雾（v92，AISLG-224）：visible 实时视野；explored 已探索（动态字段为 null / 0）。缺省按 visible */
  fog?: 'explored' | 'visible';
  /** 已探索时为上次看到的时间（ISO）；实时视野为 null */
  seenAt?: string | null;
}

/** 野地储量视图（v61，AISLG-165）：档位对所有人可见，数值与预计时刻仅归属方与侦察过的账号可见 */
export interface ReserveView {
  tier: 'ample' | 'normal' | 'depleted';
  current: number | null;
  cap: number | null;
  eta: { kind: 'empty' | 'full'; at: string } | null;
}

/** 玩家城地块的保护状态（v38，AISLG-122）；三个截止任一未到即受保护 */
export interface TileProtectionView {
  /** 新手保护截止（账号级；别人不能侦察 / 攻击） */
  newbieUntil: string | null;
  /** 被动免战截止（城级：被攻破 / 被抢后；玩家与 NPC 都不能再打这座城） */
  truceUntil: string | null;
  itemTruceUntil?: string | null;
  /** 主动免战截止（账号级：开着时别人打不了他，含抢他的野地） */
  shieldUntil: string | null;
  /** 换主保护截止（v39 AISLG-123：野地刚被抢占后的保护期内谁都不能再抢；城池为 null） */
  ownerChangedUntil: string | null;
}

/** 单格详情（GET_TILE；v13 起 NPC 城池详情需侦察，v16 起下发掠夺冷却时间，
 *  v23 起任意侦察过的地块都带 scoutedAt） */
export interface TileDetailView extends TileView {
  cityOccupy?: {
    kind: 'ordinary' | 'fixed' | 'legacy' | 'special' | 'main';
    targetGovernment: number;
    denial: import('./protocol').ErrorCode | null;
  } | null;
  garrisonDetail: ArmyCounts;
  /** 未占领野地的原住守军参考战力；其余为 0 */
  nativePower: number;
  /** 野地收益预览；非野地为 null */
  wilderness: { resource: TerrainResource; bonusRate: number; gatherRate: number } | null;
  /** NPC 城池驻军与库存（侦察快照）；未侦察或非 NPC 城为 null */
  npc: {
    garrison: ArmyCounts;
    stock: Resources;
    /** 侦察详细度（v27 AISLG-77）；缺省视为 exact */
    scoutDetail?: 'rough' | 'kinds' | 'exact';
    garrisonTotal?: { min: number; max: number };
  } | null;
  /** 最近一次侦察该地块的时间；从未侦察为 null */
  scoutedAt: string | null;
  /** 最近一次成功掠夺的时间（v16）；野地距其 18 小时、NPC 城距其 24 小时内处于掠夺冷却，从未被掠为 null */
  plunderedAt: string | null;
  /** 在野名将情报（v54）：侦察后给出名字与属性 */
  wildFamousIntel: { scouted: boolean; name: string | null; attrs: { lead: number; force: number; wit: number } | null } | null;
  /** 城防器械（v73 AISLG-193）：自己的城给精确库存，他人的城给侦察快照；其余为 null */
  defenses: DefenseScoutView | null;
  /** 协防部队（v74）：自己的城 / 盟友的城给 "谁在协防、带了多少兵"；其余为 null */
  assists: import('./protocol-assist').AssistView[] | null;
  /** 望楼的建造 / 升级进度（v97，AISLG-232）：只有占着这块地的城的主人看得到，其余为 null */
  facilityBuilding: FacilityBuildingView | null;
}

/** 本城占领的野地（CityView.territory 元素） */
export interface TerritoryView {
  x: number;
  y: number;
  terrain: TerrainKind;
  level: number;
  resource: TerrainResource;
  /** 占领加成（/小时） */
  bonusRate: number;
  /** 驻军采集（/小时；v61 起受储量约束） */
  gatherRate: number;
  /** 野地储量（v61，AISLG-165） */
  reserve: ReserveView;
  garrison: number;
  /** 所属连片块数（v23 AISLG-59；同地形 4 向相邻；单块为 1） */
  clusterSize: number;
  /** 连片产量加成（百分数：3–4 块 10 / ≥5 块 20；不足 3 块为 0） */
  clusterBonusPercent: number;
  /** 这块地上的望楼（v97，AISLG-232）：等级、视野半径与进行中的建造 / 升级；没盖为 null */
  facility: TerritoryFacilityView | null;
  /** 该野地的丰收令生效截止时刻（v171，AISLG-364；ISO 8601；null = 未生效） */
  harvestOrderUntil?: string | null;
}

/** 出征任务（v16）：plunder 掠夺（缺省）/ occupy 占领；v26 transport 运输（目标限本账号另一座城，须带 cargo） */
export type MarchTask = 'plunder' | 'occupy' | 'transport' | 'assist';

/** 行军视图 */
export interface MarchView {
  id: string;
  fromCityId: string;
  /** plunder/occupy/scout/transfer/attack=目标地块；return=折返涉及的地块 */
  x: number;
  y: number;
  troops: ArmyCounts;
  /** v16 新增 plunder（掠夺）/ occupy（占领）/ reinforce（增援）；attack 仅存量在途行军 */
  purpose: 'plunder' | 'occupy' | 'reinforce' | 'attack' | 'scout' | 'transfer' | 'transport' | 'intercept' | 'return' | 'assist';
  status: 'marching' | 'arrived' | 'returned';
  initiator: InitiatorRole;
  startedAt: string;
  arriveAt: string;
  resolvedAt: string | null;
  /** 随行运送的资源（v26 AISLG-79；运输及其撤回 / 失效返程行军为 Resources，其余 null） */
  cargo: Resources | null;
  /** 截击的移动目标 id（v28 AISLG-78；purpose='intercept' 及其撤回后的返程行军有值，其余 null） */
  targetId: string | null;
  /** 截击埋伏开始时刻（v35 AISLG-112）：提前到达原地埋伏等目标经过；此时 arriveAt = 预计接战时刻。其余 null */
  ambushAt: string | null;
  /** 随队武将 id（v36 AISLG-114；返程沿用同一武将，回城后自然释放），其余 null */
  heroId: string | null;
  /** 金蝉脱壳已用过（v86，AISLG-211）：同一支返程部队只能用一次 */
  stratagemUsed: boolean;
}

/** 战报中一方的汇总（攻方 / 守方共用；v13） */
export interface BattleSideView {
  name: string;
  troops: ArmyCounts;
  losses: ArmyCounts;
  survivors: ArmyCounts;
  damage: number;
  /** 总单位数 = Σ troops（v21 AISLG-33；服务端按 troops 汇总下发） */
  units: number;
  /** 总血量 = Σ troops × 单兵生命（v21 AISLG-33） */
  totalHp: number;
  /** 编成平均射程（v21 AISLG-30，1 位小数；判断远程威胁用 maxRange / rangedUnits） */
  avgRange: number;
  /** 编成中单兵射程的最大值（v23 AISLG-49；空编成为 0）：对方远超我方即单方面压制信号 */
  maxRange: number;
  /** 远程单位数 = 射程超过近战基准（>10）的单位数（v23 AISLG-49） */
  rangedUnits: number;
  /** 该方武将（v36 AISLG-114/115）：攻方 = 随队武将、守方 = 城守（仅守城战）；未配将 / 历史战报为 null / 缺省 */
  hero?: BattleHeroView | null;
  /** 伤兵（v85 AISLG-212）：本方损失中进入伤兵营的部分（玩家一方各兵种 floor(20%)；NPC 为全 0）；阵亡 = losses − wounded − captured；历史战报缺省视为 0 */
  wounded?: ArmyCounts;
  /** 被胜方抓走的部分（v85；只含基础七兵种，败方才有；胜方 / 历史战报缺省视为 0） */
  captured?: ArmyCounts;
  /** 抓到的俘虏（v85；胜方为玩家时才有——从败方损失抓 10% 进胜方城的俘虏营；平局 / NPC 胜为缺省 0） */
  captives?: ArmyCounts;
}

/** 战报的逐回合统计（v13） */
export interface BattleRoundLogEntryView {
  round: number;
  attackerDamage: number;
  defenderDamage: number;
  attackerKilled: number;
  defenderKilled: number;
  /** 本回合箭塔伤害（v30 AISLG-82；已含在 defenderDamage 内；缺省 0） */
  towerDamage?: number;
}

/** Agent 写回的战报点评（v23，AISLG-53；一份战报最新一条，重写覆盖） */
export interface BattleReportCommentView {
  text: string;
  updatedAt: string;
}

/** 战报快捷分类筛选（v166 AISLG-347） */
export type BattleReportCategory = 'all' | 'pvp' | 'city';

/** 战报视图（GET_BATTLE_REPORTS / PUSH_BATTLE_REPORT 共用；v13） */
export interface BattleReportView {
  id: number;
  x: number;
  y: number;
  kind: 'wilderness' | 'npc_city' | 'npc_raid' | 'city_raid' | 'intercept' | 'yellow_turban' | 'pvp_raid' | 'pvp_wilderness' | 'pvp_conquest' | 'battlefield' | 'faction_lair';
  role: 'attacker' | 'defender';
  won: boolean;
  rounds: number;
  endReason: 'defender_wiped' | 'attacker_wiped' | 'round_limit' | 'no_contact';
  /** 未接战结果（v28 AISLG-78，仅 kind='intercept'）：missed 扑空 / gone 目标消失；此时 endReason='no_contact'、rounds=0 */
  contact?: 'missed' | 'gone';
  attacker: BattleSideView;
  defender: BattleSideView;
  wallDefensePercent: number;
  /** 箭塔造成的总伤害（v30 AISLG-82；已含在 defender.damage 内；缺省 0） */
  towerDamage?: number;
  /** 冲车破墙（v33 AISLG-86）：开战时城墙减伤原值 → 破墙后（百分数）；无冲车 / 非攻城战为缺省 */
  wallBreak?: { from: number; to: number };
  /** 城防器械用量（v73 AISLG-193）：守城战实际用掉的器械，一种一项；无器械 / 未触发为缺省 */
  defenses?: DefenseUseView[];
  /** 协防方视角的自身伤亡（v74）：只有协防方的战报带本字段 */
  assistLosses?: ArmyCounts;
  /** 本次掠夺的收益倍数（v118，AISLG-270；v122 起野地与 NPC 城合计同一档；v130 起两档）：100 / 20，
   *  只有掠夺（野地 / NPC 城）会低于 100；缺省视同 100 */
  lootPercent?: number;
  /** 因城池储量上限作废的资源（v118）：缺省 = 没有作废 */
  wasted?: Resources;
  /** 本场获得的战功（v129，AISLG-302）：仅攻方视角的玩家城战报；缺省 = 无 */
  pvpMerit?: number;
  /** 本应计战功但同攻守双方当日已满 3 次（v129） */
  pvpMeritCapped?: boolean;
  /** v158：本次占领攻破或易主时目标城的保护截止。 */
  protectedUntil?: string | null;
  /** v163（AISLG-346）：pvp_conquest 未换主时的阶段性掠夺明细（普通 PvP 掠夺池 × 50% 再受负重上限约束；换主或战败时缺省）。 */
  loot?: Resources;
  roundLog: BattleRoundLogEntryView[];
  /** Agent 点评（v23 AISLG-53）；尚无点评时为 null */
  comment: BattleReportCommentView | null;
  createdAt: string;
}

/** SCOUT 请求载荷（v13） */
export interface ScoutRequestData {
  x: number;
  y: number;
  count: number;
  /** v36（AISLG-114）：可选随队武将 id */
  heroId?: string | null;
}

export interface ScoutResponseData {
  march: MarchView;
}

/** RECALL_MARCH 请求载荷（v13） */
export interface RecallMarchRequestData {
  marchId: string;
}

export interface RecallMarchResponseData {
  march: MarchView;
}

/** GET_BATTLE_REPORTS 响应（v13） */
export interface GetBattleReportsResponseData {
  reports: BattleReportView[];
}

/** PUSH_BATTLE_REPORT（op 2007）推送载荷（v13） */
export interface BattleReportPushData {
  report: BattleReportView;
}

/** PUSH_BATTLE_REPORT_COMMENT（op 2009）推送载荷（v23 AISLG-53） */
export interface BattleReportCommentPushData {
  reportId: number;
  comment: BattleReportCommentView;
}

/** 侦察情报快照（march_completed 事件 detail.intel 与 scout_intel 表共用形态；v13，
 *  v23 AISLG-62 起前端用于渲染侦察报告） */
export interface ScoutIntel {
  x: number;
  y: number;
  kind: TileKind;
  terrain: TerrainKind;
  level: number;
  /** 地块占领者；无主为 null */
  owner: { username: string; cityName: string } | null;
  /** 地块驻军（侦察时刻的快照） */
  garrison: ArmyCounts;
  /** 守方城墙防御加成（百分数；其余 0） */
  wallDefensePercent: number;
  /** 侦察详细度（v27 AISLG-77）：rough 时 garrison 全 0、kinds 时各兵种为近似值；缺省视为 exact（历史情报） */
  detail?: 'rough' | 'kinds' | 'exact';
  /** 总兵力范围（v27）：exact 时 min = max */
  garrisonTotal?: { min: number; max: number };
  /** NPC 城池可掠夺库存快照；非 NPC 城为 null */
  npcStock: Partial<Record<'gold' | 'wood' | 'food' | 'stone' | 'iron', number>> | null;
  /** 情报获取时间（ISO 8601） */
  scoutedAt: string;
  /** 城防器械（v73 AISLG-193）：玩家城池才有；按侦察科技三档 */
  defenses?: DefenseScoutView | null;
  /** 欺敌识破标记（v86，AISLG-211）：目标城有欺敌效果且本次侦察识破时才有（此时 garrison 是真实值）；
   *  没识破时没有任何标记，garrison 是按倍数换算后的假驻军。被识破不通知施计方 */
  deception?: { stratagem: import('./protocol-stratagem').StratagemKind; name: string; seen: true };
}

/** GET_STATE 响应的 cities 元素：账号全部城池（主城在前） */
export interface CityRefView {
  id: string;
  name: string;
  level: number;
  x: number | null;
  y: number | null;
  isMain: boolean;
  kind?: 'main' | 'ordinary' | 'fixed' | 'legacy';
  fixedCityId?: number | null;
  /** v76（AISLG-197）：城池称号与账号爵位 */
  title: string;
  nobility: { index: number; name: string };
}

/** GET_STATE 响应的 branch：分城与野地名额（v24，AISLG-58；v173 AISLG-370 共用 60 分城 / 500 合计上限） */
export interface BranchInfoView {
  /** 现有非主城总数（ordinary + fixed + legacy） */
  count: number;
  /** 分城共用上限（v173 AISLG-370 起恒为 60；普通分城与固定城共用） */
  limit: number;
  /** 普通分城持有数 */
  ordinaryCount?: number;
  /** 兼容字段（v173 起为 60，不再是旧的 5 座限制） */
  ordinaryLimit?: number;
  /** 固定城持有数（v173 新增） */
  fixedCount?: number;
  /** 普通分城 + 固定城共用计数（v173 新增，上限 60） */
  sharedCount?: number;
  /** 普通分城 + 固定城共用上限（60，v173 新增） */
  sharedLimit?: number;
  /** 账号下全部城（含主城）所属野地总数（v173 新增） */
  wildernessCount?: number;
  /** 除主城外城池 + 全部城所属野地合计（v173 新增，上限 500） */
  totalCount?: number;
  /** 分城与野地合计上限（500，v173 新增） */
  totalLimit?: number;
  /** 账号级资产上限拒绝原因（v173 新增） */
  holdingDenial?: 'BRANCH_LIMIT' | 'TERRITORY_TOTAL_LIMIT' | null;
  ordinaryDenial?: 'GOVERNMENT_TOO_LOW' | 'BRANCH_LIMIT' | 'TERRITORY_TOTAL_LIMIT' | null;
  /** 占领无主 NPC 城所需的主城官府最低等级 */
  minGovernment: number;
  /** 现有旧名城数（v111，AISLG-259） */
  famousCount: number;
  /** 同时可占旧名城数上限（v111，AISLG-259：恒为 1） */
  famousLimit: number;
}

/** GET_WORLD_MAP 响应 */
export interface WorldMapResponseData {
  size: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** 战争迷雾开关 fog_enabled 的当前值（v97，AISLG-232）：关闭时望楼不产生视野效果 */
  fogEnabled?: boolean;
  tiles: TileView[];
}

/** 视野内他人部队的规模档位（v96，AISLG-230）：小股 1–499 / 中军 500–4 999 / 大军 5 000+ */
export type VisibleMarchScale = 'small' | 'medium' | 'large';

/** 他人部队的主人关系（v96）：与地块 owner.relation 同一口径（解除友好冷却期内为 friendly） */
export type VisibleMarchRelation = 'ally' | 'friendly' | 'hostile' | 'neutral';

/** 视野内一支他人部队（v96，AISLG-230）：没有目标格 / 出发城 / 时刻 / 兵力 / 兵种 / 将领 / 任务类型 */
export interface VisibleMarchView {
  /** 行军 id，与来袭预警的 attackId（= 后端 marchId）匹配 */
  id: string;
  /** 当前位置（格坐标，1 位小数） */
  x: number;
  y: number;
  /** 速度（格/秒），只用来外推图标位置 */
  vx: number;
  vy: number;
  returning: boolean;
  scale: VisibleMarchScale;
  owner: { username: string; allianceName: string | null; relation: VisibleMarchRelation };
}

/** GET_VISIBLE_MARCHES 响应（v96） */
export interface GetVisibleMarchesResponseData {
  serverTime: string;
  marches: VisibleMarchView[];
}

/** 小地图城池点位的归属：本方 / 他方玩家城池 / NPC 城池 / 未被占领的名城 */
/** famous_rumor（v92）：未探索的名城在锚点上的大致方位 */
export type MapOverviewSide =
  | 'own' | 'ally' | 'friendly' | 'hostile' | 'enemy' | 'npc' | 'famous' | 'famous_rumor'
  | 'relic' | 'hero_site' | 'hero_site_claimed';

/** 遗迹（v93，AISLG-227）：未领取的遗迹；kind 与后端 RELIC_KINDS 一致 */
export type RelicTier = 'common' | 'rare' | 'legendary';
export type RelicKind = 'granary' | 'lumberyard' | 'quarry' | 'ironworks' | 'caravan' | 'battlefield' | 'treasury' | 'mausoleum';
export interface RelicTileView {
  tier: RelicTier;
  kind: RelicKind;
}

/** 名将处所（v93，AISLG-227）：claimed = 名将已被招揽（已出山） */
export interface HeroSiteView {
  name: string;
  hero: string;
  claimed: boolean;
}

/** GET_MAP_OVERVIEW（op 95）请求载荷（v174，AISLG-384）：缺省 / true 返回全部点位，false 时仅省略 side=npc 的普通 NPC 城 */
export interface MapOverviewRequestData {
  /** 是否返回普通 NPC 城点位（side=npc）；缺省 true 兼容旧客户端与 Agent */
  includeNpc?: boolean;
}

/** GET_MAP_OVERVIEW 响应（v58，AISLG-160）：城池点位 [x, y, side]，按 y 行 x 列排序；野地不返回 */
export interface MapOverviewResponseData {
  size: number;
  at: string;
  cities: Array<[number, number, MapOverviewSide]>;
  /** 迷雾开启时才有（v92）：已探索区块位图（base64，1250 字节）与探索进度（%） */
  exploredChunks?: string;
  exploredPercent?: number;
}

/** MARCH 请求载荷：troops 至少一种 > 0；task 为 v16 出征任务（缺省 plunder） */
export interface MarchRequestData {
  x: number;
  y: number;
  troops: Partial<Record<TroopKind, number>>;
  task?: MarchTask;
  /** v28（AISLG-78）：截击移动目标——目标 id；此时 (x, y) 须是该目标路线上尚未过去的格 */
  targetId?: string;
  /** v26：task='transport' 必填，五项非负整数、总量 ≥ 1 且 ≤ 编队负重 */
  cargo?: Partial<Resources>;
  /** v36（AISLG-114）：可选随队武将 id（一支部队至多一名；城守 / 重伤 / 欠饷 / 已随行的不可选） */
  heroId?: string | null;
}

export interface MarchResponseData {
  march: MarchView;
}

/** RECALL_GARRISON 响应：地块无驻军时 march 为 null（占领同时清除） */
export interface RecallGarrisonResponseData {
  march: MarchView | null;
}

/** PUSH_MARCH_STATE（op 2005）推送载荷 */
export interface MarchStatePushData {
  /** march_time_changed=到达时刻被计谋改写（v86，AISLG-211：金蝉脱壳 / 八门金锁），march 为改后的行军 */
  reason: 'march_started' | 'march_arrived' | 'march_returned' | 'march_time_changed';
  march: MarchView;
  /** v146（AISLG-321）：仅侦察行军到达（reason='march_arrived' 且 march.purpose='scout'）时附带完整侦察快照 */
  intel?: ScoutIntel;
}

/** PUSH_TILE_STATE（op 2006）推送载荷 */
export interface TileStatePushData {
  reason:
    | 'wilderness_occupied'
    | 'wilderness_lost'
    | 'npc_city_occupied'
    | 'npc_attack_repelled'
    | 'garrison_reinforced'
    /** v40（AISLG-124）：分城被玩家占领易主 / 城防值被打掉一截 */
    | 'city_conquered'
    | 'city_durability_hit'
    /** v97（AISLG-232）：望楼建成 / 升级完成（望楼随野地毁掉时走 wilderness_lost） */
    | 'facility_completed';
  tile: TileView;
}
