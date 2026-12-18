// 掠夺、负重与仓库保护的共用规则（v16，AISLG-4「仓库防掠夺保护与掠夺结算设计」；
// v21 AISLG-31 掠夺含金、AISLG-32 方案 A 掠城消费方接入）。
// API（MARCH 发起校验：任务合法性 / 冷却 / 占领上限）与 Worker（到达结算：战斗 →
// 负重装填 → 库存扣减 → 冷却落库）共用本文件，两侧不得各自再实现一套数值。
// 全部数值均为占位决策（未经数值评审）：仓库保护量、冷却时长、装填顺序与官府
// 野地上限的调整入口只在本文件；单兵负重在 troops.ts 的 TROOP_INFO.carry。
// 评审曲线与占位值清单见 docs/battle-calibration.md 的 v16 掠夺校准一节
// （backend/scripts/plunder-calibration.ts，npm run calibrate:plunder）。
// 玩家城池掠夺的消费方（v21，AISLG-32 方案 A）：NPC 袭击主城获胜后按被掠城
// 仓库等级调用 cityPlunderPool 计算可掠量；玩家互掠仍随玩家对抗阶段接入。

import { arenaNextDayAt } from './arena';
import type { Resources, TileKind } from './protocol';
import { scaledMs } from './time-scale';

/** 可被掠夺的资源与装填顺序（v21，AISLG-31「掠夺含金」：金币进入掠夺——
 *  野地池金 250×等级、NPC 城持久化库存与玩家城（NPC 掠城）按存量；
 *  顺序 = 金 → 粮 → 木 → 石 → 铁，先稀缺后充裕） */
export const PLUNDERABLE_KEYS = ['gold', 'food', 'wood', 'stone', 'iron'] as const;

export type PlunderableKey = (typeof PLUNDERABLE_KEYS)[number];

/** 仓库防掠夺保护总量 = 4000 × 等级（v16 决策，占位数值） */
export const WAREHOUSE_PROTECTION_TOTAL_PER_LEVEL = 4000;

/** 四资源固定均分系数（v16 决策：先固定均分，后续再开放按资源分配比例） */
export const WAREHOUSE_PROTECTION_SPLIT = 4;

/**
 * 单资源保护额 = 4000 × 仓库等级 ÷ 4 = 1000 × 仓库等级（粮 / 木 / 石 / 铁各自
 * 独立享有该额度）。不改变储量上限（rules.ts 既定边界）。
 * 消费方（v21，AISLG-32 方案 A）：NPC 袭击玩家主城获胜后按本额结算可掠量。
 * v86（AISLG-211）：protectionPercent 允许为负（趁火打劫降低保护；与名城加成同池相加
 * 后再算）——保护量 = 基础 × (100 + 加成 − 趁火打劫) / 100，最低 0。
 */
export function warehouseProtectionPerResource(warehouseLevel: number, protectionPercent = 0): number {
  const base = Math.max(0, Math.floor(warehouseLevel)) * (WAREHOUSE_PROTECTION_TOTAL_PER_LEVEL / WAREHOUSE_PROTECTION_SPLIT);
  return Math.max(0, Math.floor((base * (100 + protectionPercent)) / 100));
}

/** 可掠量 = max(0, 存量 − 保护额)；对单资源取值（金币不适用本函数） */
export function plunderableAmount(stock: number, protection: number): number {
  return Math.max(0, Math.floor(stock) - Math.max(0, protection));
}

/**
 * 仓库保护扣除后的可抢池（纯函数）：粮/木/石/铁按仓库等级保护
 * （warehouseProtectionPerResource）扣减；金币**原样透传**，口径由调用方决定
 * （NPC 袭城 × 5%、玩家互掠 × 10%——见 cityPlunderPool / pvpPlunderPool）。
 */
export function warehouseProtectedPool(
  resources: Resources,
  warehouseLevel: number,
  protectionPercent = 0,
): Record<PlunderableKey, number> {
  const protection = warehouseProtectionPerResource(warehouseLevel, protectionPercent);
  return {
    gold: Math.max(0, Math.floor(resources.gold)),
    food: plunderableAmount(resources.food, protection),
    wood: plunderableAmount(resources.wood, protection),
    stone: plunderableAmount(resources.stone, protection),
    iron: plunderableAmount(resources.iron, protection),
  };
}

/** NPC 袭击玩家主城的金币可抢比例（v41，AISLG-125：金币不受仓库保护，但单次
 *  最多抢走存量的 5%——比玩家互掠的 10% 更轻，被 NPC 打不比被玩家打狠） */
export const NPC_CITY_GOLD_SHARE = 0.05;

/**
 * 玩家城池被 NPC 攻破（v21，AISLG-32 方案 A）的可掠池（纯函数）：粮/木/石/铁按
 * 仓库等级保护（不加比例上限）；金币不受仓库保护，但单次最多抢走存量的 5%
 * （v41，AISLG-125；此前为全额）。实际带走仍受 NPC 幸存部队负重限制。
 * 玩家互掠的可抢池见 protection.ts 的 pvpPlunderPool（金币 10%、四资源 30%、
 * 等级差衰减），不复用本函数的金币口径。
 */
export function cityPlunderPool(
  resources: Resources,
  warehouseLevel: number,
  protectionPercent = 0,
): Record<PlunderableKey, number> {
  const pool = warehouseProtectedPool(resources, warehouseLevel, protectionPercent);
  return { ...pool, gold: Math.floor(pool.gold * NPC_CITY_GOLD_SHARE) };
}

/**
 * 掠夺冷却时长（AISLG-332）：野地 18 小时，NPC 城 24 小时。
 * 记录在 world_tiles.plundered_at，按目标地块全服共享；冷却内到达的在途部队
 * 仍照常战斗，但资源收益为零。
 */
export const WILDERNESS_PLUNDER_COOLDOWN_HOURS = 18;
export const NPC_CITY_PLUNDER_COOLDOWN_HOURS = 24;

/** 实际生效的冷却时长：基准受全局时间缩放 ÷ scale（AISLG-38），判定时刻取当前值 */
export function plunderCooldownMs(kind: TileKind): number {
  const hours = kind === 'wilderness' ? WILDERNESS_PLUNDER_COOLDOWN_HOURS : NPC_CITY_PLUNDER_COOLDOWN_HOURS;
  return scaledMs(hours * 60 * 60 * 1000);
}

/** 冷却判定：plunderedAt 距 now 不足冷却时长 → 仍在冷却内；空值为未掠夺过 */
export function inPlunderCooldown(plunderedAt: Date | string | null, now: Date, kind: TileKind): boolean {
  if (plunderedAt === null || plunderedAt === undefined) {
    return false;
  }
  const at = plunderedAt instanceof Date ? plunderedAt : new Date(plunderedAt);
  const ts = at.getTime();
  return Number.isFinite(ts) && now.getTime() - ts < plunderCooldownMs(kind);
}

/**
 * 官府等级 = 该城可占领的野地数上限（v16 决策，占位）：占领以「该城占领野地数
 * 低于官府等级」为前提，MARCH 发起时初核、Worker 到达时在锁内复核（超限则胜利
 * 后不改变归属，幸存部队返程并记录 denial=TERRITORY_LIMIT）。
 */
export function territoryLimit(governmentLevel: number): number {
  return Math.max(0, Math.floor(governmentLevel));
}

/** 负重装填顺序：金 → 粮 → 木 → 石 → 铁（v21 AISLG-31；v16 为 粮→木→石→铁） */
export const PLUNDER_LOAD_ORDER: readonly PlunderableKey[] = PLUNDERABLE_KEYS;

/** 战利品形态：金币 + 四基础资源（v21 起金币参与掠夺） */
export type PlunderLoot = Pick<Resources, PlunderableKey>;

/**
 * 按负重的战利品装填（纯函数，不修改入参）：从可掠池按 金→粮→木→石→铁 顺序装满
 * carry，逐项取整、不超额。carry 为 0 或池空时返回全 0。
 */
export function loadByCarry(carry: number, pool: Partial<Record<PlunderableKey, number>>): PlunderLoot {
  let remaining = Math.max(0, Math.floor(carry));
  const loot: PlunderLoot = { gold: 0, food: 0, wood: 0, stone: 0, iron: 0 };
  for (const key of PLUNDER_LOAD_ORDER) {
    if (remaining <= 0) {
      break;
    }
    const available = Math.max(0, Math.floor(pool[key] ?? 0));
    const take = Math.min(remaining, available);
    loot[key] = take;
    remaining -= take;
  }
  return loot;
}

/** 战利品合计（事件 / 校准统计用） */
export function lootTotal(loot: Partial<PlunderLoot>): number {
  return PLUNDERABLE_KEYS.reduce((sum, key) => sum + Math.max(0, Math.floor(loot[key] ?? 0)), 0);
}

// ---- v118（AISLG-270）：掠夺按账号每日递减；v122（AISLG-275）：野地与 NPC 城共用同一计数；
//      v130（AISLG-298）：调整为两档（1~1000 次 100%、超过 1000 次 20%） ----
// 同一个账号一个游戏日里的成功掠夺次数（野地 + NPC 城合计）越多，超过门槛后每次带回来的资源越少。
// 计数的日界与竞技场 / 武将每日次数同口径（arena.ts 的 arenaDayIndex / arenaNextDayAt：
// 东八区自然日，时间缩放时按缩放后的日长切分）。只有走 plunder-tick 掠夺结算的野地与
// NPC 城（含名城城守阶段）计数；黄巾营地 / 首领、名城外城、五方势力老巢、PvP 掠夺、
// 拦截缴获、占领 NPC 城都不计数、不打折。

/** 当天第 1..1000 次成功掠夺全额，第 1001 次起只剩两成（野地与 NPC 城共用） */
export const PLUNDER_DAILY_FULL_LIMIT = 1000;
/** 两档收益倍数（百分数）：1~1000 → 100%、1001 起 → 20% */
export const PLUNDER_LOOT_PERCENT_FULL = 100;
export const PLUNDER_LOOT_PERCENT_TAIL = 20;

/**
 * 当天第 dayCount 次（含本次，1 起）成功掠夺（野地或 NPC 城）的收益倍数（百分数）。
 * 纯函数：API（GET_STATE 的 plunderDaily.lootPercent）与 Worker（到达结算）共用。
 */
export function plunderLootPercent(dayCount: number): number {
  const n = Math.max(1, Math.floor(dayCount));
  return n <= PLUNDER_DAILY_FULL_LIMIT ? PLUNDER_LOOT_PERCENT_FULL : PLUNDER_LOOT_PERCENT_TAIL;
}

/** 战利品按倍数打折（纯函数）：每种资源乘 percent ÷ 100、向下取整 */
export function scaleLoot(loot: PlunderLoot, percent: number, expansionPercent = 100): PlunderLoot {
  const p = Math.max(0, Math.floor(percent));
  // 扩张百分比精确到 0.01%，装车量只在最后向下取整一次。
  const basis = Math.round(expansionPercent * 100);
  if (p === 100 && basis === 10000) {
    return { ...loot };
  }
  const scaled = {} as PlunderLoot;
  for (const key of PLUNDERABLE_KEYS) {
    scaled[key] = Math.max(0, Math.floor((Math.max(0, Math.floor(loot[key] ?? 0)) * p * basis) / 1_000_000));
  }
  return scaled;
}

/** GET_STATE 的账号级 plunderDaily：今日已成功掠夺次数（野地与 NPC 城合计）、下一次的收益倍数、下次清零时刻 */
export interface PlunderDailyView {
  /** 今日已成功的掠夺次数，野地与 NPC 城合计（跨游戏日视为 0） */
  count: number;
  /** 下一次掠夺（野地或 NPC 城）的收益倍数（100 / 20） */
  lootPercent: number;
  /** 扩张后保留的百分比，缺省 100，与每日倍数相乘。 */
  expansionPercent?: number;
  /** 次数清零时刻（ISO 8601） */
  resetAt: string;
}

/** 账号当日掠夺次数 → plunderDaily 视图（纯函数；resetAt 按竞技场同口径的日界） */
export function plunderDailyView(count: number, now: Date): PlunderDailyView {
  const used = Math.max(0, Math.floor(count));
  return { count: used, lootPercent: plunderLootPercent(used + 1), resetAt: arenaNextDayAt(now).toISOString() };
}
