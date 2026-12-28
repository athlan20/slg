// 丰收令（AISLG-364，v171）纯规则 / 分段结算测试（不连数据库）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { itemDef, ITEM_IDS } from '../common/src/items';
import {
  HARVEST_ORDER_DAILY_LIMIT,
  HARVEST_ORDER_DURATION_MS,
  HARVEST_ORDER_EXTEND_MS,
  HARVEST_ORDER_ITEM_ID,
  buildHarvestSettlementPlan,
  harvestIntervalsActiveAt,
  harvestIntervalsFor,
  mergeHarvestIntervals,
  settleTerritoryReservesWithHarvest,
  type HarvestEffectRow,
} from '../common/src/harvest-order';
import { settleHarvestEconomy, type HarvestSettlementHooks } from '../common/src/harvest-order-settle';
import {
  emptyBuildingLevels,
  harvestEconomyHooks,
  productionPerHour,
  storageCaps,
  type BuildingLevels,
} from '../common/src/production';
import { settleTerritoryReserves, territoryDisplayRates } from '../common/src/wilderness-reserve';
import { territoryBonusRates, type TerritoryRow } from '../common/src/world';
import { popCap, populationGrowthPerHour } from '../common/src/rules';
import { setTimeScaleCache } from '../common/src/time-scale';

const T0 = new Date('2026-10-15T00:00:00Z');
const hoursLater = (hours: number): Date => new Date(T0.getTime() + hours * 3_600_000);

function levelsOf(partial: Partial<BuildingLevels>): BuildingLevels {
  return { ...emptyBuildingLevels(), ...partial };
}

test('丰收令配置：50 礼金 / 50 元宝、堆叠 99、每张 12h、每日 10 张；道具列表包含 harvest_order', () => {
  const def = itemDef('harvest_order');
  assert.ok(def);
  assert.equal(def.name, '丰收令');
  assert.equal(def.shopPrice, 50);
  assert.equal(def.ingotPrice, 50);
  assert.equal(def.stackMax, 99);
  assert.ok(ITEM_IDS.includes('harvest_order'));
  assert.equal(HARVEST_ORDER_ITEM_ID, 'harvest_order');
  assert.equal(HARVEST_ORDER_DURATION_MS, 12 * 3_600_000);
  assert.equal(HARVEST_ORDER_EXTEND_MS, 12 * 3_600_000);
  assert.equal(HARVEST_ORDER_DAILY_LIMIT, 10);
  assert.equal(def.desc.includes('10 张'), true);
  assert.equal(def.descEn.includes('10 uses'), true);
});

test('单城模式：只翻倍建筑产量（含官府金币），基础产量 / 野地 extra 不加倍；科技 / 城守 / 扩张照常叠加', () => {
  setTimeScaleCache(1);
  const gov20 = levelsOf({ government: 20 });
  const normal = productionPerHour(gov20);
  const boosted = productionPerHour(gov20, undefined, 0, undefined, 0, 1, true);
  assert.equal(normal.gold, 2000);
  assert.equal(boosted.gold, 4000);
  // 12 小时额外产金 = 24,000
  assert.equal((boosted.gold - normal.gold) * 12, 24_000);
  // 基础产量（100/h）不翻倍
  assert.equal(normal.food, 100);
  assert.equal(boosted.food, 100);
  // 农田建筑翻倍，基础 100 保持
  const farm2 = levelsOf({ farm: 2 });
  assert.equal(productionPerHour(farm2).food, 100 + 240);
  assert.equal(productionPerHour(farm2, undefined, 0, undefined, 0, 1, true).food, 100 + 480);
  // 野地 extra 不加倍
  const extra = { food: 500 };
  assert.equal(productionPerHour(farm2, extra).food, 100 + 240 + 500);
  assert.equal(productionPerHour(farm2, extra, 0, undefined, 0, 1, true).food, 100 + 480 + 500);
  // 农耕科技 + 城守 + 扩张折扣照常作用在翻倍后的建筑产量上
  const tech = { farming: 10 };
  const bonus = productionPerHour(levelsOf({ farm: 3, government: 3 }), undefined, 0, tech, 5, 1);
  const bonusBoost = productionPerHour(levelsOf({ farm: 3, government: 3 }), undefined, 0, tech, 5, 1, true);
  assert.equal(bonus.food, Math.round((100 + 360) * 1.55));
  assert.equal(bonusBoost.food, Math.round((100 + 720) * 1.55));
  assert.equal(bonusBoost.gold, bonus.gold * 2);
  const decayed = productionPerHour(levelsOf({ government: 3 }), undefined, 0, undefined, 0, 0.5, true);
  assert.equal(decayed.gold, 300, '官府 3 级 300/h × 加倍 2 × 扩张折扣 0.5 = 300');
  // 人口增长不受单城丰收令影响（公式入口不读取 harvest 标志）
  assert.equal(populationGrowthPerHour(2), 60);
  assert.equal(popCap(2), 650);
});

test('野地模式：只翻倍目标地块的占领收益与采集，连片正常计算不扩散，储量扣减 / 恢复不变', () => {
  setTimeScaleCache(1);
  const tiles: TerritoryRow[] = [
    { x: 1, y: 1, terrain: 'forest', level: 3, garrison: 40 },
    { x: 2, y: 1, terrain: 'forest', level: 3, garrison: 40 },
    { x: 3, y: 1, terrain: 'forest', level: 3, garrison: 40 },
  ];
  const baseBonus = territoryBonusRates(tiles);
  const boostedBonus = territoryBonusRates(tiles, new Set(['1,1']));
  assert.equal(boostedBonus.wood, (baseBonus.wood ?? 0) + Math.round((30 + 3 * 70) * 1.1));
  const displayBase = territoryDisplayRates(tiles);
  const displayBoost = territoryDisplayRates(tiles, new Set(['1,1']));
  assert.ok((displayBoost.wood ?? 0) - (displayBase.wood ?? 0) > 0);

  const from = T0;
  const to = hoursLater(1);
  const interval = [{ startMs: from.getTime(), endMs: to.getTime() }];
  const rows: HarvestEffectRow[] = [
    { target_type: 'tile', city_id: 'c1', x: 1, y: 1, starts_at: from, ends_at: to },
  ];
  const plan = buildHarvestSettlementPlan(rows, tiles, from.getTime(), to.getTime());
  assert.equal(plan.tileIntervals.size, 1);
  const plain = settleTerritoryReserves(tiles, from, to);
  const withHarvest = settleTerritoryReservesWithHarvest(tiles, from, to, plan);
  assert.ok(
    Math.abs((withHarvest.gather.wood ?? 0) - (plain.gather.wood ?? 0) - (plain.gather.wood ?? 0) / 3) < 1e-9,
    '只有目标地块（1/3）的采集翻倍，邻居不受影响',
  );
  // 目标抽取单块验证：储量扣减完全一致，只影响产出
  const single = [tiles[0]];
  const singlePlan = buildHarvestSettlementPlan(rows, single, from.getTime(), to.getTime());
  const singlePlain = settleTerritoryReserves(single, from, to);
  const singleHarvest = settleTerritoryReservesWithHarvest(single, from, to, singlePlan);
  assert.equal(singleHarvest.updates[0].reserve, singlePlain.updates[0].reserve, '储量扣减不变');
  assert.ok(Math.abs((singleHarvest.gather.wood ?? 0) - 2 * (singlePlain.gather.wood ?? 0)) < 1e-9);
  assert.equal(interval.length, 1);
});

test('区间合并 / 边界：同目标延长、不同区间仅生效时段加倍；采空只加倍实际可采部分', () => {
  setTimeScaleCache(1);
  const merged = mergeHarvestIntervals(
    [
      { startMs: 0, endMs: 10 },
      { startMs: 10, endMs: 20 },
      { startMs: 30, endMs: 40 },
    ],
    0,
    50,
  );
  assert.deepEqual(merged, [{ startMs: 0, endMs: 20 }, { startMs: 30, endMs: 40 }]);
  assert.equal(harvestIntervalsActiveAt(merged, 5), true);
  assert.equal(harvestIntervalsActiveAt(merged, 25), false);
  assert.equal(harvestIntervalsActiveAt(merged, 35), true);
  assert.equal(harvestIntervalsActiveAt(merged, 40), false);

  const rows: HarvestEffectRow[] = [
    { target_type: 'tile', city_id: 'c1', x: 9, y: 9, starts_at: new Date(T0.getTime() + 3_600_000), ends_at: new Date(T0.getTime() + 2 * 3_600_000) },
  ];
  const intervals = harvestIntervalsFor(rows, { targetType: 'tile', x: 9, y: 9 }, T0.getTime(), hoursLater(4).getTime());
  assert.deepEqual(intervals, [{ startMs: rows[0].starts_at.getTime(), endMs: rows[0].ends_at.getTime() }]);

  // 大量驻军 → 储量会在区间内采空；丰收令不改变剩余储量，只把实际 yielded 的时段产出加倍
  const tile: TerritoryRow = { x: 9, y: 9, terrain: 'plain', level: 1, garrison: 10_000, reserve: null, reserve_at: null };
  const from = T0;
  const to = hoursLater(30);
  const plan = buildHarvestSettlementPlan(rows, [tile], from.getTime(), to.getTime());
  const plain = settleTerritoryReserves([tile], from, to);
  const harvested = settleTerritoryReservesWithHarvest([tile], from, to, plan);
  assert.equal(harvested.updates[0].reserve, plain.updates[0].reserve);
  assert.equal(harvested.depletions.length, plain.depletions.length);
  assert.ok((harvested.gather.food ?? 0) > (plain.gather.food ?? 0));
  assert.ok((harvested.gather.food ?? 0) < 2 * (plain.gather.food ?? 0), '采空后仅对实际可采到部分加倍，不是把总量直接 ×2');
});

test('分段结算：跨到期 / 中途升级 / 满仓 / 耗粮只按生效区间入账，不追溯历史或过期多发', () => {
  setTimeScaleCache(1);
  const hooks: HarvestSettlementHooks = harvestEconomyHooks;
  const baseCity = {
    id: 'c1',
    gold: 0,
    wood: 0,
    food: 0,
    stone: 0,
    iron: 0,
    settled_at: T0,
    gold_rem: 0,
    food_rem: 0,
    wood_rem: 0,
    stone_rem: 0,
    iron_rem: 0,
    population: 50,
    population_rem: 0,
  };
  const levels = levelsOf({ government: 2 });
  const row: HarvestEffectRow = {
    target_type: 'city',
    city_id: 'c1',
    x: null,
    y: null,
    starts_at: hoursLater(2),
    ends_at: hoursLater(4),
  };
  const result = settleHarvestEconomy(
    {
      city: baseCity,
      levels,
      from: T0,
      to: hoursLater(6),
      territory: [],
      bonusPercent: 0,
      techs: {} as never,
      guardPercent: 0,
      expansionMultiplier: 1,
      foodUsePerHour: 0,
      harvestRows: [row],
    },
    hooks,
  );
  // 6h 总：基础 2h 正常 + 2h 双倍 + 2h 正常 = 200/h × (2 + 4 + 2) = 1600，恰比正常 1200 多 400（2h × 200）
  assert.equal(result.resources.gold, 1600);
  // 满仓：储存上限不变，达到上限后不再多产
  const capped = settleHarvestEconomy(
    {
      city: { ...baseCity, gold: 100_000, settled_at: T0 },
      levels,
      from: T0,
      to: hoursLater(6),
      territory: [],
      bonusPercent: 0,
      techs: {} as never,
      guardPercent: 0,
      expansionMultiplier: 1,
      foodUsePerHour: 0,
      harvestRows: [row],
    },
    hooks,
  );
  assert.equal(capped.resources.gold, 101_600, '金未到上限：正常 1200 + 丰收令 2h 额外 400');
  // 粮食满仓（储量上限不变）：用 farm 1 + 食物满仓
  const foodLevels = levelsOf({ farm: 1 });
  const caps = storageCaps(foodLevels);
  const fullFood = settleHarvestEconomy(
    {
      city: { ...baseCity, food: caps.food, settled_at: T0 },
      levels: foodLevels,
      from: T0,
      to: hoursLater(6),
      territory: [],
      bonusPercent: 0,
      techs: {} as never,
      guardPercent: 0,
      expansionMultiplier: 1,
      foodUsePerHour: 0,
      harvestRows: [
        { target_type: 'city', city_id: 'c1', x: null, y: null, starts_at: T0, ends_at: hoursLater(6) },
      ],
    },
    hooks,
  );
  assert.equal(fullFood.resources.food, caps.food, '仓储上限不变，满仓不多发');
  // 军队耗粮正常扣除（即使丰收令翻倍粮建筑，净粮 = 毛产 − 耗粮）
  const withFoodUse = settleHarvestEconomy(
    {
      city: { ...baseCity, food: 5000, settled_at: T0 },
      levels: foodLevels,
      from: T0,
      to: hoursLater(6),
      territory: [],
      bonusPercent: 0,
      techs: {} as never,
      guardPercent: 0,
      expansionMultiplier: 1,
      foodUsePerHour: 500,
      harvestRows: [
        { target_type: 'city', city_id: 'c1', x: null, y: null, starts_at: T0, ends_at: hoursLater(6) },
      ],
    },
    hooks,
  );
  // 丰收令粮建筑翻倍：毛产 100 + 240 = 340/h；耗粮 500/h → 净 -160/h × 6h = -960
  assert.equal(withFoodUse.resources.food, 5000 - 960);
});
