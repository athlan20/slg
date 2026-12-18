// 固定城分城的扩张经济规则（AISLG-317；城池来源 / 占领限制 / 标记 / 协议由 AISLG-316 负责）。
//
// 本季起只有 AISLG-316 刷出的固定城（fixed_cities 表）能成为分城，主城单独计算。
// 分城的**非粮**产出（木 / 石 / 铁 / 金币）与人口增长随扩张递减；粮食全链路完全排除：
// 农田、城内基础产粮、所属野地的持续产粮与驻军采粮都不受持城数量与固定城等级折扣影响，
// 农耕科技 / 城守 / 野地储量等因素照常叠加。征兵速度、仓储上限、城防也不打折。
//
// 折扣口径（等效产能加权，AISLG-317 本季试运行参数）：
// - 每个档位对应一个基础非粮 / 人口系数：A 0.4、S 0.6、SS 0.8、SSS 1；
// - 账号名下固定分城的系数合计为「等效城数」W（主城不计、非固定分城不计、存量普通分城不计）；
// - W ≤ 3 不衰减；W > 3 时账号名下每座固定分城统一乘 1 / (1 + 0.1 × (W − 3))；
// - 全账号非粮等效总产能 = W × 折扣，对 W 严格递增：多占一座低级城不会让总收益倒退
//   （直接叠乘「每城按持城数打折」会倒退，见 docs/city-expansion-economy.md 的对照）。
//
// 结算口径：折扣作用在懒结算的**区间**上，所以「账号的固定分城集合」一变，就必须在变更
// 发生前把这个账号名下全部固定分城结算到变更时刻（city-economy-settle.ts），否则新折扣
// 会追溯作用到变更前的旧区间（占城 → 追溯扣减；失城 → 追溯增产）。占领 / 换主 / 放弃的
// 入口在 AISLG-316 的流程里调用该函数，本文件只提供规则与读取。

import type pg from 'pg';
import { activeGovernance, governedMultiplier, governancePeriods, type ProductionPeriod } from './governance';

/** 固定城档位（AISLG-316 的静态配置与 fixed_cities.tier 同值） */
export type FixedCityTier = 'A' | 'S' | 'SS' | 'SSS';

/** 档位的基础非粮 / 人口系数（等效城数权重） */
export const FIXED_CITY_TIER_WEIGHT: Record<FixedCityTier, number> = {
  A: 0.4,
  S: 0.6,
  SS: 0.8,
  SSS: 1,
};

/** 不衰减的等效城数（前 3 座等效城全额） */
export const EXPANSION_FREE_WEIGHT = 3;
/** 超出前 3 座等效城后，每 1 等效城的衰减幅度 */
export const EXPANSION_DECAY_STEP = 0.1;

/** 档位 → 系数；未知档位按 0 处理（不计入等效城数，也不打折，宁可少扣不可乱扣） */
export function fixedCityTierWeight(tier: string | null | undefined): number {
  if (tier === 'A' || tier === 'S' || tier === 'SS' || tier === 'SSS') {
    return FIXED_CITY_TIER_WEIGHT[tier];
  }
  return 0;
}

/** 一组档位合计的等效城数 W（浮点，例如 3 座 A 城 = 1.2） */
export function expansionTotalWeight(tiers: readonly (string | null | undefined)[]): number {
  let total = 0;
  for (const tier of tiers) {
    total += fixedCityTierWeight(tier);
  }
  // 系数都是 0.1 的整数倍，收敛掉浮点噪声（3 × 0.4 = 1.2000000000000002）
  return Math.round(total * 10) / 10;
}

/** 非粮产出 / 人口增长的折扣乘数：W ≤ 3 为 1，之后 1 / (1 + 0.1 × (W − 3)) */
export function expansionDecayMultiplier(totalWeight: number): number {
  const weight = Math.max(0, totalWeight);
  if (weight <= EXPANSION_FREE_WEIGHT) {
    return 1;
  }
  return 1 / (1 + EXPANSION_DECAY_STEP * (weight - EXPANSION_FREE_WEIGHT));
}

/** 全账号非粮等效总产能（折扣后）：W × 折扣。对 W 单调递增，评审与测试用它证明不倒退 */
export function expansionEffectiveCapacity(totalWeight: number): number {
  const weight = Math.max(0, totalWeight);
  return weight * expansionDecayMultiplier(weight);
}

/** 单城扩张状态：是否固定分城、账号等效城数、应用到非粮 / 人口的乘数 */
export interface CityExpansion {
  periods?: ProductionPeriod[];
  accountId: string | null;
  mainCityId: string | null;
  /** 本城是否属于「本季固定城的非主城分城」（只有它为 true 时才打折） */
  isFixedBranch: boolean;
  /** 账号名下固定分城的等效城数合计（主城、存量普通分城、非固定城都不计） */
  totalWeight: number;
  /** 非粮产出 / 人口增长乘数；非固定分城与主城恒为 1 */
  multiplier: number;
}

/** 未参与扩张折扣时的缺省状态（无主 / 主城 / 存量普通分城） */
export const NO_CITY_EXPANSION: CityExpansion = {
  accountId: null,
  mainCityId: null,
  isFixedBranch: false,
  totalWeight: 0,
  multiplier: 1,
};

// fixed_cities 由 AISLG-316 的建表 / 迁移负责。独立分支先合入时本表可能还不存在，
// 这里做一次进程内探测：不存在就按「本季没有固定城」处理（不折扣），探测到之后长期缓存。
let fixedCitiesReady = false;

/** fixed_cities 表是否存在（AISLG-316 未合入时为 false，经济规则自动降级为不折扣） */
export async function fixedCitiesAvailable(q: pg.Pool | pg.PoolClient): Promise<boolean> {
  if (fixedCitiesReady) {
    return true;
  }
  const res = await q.query(`SELECT to_regclass('fixed_cities') IS NOT NULL AS present`);
  fixedCitiesReady = (res.rows[0] as { present: boolean }).present === true;
  return fixedCitiesReady;
}

/** 表不存在（42P01）时把缓存打回未探测：进程可能先后连到还没跑迁移的库（自测 / 分阶段上线），
 *  此时经济规则按「本季没有固定城」降级，不报错。 */
function isUndefinedTable(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === '42P01';
}

/** 测试用：清掉表存在性缓存（同进程内先跑无表场景、再建表的用例需要） */
export function resetFixedCitiesAvailability(): void {
  fixedCitiesReady = false;
}

/** 地块坐标是否本季固定城（占领限制 / 分段结算的判定入口） */
export async function isFixedCityTile(
  q: pg.Pool | pg.PoolClient,
  x: number | null | undefined,
  y: number | null | undefined,
): Promise<boolean> {
  if (x === null || x === undefined || y === null || y === undefined) {
    return false;
  }
  if (!(await fixedCitiesAvailable(q))) {
    return false;
  }
  try {
    const res = await q.query(`SELECT 1 FROM fixed_cities WHERE x = $1 AND y = $2`, [x, y]);
    return (res.rowCount ?? 0) > 0;
  } catch (err) {
    if (!isUndefinedTable(err)) {
      throw err;
    }
    fixedCitiesReady = false;
    return false;
  }
}

export interface AccountFixedCity {
  id: string;
  x: number | null;
  y: number | null;
  tier: string;
}

/**
 * 账号名下的固定分城（排除主城 = 最早创建的城，与 branch-city-db / views 同口径）。
 * 偿还结算、分段结算与折扣基数都用这一个查询，避免各处自己算一套。
 */
export async function loadAccountFixedCities(
  q: pg.Pool | pg.PoolClient,
  accountId: string,
  excludeCityId?: string,
): Promise<AccountFixedCity[]> {
  if (!(await fixedCitiesAvailable(q))) {
    return [];
  }
  try {
    const res = await q.query(
      `SELECT c.id, c.x, c.y, f.tier
       FROM cities c
       JOIN fixed_cities f ON f.x = c.x AND f.y = c.y
       WHERE c.account_id = $1
         AND c.id <> (SELECT c2.id FROM cities c2 WHERE c2.account_id = $1 ORDER BY c2.created_at, c2.id LIMIT 1)
         AND ($2::uuid IS NULL OR c.id <> $2::uuid)
       ORDER BY c.id`,
      [accountId, excludeCityId ?? null],
    );
    return res.rows as AccountFixedCity[];
  } catch (err) {
    if (!isUndefinedTable(err)) {
      throw err;
    }
    fixedCitiesReady = false;
    return [];
  }
}

/**
 * 单城的扩张状态（结算 / 展示共用）：账号口径的等效城数只统计固定分城，
 * 主城与存量普通分城（没有 fixed_cities 记录）恒为不折扣。
 */
export async function loadCityExpansion(q: pg.Pool | pg.PoolClient, cityId: string, interval?: { from: Date; to: Date }): Promise<CityExpansion> {
  const res = await q.query(
    `SELECT c.account_id, c.x, c.y,
            (SELECT c2.id FROM cities c2 WHERE c2.account_id = c.account_id ORDER BY c2.created_at, c2.id LIMIT 1) AS main_city_id
     FROM cities c WHERE c.id = $1`,
    [cityId],
  );
  if (!res.rowCount) {
    return NO_CITY_EXPANSION;
  }
  const row = res.rows[0] as { account_id: string; x: number | null; y: number | null; main_city_id: string | null };
  const fixedCities = await loadAccountFixedCities(q, row.account_id);
  const fixed = fixedCities.find((city) => city.id === cityId);
  const isFixedBranch = row.main_city_id !== cityId && !!fixed;
  const totalWeight = expansionTotalWeight(fixedCities.map((city) => city.tier));
  const tier = fixedCityTierWeight(fixed?.tier) || 1;
  const base = expansionDecayMultiplier(totalWeight);
  let multiplier = isFixedBranch ? tier * base : 1;
  let periods: ProductionPeriod[] | undefined;
  if (isFixedBranch && base < 1 && row.account_id) {
    if (interval) {
      periods = await governancePeriods(q, row.account_id, interval.from, interval.to, tier, base);
    } else {
      multiplier = tier * governedMultiplier(base, (await activeGovernance(q, row.account_id)).length);
    }
  }
  return {
    accountId: row.account_id,
    mainCityId: row.main_city_id,
    isFixedBranch,
    totalWeight,
    multiplier,
    periods,
  };
}

/** 账号口径的等效城数（分段结算 / 诊断用；主城与非固定城不计） */
export async function loadAccountExpansionWeight(q: pg.Pool | pg.PoolClient, accountId: string): Promise<number> {
  return expansionTotalWeight((await loadAccountFixedCities(q, accountId)).map((city) => city.tier));
}
/** 账号所有出发城共享。只传递扩张损失的三成，不传递单城档位折扣。 */
export function plunderExpansionPercent(weight: number, orders = 0): number {
  return Math.round(7000 + 3000 * governedMultiplier(expansionDecayMultiplier(weight), orders)) / 100;
}

export async function loadPlunderExpansionPercent(q: pg.Pool | pg.PoolClient, accountId: string, at: Date): Promise<number> {
  const weight = await loadAccountExpansionWeight(q, accountId);
  if (weight <= EXPANSION_FREE_WEIGHT) return 100;
  return plunderExpansionPercent(weight, (await activeGovernance(q, accountId, at)).length);
}
