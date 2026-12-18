// 一期兵种与征兵规则（v11，docs/phase-1-launch-scope.md「征兵、行军与战斗」）。
// API（发起征兵/取消的校验）与 Worker（到期完成）共用，两侧不得各自再实现一套数值。
// 所有数值均为占位决策（未经数值评审）；战斗属性（攻防/速度/射程）随战斗玩法设计。
// 单兵小时耗粮 foodUse（v14）参照旧源码量级（UtilsExtend.php cfg_soldier.food_use：
// 基础 2–6、骑兵 9–18）：城内部队按 1 倍计入净产量结算，行军/野地驻军按 2 倍
// （refreshFoodArmyUse 同规则），消费方见 production.ts 的 loadArmyFoodUsePerHour。

import { RESOURCE_KEYS, TROOP_KINDS, type Resources, type TroopKind } from './protocol';
import { scaledSeconds } from './time-scale';
import { famousCityOfEliteTroop } from './famous-effects';
import { fixedCityIdOfEliteTroop } from './fixed-cities';
import { TROOP_POPULATION } from './troop-counter';

export interface TroopInfo {
  /** 兵种 */
  troop: TroopKind;
  /** 中文名（对外文档与前端文案共用） */
  label: string;
  /** 单兵征募成本（占位数值） */
  cost: Resources;
  /** 单兵占用人口（占位：全部为 1） */
  population: number;
  /** 单兵征募时长（秒，占位数值；可用环境变量 RECRUIT_UNIT_SECONDS 覆盖便于验证） */
  unitSeconds: number;
  /** 解锁所需军营等级（占位决策，未建军营视为 0 级） */
  barracksLevel: number;
  /** 单兵小时耗粮（占位数值，未经数值评审；计入资源懒结算的净产量，断粮仅停止增长） */
  foodUse: number;
  /** 单兵负重（v16，占位数值）：掠夺时可携带的资源总量按编队 Σ(数量 × 单兵负重) 封顶 */
  carry: number;
}

/** 一期七兵种清单（旧游戏 1–7 号；数值均为占位） */
export const TROOP_INFO: Record<TroopKind, TroopInfo> = {
  porter: {
    troop: 'porter',
    label: '民夫',
    cost: { gold: 50, wood: 30, food: 30, stone: 0, iron: 0 },
    population: TROOP_POPULATION.porter,
    unitSeconds: 8,
    barracksLevel: 1,
    foodUse: 2,
    carry: 500,
  },
  militia: {
    troop: 'militia',
    label: '义兵',
    cost: { gold: 80, wood: 20, food: 50, stone: 0, iron: 0 },
    population: TROOP_POPULATION.militia,
    unitSeconds: 10,
    barracksLevel: 1,
    foodUse: 3,
    carry: 60,
  },
  scout: {
    troop: 'scout',
    label: '斥候',
    cost: { gold: 100, wood: 50, food: 80, stone: 0, iron: 0 },
    population: TROOP_POPULATION.scout,
    unitSeconds: 15,
    barracksLevel: 2,
    foodUse: 4,
    carry: 80,
  },
  pikeman: {
    troop: 'pikeman',
    label: '长枪兵',
    cost: { gold: 150, wood: 80, food: 100, stone: 0, iron: 50 },
    population: TROOP_POPULATION.pikeman,
    unitSeconds: 20,
    barracksLevel: 3,
    foodUse: 5,
    carry: 60,
  },
  swordsman: {
    troop: 'swordsman',
    label: '刀盾兵',
    cost: { gold: 180, wood: 60, food: 120, stone: 0, iron: 80 },
    population: TROOP_POPULATION.swordsman,
    unitSeconds: 25,
    barracksLevel: 4,
    foodUse: 6,
    carry: 80,
  },
  archer: {
    troop: 'archer',
    label: '弓箭兵',
    cost: { gold: 200, wood: 120, food: 100, stone: 0, iron: 60 },
    population: TROOP_POPULATION.archer,
    unitSeconds: 30,
    barracksLevel: 5,
    foodUse: 6,
    carry: 50,
  },
  cavalry: {
    troop: 'cavalry',
    label: '轻骑兵',
    cost: { gold: 300, wood: 80, food: 150, stone: 0, iron: 100 },
    population: TROOP_POPULATION.cavalry,
    unitSeconds: 40,
    barracksLevel: 6,
    foodUse: 12,
    carry: 100,
  },
  // ---- 二期四兵种（v32；旧游戏 8 / 9 / 10 / 11 号，数值为占位，校准见 docs/battle-calibration.md） ----
  iron_cavalry: {
    troop: 'iron_cavalry',
    label: '铁骑兵',
    cost: { gold: 600, wood: 100, food: 200, stone: 0, iron: 300 },
    population: TROOP_POPULATION.iron_cavalry,
    unitSeconds: 60,
    barracksLevel: 11,
    foodUse: 30,
    carry: 100,
  },
  supply_wagon: {
    troop: 'supply_wagon',
    label: '辎重车',
    cost: { gold: 200, wood: 300, food: 60, stone: 0, iron: 40 },
    population: TROOP_POPULATION.supply_wagon,
    unitSeconds: 30,
    barracksLevel: 3,
    foodUse: 10,
    carry: 5000,
  },
  ballista: {
    troop: 'ballista',
    label: '床弩',
    cost: { gold: 350, wood: 300, food: 80, stone: 0, iron: 120 },
    population: TROOP_POPULATION.ballista,
    unitSeconds: 45,
    barracksLevel: 7,
    foodUse: 8,
    carry: 0,
  },
  siege_ram: {
    troop: 'siege_ram',
    label: '冲车',
    cost: { gold: 400, wood: 400, food: 80, stone: 100, iron: 100 },
    population: TROOP_POPULATION.siege_ram,
    unitSeconds: 35,
    barracksLevel: 8,
    foodUse: 10,
    carry: 0,
  },
  // ---- 固定城专属兵种（v64 AISLG-168；AISLG-337 接到对应固定城并按同资源/同人口校准成本）：
  // 以对应普通兵为底——成本 ×1.5（由原 ×2 下调至与耗粮/时长同档，使同资源实战稳定优于常规兵）、
  // 人口 ×2、单兵时长 ×1.5、耗粮 ×1.5、军营门槛 +3；属性见 battle-engine.ts 的 TROOP_STATS。
  // 只能在占领对应固定城（按固定城编号 fixedCityId 映射；兼容存量旧名城 famousName）的军营征募。
  yulin_guard: {
    troop: 'yulin_guard',
    label: '羽林卫',
    cost: { gold: 270, wood: 90, food: 180, stone: 0, iron: 120 },
    population: TROOP_POPULATION.yulin_guard,
    unitSeconds: 38,
    barracksLevel: 7,
    foodUse: 9,
    carry: 80,
  },
  danyang_soldier: {
    troop: 'danyang_soldier',
    label: '丹阳兵',
    cost: { gold: 270, wood: 90, food: 180, stone: 0, iron: 120 },
    population: TROOP_POPULATION.danyang_soldier,
    unitSeconds: 38,
    barracksLevel: 7,
    foodUse: 9,
    carry: 80,
  },
  baimao_soldier: {
    troop: 'baimao_soldier',
    label: '白毦兵',
    cost: { gold: 225, wood: 120, food: 150, stone: 0, iron: 75 },
    population: TROOP_POPULATION.baimao_soldier,
    unitSeconds: 30,
    barracksLevel: 6,
    foodUse: 8,
    carry: 60,
  },
  huwei_guard: {
    troop: 'huwei_guard',
    label: '虎卫军',
    cost: { gold: 225, wood: 120, food: 150, stone: 0, iron: 75 },
    population: TROOP_POPULATION.huwei_guard,
    unitSeconds: 30,
    barracksLevel: 6,
    foodUse: 8,
    carry: 60,
  },
  zhuge_crossbow: {
    troop: 'zhuge_crossbow',
    label: '诸葛连弩兵',
    cost: { gold: 300, wood: 180, food: 150, stone: 0, iron: 90 },
    population: TROOP_POPULATION.zhuge_crossbow,
    unitSeconds: 45,
    barracksLevel: 8,
    foodUse: 9,
    carry: 50,
  },
  xiandeng_warrior: {
    troop: 'xiandeng_warrior',
    label: '先登死士',
    cost: { gold: 300, wood: 180, food: 150, stone: 0, iron: 90 },
    population: TROOP_POPULATION.xiandeng_warrior,
    unitSeconds: 45,
    barracksLevel: 8,
    foodUse: 9,
    carry: 50,
  },
  hubao_cavalry: {
    troop: 'hubao_cavalry',
    label: '虎豹骑',
    cost: { gold: 450, wood: 120, food: 225, stone: 0, iron: 150 },
    population: TROOP_POPULATION.hubao_cavalry,
    unitSeconds: 60,
    barracksLevel: 9,
    foodUse: 18,
    carry: 100,
  },
  xiliang_cavalry: {
    troop: 'xiliang_cavalry',
    label: '西凉铁骑',
    cost: { gold: 450, wood: 120, food: 225, stone: 0, iron: 150 },
    population: TROOP_POPULATION.xiliang_cavalry,
    unitSeconds: 60,
    barracksLevel: 9,
    foodUse: 18,
    carry: 100,
  },
};

/** 单次征募数量上限（占位决策） */
export const RECRUIT_COUNT_MAX = 100;
/** 同一城池同时征募中的数量（占位决策；征兵队列独立于建造队列） */
export const MAX_ACTIVE_RECRUITS = 1;
/** 征兵排队上限（不含征募中，占位决策） */
export const RECRUIT_QUEUE_CAPACITY = 2;

/**
 * 单兵征募**基准**时长（秒，未缩放）：环境变量 RECRUIT_UNIT_SECONDS 覆盖全部兵种
 * （验证用，API 与 Worker 必须一致）。v22（AISLG-39）起本函数返回未缩放基准——
 * 全局缩放与 1 秒下限改在批次总时长上应用（recruitBatchSeconds），与建造/升级同模型。
 */
export function recruitUnitSeconds(troop: TroopKind): number {
  const raw = Number(process.env.RECRUIT_UNIT_SECONDS);
  if (Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  return TROOP_INFO[troop].unitSeconds;
}

/**
 * 批次征募总时长（秒）= max(1, 基准单兵时长 × 数量 × 练兵科技折扣 ÷ time_scale)——
 * **下限作用于批次总时长**而非单兵（v22，AISLG-39 方案 A：修复 v20 起单兵被逐个钳
 * 1 秒、批量征兵比文档公式慢数倍的问题；显式环境变量覆盖优先且不再缩放，与建造路径一致）。
 * v72（AISLG-192）：drillPercent 为「练兵」科技的征兵时长减少百分数（每级 3%，正数）。
 */
export function recruitBatchSeconds(troop: TroopKind, count: number, drillPercent = 0): number {
  const n = Math.max(1, Math.floor(count));
  const factor = 1 - Math.min(100, Math.max(0, drillPercent)) / 100;
  const raw = Number(process.env.RECRUIT_UNIT_SECONDS);
  if (Number.isFinite(raw) && raw >= 1) {
    return Math.max(1, Math.floor(Math.floor(raw) * n * factor));
  }
  return scaledSeconds(TROOP_INFO[troop].unitSeconds * n * factor);
}

/** 遣散（DISBAND_TROOPS，v84，AISLG-209）返还比例（百分数）：按征兵成本退回，不返还人口。
 *  协议文档用本常量拼数字，避免文档与实现不一致；上线一周后按事件统计复核是否降到 40。 */
export const DISBAND_REFUND_PERCENT = 50;

/**
 * 遣散返还 = floor(Σ(单兵成本 × 遣散数量) × 50%)，五种资源分别累加后各取整一次
 * （多个兵种先累加再取整，不按兵种逐个取整）。不存在的资源（石）成本为 0，返还也是 0。
 * 人口不退：人口是征兵时消耗、随民房增长的征兵额度，退人口会绕过征兵速度上限。
 */
export function disbandRefund(troops: Partial<Record<TroopKind, number>>): Resources {
  const totals: Resources = { gold: 0, wood: 0, food: 0, stone: 0, iron: 0 };
  for (const kind of TROOP_KINDS) {
    const count = Math.floor(troops[kind] ?? 0);
    if (count <= 0) {
      continue;
    }
    for (const key of RESOURCE_KEYS) {
      totals[key] += TROOP_INFO[kind].cost[key] * count;
    }
  }
  for (const key of RESOURCE_KEYS) {
    totals[key] = Math.floor((totals[key] * DISBAND_REFUND_PERCENT) / 100);
  }
  return totals;
}

/** 一支部队的小时耗粮合计 = Σ(单兵 foodUse × 数量)；未知兵种按 0 计 */
export function armyFoodUsePerHour(counts: Partial<Record<TroopKind, number>>): number {
  let total = 0;
  for (const kind of TROOP_KINDS) {
    const count = Math.floor(counts[kind] ?? 0);
    if (count > 0) {
      total += TROOP_INFO[kind].foodUse * count;
    }
  }
  return total;
}

/** 一支部队的负重合计 = Σ(单兵 carry × 数量)；未知兵种按 0 计（v16 掠夺装填上限）。
 *  v27（AISLG-77）：bonusPercent 为负重科技加成百分数，合计后向下取整 */
export function armyCarryCapacity(counts: Partial<Record<TroopKind, number>>, bonusPercent = 0): number {
  let total = 0;
  for (const kind of TROOP_KINDS) {
    const count = Math.floor(counts[kind] ?? 0);
    if (count > 0) {
      total += TROOP_INFO[kind].carry * count;
    }
  }
  return bonusPercent > 0 ? Math.floor((total * (100 + bonusPercent)) / 100) : total;
}

export type RecruitDeniedCode =
  | 'TROOP_NOT_AVAILABLE'
  | 'ELITE_TROOP_LOCKED'
  | 'INSUFFICIENT_RESOURCES'
  | 'INSUFFICIENT_POPULATION'
  | 'RECRUIT_QUEUE_FULL';

export type StartRecruitVerdict =
  | {
      ok: true;
      /** 批次总成本 = 单兵成本 × 数量 */
      cost: Resources;
      /** 批次占用人口 = 单兵人口 × 数量 */
      population: number;
      /** 单兵时长快照（秒） */
      unitSeconds: number;
      /** start=立即征募；queued=进入排队 */
      mode: 'start' | 'queued';
    }
  | { ok: false; code: RecruitDeniedCode; cost?: Resources; population?: number };

/**
 * 发起征兵前的统一校验：专属兵种但城池非对应名城 → ELITE_TROOP_LOCKED（v64）；军营等级未达兵种门槛 → TROOP_NOT_AVAILABLE；任一资源不足 →
 * INSUFFICIENT_RESOURCES；人口不足 → INSUFFICIENT_POPULATION（人口在征募时立即扣除，
 * 排队取消全额返还）；无征募中 → 立即开始；有征募中且排队未满 → 入队；排队已满 →
 * RECRUIT_QUEUE_FULL。
 */
export function startRecruit(
  troop: TroopKind,
  count: number,
  resources: Resources,
  population: number,
  barracksLevel: number,
  activeRecruits: number,
  queuedRecruits: number,
  famousName: string | null,
  fixedCityId: number | null = null,
): StartRecruitVerdict {
  // AISLG-337：专属兵种只能在占领对应固定城（按固定城编号映射，兼容存量旧名城 famous_name）的军营征募，失守即失去资格
  const requiredFixedId = fixedCityIdOfEliteTroop(troop);
  const eliteCity = famousCityOfEliteTroop(troop);
  if (requiredFixedId !== null || eliteCity !== null) {
    const matchedFixed = requiredFixedId !== null && fixedCityId === requiredFixedId;
    const matchedFamous = eliteCity !== null && famousName === eliteCity;
    if (!matchedFixed && !matchedFamous) {
      return { ok: false, code: 'ELITE_TROOP_LOCKED' };
    }
  }
  if (barracksLevel < TROOP_INFO[troop].barracksLevel) {
    return { ok: false, code: 'TROOP_NOT_AVAILABLE' };
  }
  const info = TROOP_INFO[troop];
  const cost: Resources = { ...info.cost };
  for (const key of RESOURCE_KEYS) {
    cost[key] = info.cost[key] * count;
  }
  if (RESOURCE_KEYS.some((key) => resources[key] < cost[key])) {
    // v22（AISLG-43）：失败附整单成本 / 人口，供协议层推导缺口与 retryAfterSeconds
    return { ok: false, code: 'INSUFFICIENT_RESOURCES', cost };
  }
  const populationCost = info.population * count;
  if (population < populationCost) {
    return { ok: false, code: 'INSUFFICIENT_POPULATION', population: populationCost };
  }
  if (activeRecruits < MAX_ACTIVE_RECRUITS) {
    return { ok: true, cost, population: populationCost, unitSeconds: recruitUnitSeconds(troop), mode: 'start' };
  }
  if (queuedRecruits < RECRUIT_QUEUE_CAPACITY) {
    return { ok: true, cost, population: populationCost, unitSeconds: recruitUnitSeconds(troop), mode: 'queued' };
  }
  return { ok: false, code: 'RECRUIT_QUEUE_FULL' };
}

// 引用 TROOP_KINDS 仅为保证清单与类型同步（避免未用告警的显式标记）
void TROOP_KINDS;
