// 固定城分城的扩张经济规则（AISLG-317）：纯公式用例，不连数据库。
// 规则来源与对照见 docs/city-expansion-economy.md；数据库侧（读取 / 分段结算）见
// city-expansion-db.test.ts。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXPANSION_DECAY_STEP,
  EXPANSION_FREE_WEIGHT,
  FIXED_CITY_TIER_WEIGHT,
  expansionDecayMultiplier,
  expansionEffectiveCapacity,
  expansionTotalWeight,
  fixedCityTierWeight,
} from '../common/src/city-economy';
import { emptyBuildingLevels, expansionRateFactor, productionPerHour } from '../common/src/production';
import { setTimeScaleCache } from '../common/src/time-scale';
import {
  FIXED_CITY_EXPANSION_FREE_WEIGHT as FRONTEND_FREE_WEIGHT,
  FIXED_CITY_TIER_WEIGHT as FRONTEND_TIER_WEIGHT,
} from '../../frontend/src/state/fixedCities';

// 断言未加速基准值（与 production.test.ts 同口径）
setTimeScaleCache(1);

test('档位系数：A 0.4 / S 0.6 / SS 0.8 / SSS 1，未知档位不计（既不进等效城数、也不打折）', () => {
  assert.deepEqual(FIXED_CITY_TIER_WEIGHT, { A: 0.4, S: 0.6, SS: 0.8, SSS: 1 });
  assert.equal(fixedCityTierWeight('A'), 0.4);
  assert.equal(fixedCityTierWeight('SSS'), 1);
  assert.equal(fixedCityTierWeight('SS'), 0.8);
  assert.equal(fixedCityTierWeight(null), 0);
  assert.equal(fixedCityTierWeight('X'), 0);
});

test('等效城数合计：3 座 A 城 = 1.2，混合档位相加，浮点噪声被收敛', () => {
  assert.equal(expansionTotalWeight(['A', 'A', 'A']), 1.2);
  assert.equal(expansionTotalWeight(['A', 'S', 'SS', 'SSS']), 2.8);
  assert.equal(expansionTotalWeight([]), 0);
  // 0.4 × 8 在 IEEE754 下是 3.2000000000000006，收敛后必须正好落在 3.2
  assert.equal(expansionTotalWeight(new Array(8).fill('A')), 3.2);
});

test('折扣乘数：前 3 等效城不衰减，之后 1 / (1 + 0.1 × (W − 3))', () => {
  assert.equal(EXPANSION_FREE_WEIGHT, 3);
  assert.equal(EXPANSION_DECAY_STEP, 0.1);
  assert.equal(expansionDecayMultiplier(0), 1);
  assert.equal(expansionDecayMultiplier(1.2), 1);
  assert.equal(expansionDecayMultiplier(3), 1, '正好 3 座等效城仍全额');
  assert.ok(Math.abs(expansionDecayMultiplier(3.4) - 1 / 1.04) < 1e-12);
  assert.ok(Math.abs(expansionDecayMultiplier(4) - 1 / 1.1) < 1e-12);
  assert.ok(Math.abs(expansionDecayMultiplier(11) - 1 / 1.8) < 1e-12);
  assert.ok(Math.abs(expansionDecayMultiplier(50) - 1 / 5.7) < 1e-12);
});

test('等效总产能 W × 折扣 对 W 严格递增：多占一座低级城不会让账号总收益倒退', () => {
  // 连续权重（0.1 步进）单调递增
  let prev = expansionEffectiveCapacity(0);
  for (let tenths = 1; tenths <= 500; tenths += 1) {
    const capacity = expansionEffectiveCapacity(tenths / 10);
    assert.ok(capacity > prev, `W=${tenths / 10} 的总产能 ${capacity} 应大于 ${prev}`);
    prev = capacity;
  }
  // 离散场景：任意 W 再加任意一档城，总产能都增加（等价于「新增低级城也正收益」）
  for (let tenths = 0; tenths <= 490; tenths += 1) {
    const weight = tenths / 10;
    const before = expansionEffectiveCapacity(weight);
    for (const tier of ['A', 'S', 'SS', 'SSS'] as const) {
      const after = expansionEffectiveCapacity(weight + FIXED_CITY_TIER_WEIGHT[tier]);
      assert.ok(after > before, `W=${weight} 加 ${tier} 城后总产能 ${after} 应大于 ${before}`);
    }
  }
});

test('持城数跨过验收点（3→4 / 10→11 / 11→10 / 49→50）时乘数与总产能的变化方向', () => {
  const mult = (count: number) => expansionDecayMultiplier(count);
  assert.equal(mult(3), 1);
  assert.ok(mult(4) < mult(3), '3 → 4 座开始衰减');
  assert.ok(mult(11) < mult(10), '10 → 11 继续衰减');
  assert.ok(mult(10) > mult(11), '11 → 10 回到更少的衰减');
  assert.ok(mult(50) < mult(49), '49 → 50 继续衰减');
  // 每多一座 SSS 城，等效总产能仍按正边际增长（4 城起单城边际 = 0.7 / 分母）
  for (const count of [3, 10, 11, 49]) {
    assert.ok(expansionEffectiveCapacity(count + 1) > expansionEffectiveCapacity(count));
  }
});

test('粮食完全排除：同一座城更换折扣乘数，粮毛产量 / 其它资源与人口系数的口径固定', () => {
  const levels = { ...emptyBuildingLevels(), farm: 3, lumber_mill: 3, quarry: 3, iron_mine: 3, government: 3 };
  const full = productionPerHour(levels);
  const decayed = productionPerHour(levels, undefined, 0, undefined, 0, 1 / 1.8);
  assert.equal(decayed.food, full.food, '粮毛产量不随折扣变化');
  assert.ok(decayed.wood < full.wood && decayed.stone < full.stone && decayed.iron < full.iron && decayed.gold < full.gold);
  assert.equal(decayed.wood, Math.round(full.wood / 1.8));
  assert.equal(decayed.gold, Math.round(full.gold / 1.8));
  // 单资源出口：粮恒为 1，非粮取乘数
  assert.equal(expansionRateFactor('food', 0.1), 1);
  for (const key of ['gold', 'wood', 'stone', 'iron'] as const) {
    assert.equal(expansionRateFactor(key, 0.1), 0.1);
  }
});

test('粮食不受农耕科技 / 城守加成路径影响：加成照常叠加后再乘折扣，粮仍是基准全额', () => {
  const levels = { ...emptyBuildingLevels(), farm: 4 };
  const boostedNoDecay = productionPerHour(levels, undefined, 20, { farming: 10 }, 5);
  const boostedDecay = productionPerHour(levels, undefined, 20, { farming: 10 }, 5, 1 / 2);
  assert.equal(boostedDecay.food, boostedNoDecay.food);
  assert.ok(boostedDecay.wood < boostedNoDecay.wood);
});

test('档位只影响非粮：同一座城在 A / S / SS / SSS 四种折扣下粮食一致', () => {
  const levels = { ...emptyBuildingLevels(), farm: 5, lumber_mill: 5, government: 5 };
  const weights = ['A', 'S', 'SS', 'SSS'].map((tier) => expansionTotalWeight(new Array(11).fill(tier)));
  const foods = weights.map((weight) => productionPerHour(levels, undefined, 0, undefined, 0, expansionDecayMultiplier(weight)).food);
  assert.deepEqual(new Set(foods), new Set([productionPerHour(levels).food]));
});
import { plunderExpansionPercent } from '../common/src/city-economy';
test('掠夺扩张折扣有上限，前三座等效城无损失', () => {
  assert.equal(plunderExpansionPercent(3), 100);
  assert.equal(plunderExpansionPercent(13), 85);
  assert.equal(plunderExpansionPercent(1000000), 70);
});

test('前端档位权重与免折等效城数与后端 city-economy.ts 完全一致', () => {
  assert.deepEqual(FRONTEND_TIER_WEIGHT, FIXED_CITY_TIER_WEIGHT);
  assert.equal(FRONTEND_FREE_WEIGHT, EXPANSION_FREE_WEIGHT);
});
