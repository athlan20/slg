// 城池等级与占领规则（v24，AISLG-58；v143 AISLG-316 取消分城数量上限、普通 NPC 城不可占领）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BRANCH_LIMIT_UNLIMITED,
  branchCityLimit,
  checkOccupyNpcCity,
  cityLevelOf,
  discardCooldownDays,
} from '../common/src/branch-city';

test('v143 起分城数量无上限：branchCityLimit 恒为 -1，任何官府等级都不再决定名额', () => {
  assert.equal(BRANCH_LIMIT_UNLIMITED, -1);
  assert.deepEqual([0, 1, 2, 3, 4, 20].map(branchCityLimit), [-1, -1, -1, -1, -1, -1]);
});

test('放弃冷却天数 = 放弃时的官府等级，未建官府按 1 天', () => {
  assert.deepEqual([0, 1, 3, 20].map(discardCooldownDays), [1, 1, 3, 20]);
});

test('城池等级 = 官府等级（未建官府为 0）', () => {
  assert.equal(cityLevelOf(0), 0);
  assert.equal(cityLevelOf(7), 7);
});

test('占领资格：官府门槛 → 普通 NPC 城不可占 → 目标等级，按此优先级返回拒绝原因', () => {
  const ok = { mainGovernment: 3, fromGovernment: 3, targetLevel: 3 };
  assert.equal(checkOccupyNpcCity(ok), null);
  assert.equal(checkOccupyNpcCity({ ...ok, mainGovernment: 2, fromGovernment: 2 }), 'GOVERNMENT_TOO_LOW');
  assert.equal(checkOccupyNpcCity({ ...ok, occupiable: false }), 'NPC_CITY_NOT_OCCUPIABLE');
  assert.equal(checkOccupyNpcCity({ ...ok, occupiable: true }), null, '固定城 / 旧名城 / 他人分城可占');
  assert.equal(checkOccupyNpcCity({ ...ok, targetLevel: 4 }), 'TARGET_LEVEL_TOO_HIGH');
  // 门槛判主城官府，目标等级判出发城官府：官府 6 的主城派官府 2 的分城去打 Lv3 城被拒
  assert.equal(checkOccupyNpcCity({ mainGovernment: 6, fromGovernment: 2, targetLevel: 3 }), 'TARGET_LEVEL_TOO_HIGH');
  // 多重不满足时官府门槛优先于「不可占领」
  assert.equal(checkOccupyNpcCity({ mainGovernment: 2, fromGovernment: 2, occupiable: false, targetLevel: 9 }), 'GOVERNMENT_TOO_LOW');
});

test('已有多座分城仍可继续占领：不再因为分城数量返回任何拒绝', () => {
  // v143 前 branchCount 超过 floor(官府 ÷ 2) 会返回 BRANCH_LIMIT；现在参数已移除
  assert.equal(checkOccupyNpcCity({ mainGovernment: 3, fromGovernment: 3, targetLevel: 3 }), null);
});

test('放弃冷却：冷却中的本账号不能再占回该 NPC 城，不可占领与官府门槛先于冷却判定', () => {
  const ok = { mainGovernment: 3, fromGovernment: 3, targetLevel: 3 };
  assert.equal(checkOccupyNpcCity({ ...ok, discardCooldown: true }), 'DISCARD_COOLDOWN');
  assert.equal(checkOccupyNpcCity({ ...ok, discardCooldown: false }), null);
  assert.equal(checkOccupyNpcCity({ ...ok, occupiable: false, discardCooldown: true }), 'NPC_CITY_NOT_OCCUPIABLE');
  assert.equal(checkOccupyNpcCity({ ...ok, mainGovernment: 2, fromGovernment: 2, discardCooldown: true }), 'GOVERNMENT_TOO_LOW');
});