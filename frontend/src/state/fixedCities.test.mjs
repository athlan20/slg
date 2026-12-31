// 固定城池（AISLG-316）前端规则的单元测试（纯函数 / 不连库、不连网）。
// 覆盖：接口字段缺省与脏数据的规整、按坐标定位、本人持有数（mine 缺省时按 ownerId 兜底）、
// 普通 NPC 城只能掠夺（固定城才可占领）、城主旗帜色相稳定。
// Node 原生去除类型直接跑 .ts（见 package.json 的 test 脚本 src/state/*.test.mjs）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FIXED_CITY_EXPANSION_FREE_WEIGHT,
  FIXED_CITY_TIER_ORDER,
  FIXED_CITY_TIER_WEIGHT,
  FIXED_CITY_TOTAL,
  canOccupyNpc,
  fixedCityAt,
  fixedCityHoldings,
  fixedCityTierPercent,
  fixedCityTierRatioToA,
  indexFixedCities,
  isOwnFixedCity,
  mineFixedCityCount,
  normalizeFixedCities,
  ownerHue,
} from './fixedCities.ts';

/** 一条最小固定城记录（测试按需覆盖字段） */
function row(patch = {}) {
  return { id: 1, name: '襄阳', tier: 'S', x: 466, y: 507, ownerId: null, ownerName: null, mine: false, ...patch };
}

test('normalizeFixedCities：字段缺省按 NPC 处理，城名缺失用编号兜底，等级缺失按 A', () => {
  const list = normalizeFixedCities([{ id: 7, x: 10, y: 20, ownerId: null, ownerName: null }]);
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], {
    id: 7,
    name: '#7',
    tier: 'A',
    x: 10,
    y: 20,
    ownerId: null,
    ownerName: null,
    mine: false,
    eliteTroop: null,
    famousEffect: null,
    themeBuilding: null,
  });
});

test('normalizeFixedCities：mine 缺省按 false，ownerId 缺失时丢弃 ownerName（脏数据不谎报城主）', () => {
  const list = normalizeFixedCities([
    { id: 1, name: '襄阳', tier: 'S', x: 1, y: 2, ownerName: '曹操' },
    { id: 2, name: '江陵', tier: 'S', x: 3, y: 4, ownerId: '', ownerName: '' },
  ]);
  assert.equal(list[0].ownerId, null);
  assert.equal(list[0].ownerName, null);
  assert.equal(list[0].mine, false);
  assert.equal(list[1].ownerId, null);
});

test('normalizeFixedCities：非数组 / 脏行 / 重复编号与重复坐标都跳过，并按编号升序', () => {
  const list = normalizeFixedCities([
    null,
    'x',
    { id: 3, name: '成都', tier: 'SS', x: 112, y: 575, ownerId: 'a1', ownerName: '刘备', mine: true },
    { id: 3, name: '重复编号', tier: 'A', x: 999, y: 999 },
    { id: 1, name: '洛阳', tier: 'SSS', x: 112, y: 575 },
    { id: 2, name: '许昌', tier: 'SS', x: 543, y: 411 },
    { id: 4, name: '坏坐标', x: -1, y: 10 },
    { id: 5, name: '坏坐标2', x: 1.5, y: 10 },
  ]);
  assert.deepEqual(list.map((city) => city.id), [2, 3]);
  assert.equal(list[1].ownerId, 'a1');
  assert.equal(list[1].mine, true);
  // 非数组（旧服务端 / 字段缺失）按没有固定城处理
  assert.deepEqual(normalizeFixedCities(undefined), []);
  assert.deepEqual(normalizeFixedCities({}), []);
});

test('indexFixedCities / fixedCityAt：按坐标查，取不到返回 null', () => {
  const list = normalizeFixedCities([row({ id: 33 }), row({ id: 34, name: '江陵', x: 468, y: 591 })]);
  assert.equal(indexFixedCities(list).get('466,507').name, '襄阳');
  assert.equal(fixedCityAt(list, 468, 591).name, '江陵');
  assert.equal(fixedCityAt(list, 0, 0), null);
});

test('isOwnFixedCity / mineFixedCityCount：mine 优先，缺省时按 ownerId 兜底；NPC 与主城不计入', () => {
  const list = normalizeFixedCities([
    row({ id: 33, ownerId: 'acc-1', ownerName: '甲' }),
    row({ id: 34, name: '江陵', x: 468, y: 591, ownerId: 'acc-2', ownerName: '乙', mine: true }),
    row({ id: 35, name: '夏口', x: 561, y: 581 }),
  ]);
  assert.equal(isOwnFixedCity(list[0], 'acc-1'), true, 'mine 缺省时按 ownerId 判定');
  assert.equal(isOwnFixedCity(list[1], 'acc-1'), true, 'mine 为 true 时不看账号 id');
  assert.equal(isOwnFixedCity(list[2], 'acc-1'), false);
  assert.equal(mineFixedCityCount(list, 'acc-1'), 2);
  assert.equal(mineFixedCityCount(list, null), 1, '账号 id 未知时只能信 mine');
  assert.equal(FIXED_CITY_TOTAL, 51);
});

test('canOccupyNpc：普通随机 NPC 城与固定城可占；旧名城与特殊势力 NPC 只能掠夺', () => {
  const fixed = normalizeFixedCities([row()])[0];
  assert.equal(canOccupyNpc('npc_city', false, fixed), true, '固定城可占领');
  assert.equal(canOccupyNpc('npc_city', false, null), true, '普通随机 NPC 城可占领');
  assert.equal(canOccupyNpc('npc_city', true, null), false, '旧名城不再新增分城');
  assert.equal(canOccupyNpc('npc_city', false, null, true), false, '特殊势力 NPC 城只能掠夺');
  assert.equal(canOccupyNpc('npc_city', true, fixed, true), true, '固定城优先于旧名城/势力标记');
  assert.equal(canOccupyNpc('wilderness', false, null), false);
});

test('ownerHue：同一账号稳定、落在 0..359，两个账号通常不同，无主为 null', () => {
  assert.equal(ownerHue('acc-1'), ownerHue('acc-1'));
  for (const id of ['acc-1', 'acc-2', '5f0c9a3e-0000-4000-8000-000000000000', '张']) {
    const hue = ownerHue(id);
    assert.equal(typeof hue, 'number');
    assert.ok(hue >= 0 && hue < 360);
  }
  assert.notEqual(ownerHue('acc-1'), ownerHue('acc-2'));
  assert.equal(ownerHue(null), null);
  assert.equal(ownerHue(''), null);
});

test('fixedCityTierPercent / fixedCityTierRatioToA：四档基础产能与相对 A 级倍数与后端对齐', () => {
  assert.deepEqual(FIXED_CITY_TIER_ORDER, ['SSS', 'SS', 'S', 'A']);
  assert.deepEqual(FIXED_CITY_TIER_WEIGHT, { A: 0.4, S: 0.6, SS: 0.8, SSS: 1 });
  assert.equal(FIXED_CITY_EXPANSION_FREE_WEIGHT, 3);
  assert.deepEqual(
    FIXED_CITY_TIER_ORDER.map((tier) => fixedCityTierPercent(tier)),
    [100, 80, 60, 40],
  );
  assert.deepEqual(
    FIXED_CITY_TIER_ORDER.map((tier) => fixedCityTierRatioToA(tier)),
    [2.5, 2, 1.5, 1],
  );
});

test('normalizeFixedCities（AISLG-337）：保留合法 eliteTroop，缺省或非法兵种归为 null', () => {
  const list = normalizeFixedCities([
    row({ id: 21, name: '长安', tier: 'SSS', x: 322, y: 393, eliteTroop: 'xiliang_cavalry' }),
    row({ id: 51, name: '官渡', tier: 'S', x: 547, y: 366, eliteTroop: 'hubao_cavalry' }),
    row({ id: 1, name: '襄平', tier: 'A', x: 949, y: 50, eliteTroop: 'unknown_troop' }),
    row({ id: 2, name: '蓟城', tier: 'S', x: 650, y: 118 }),
  ]);
  assert.equal(list.find((c) => c.id === 21)?.eliteTroop, 'xiliang_cavalry');
  assert.equal(list.find((c) => c.id === 51)?.eliteTroop, 'hubao_cavalry');
  assert.equal(list.find((c) => c.id === 1)?.eliteTroop, null);
  assert.equal(list.find((c) => c.id === 2)?.eliteTroop, null);
});

test('normalizeFixedCities（AISLG-338）：保留合法 famousEffect 与 themeBuilding，缺省或非法值归为 null', () => {
  const list = normalizeFixedCities([
    row({
      id: 21,
      name: '长安',
      tier: 'SSS',
      x: 322,
      y: 393,
      famousEffect: { kind: 'tower', percent: 20, resources: null },
      themeBuilding: 'arrow_tower',
    }),
    row({
      id: 28,
      name: '成都',
      tier: 'SS',
      x: 112,
      y: 575,
      famousEffect: { kind: 'territory', percent: 25, resources: ['iron', 'stone'] },
      themeBuilding: 'iron_mine',
    }),
    row({
      id: 1,
      name: '襄平',
      tier: 'A',
      x: 949,
      y: 50,
      famousEffect: { kind: 'invalid', percent: 10, resources: null },
      themeBuilding: 'not_a_building',
    }),
  ]);
  assert.deepEqual(list.find((c) => c.id === 21)?.famousEffect, { kind: 'tower', percent: 20, resources: null });
  assert.equal(list.find((c) => c.id === 21)?.themeBuilding, 'arrow_tower');
  assert.deepEqual(list.find((c) => c.id === 28)?.famousEffect, { kind: 'territory', percent: 25, resources: ['iron', 'stone'] });
  assert.equal(list.find((c) => c.id === 28)?.themeBuilding, 'iron_mine');
  assert.equal(list.find((c) => c.id === 1)?.famousEffect, null);
  assert.equal(list.find((c) => c.id === 1)?.themeBuilding, null);
});

test('城主占城数按账号汇总，同名分开，NPC 单列，易主后刷新', () => {
  const a = { ownerId: 'a', ownerName: '同名' };
  const b = { ownerId: 'b', ownerName: '同名' };
  const cities = [row(a), row(b), row(b), row(), row(), row()].map((c, id) => ({ ...c, id }));
  const summary = () => fixedCityHoldings(cities).ranking.map(({ city, count }) => [city.ownerId, count]);
  assert.deepEqual(summary(), [['b', 2], ['a', 1], [null, 3]]);
  Object.assign(cities[1], a);
  assert.deepEqual(summary(), [['a', 2], ['b', 1], [null, 3]]);
  assert.deepEqual(fixedCityHoldings([]).ranking, []);
});
