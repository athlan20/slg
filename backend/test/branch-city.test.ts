// 城池等级与占领规则（v24，AISLG-58；v143 AISLG-316；v158 AISLG-341 恢复普通 NPC 城占领与 5 座普通分城上限）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BRANCH_LIMIT_UNLIMITED,
  ORDINARY_BRANCH_LIMIT,
  branchCityLimit,
  checkOccupyNpcCity,
  checkOccupyPlayerBranch,
  cityLevelOf,
  discardCooldownDays,
  npcCityOccupyKind,
  ordinaryBranchDenial,
  ownedCityKind,
} from '../common/src/branch-city';
import { branchStandingOf, type BranchCityRow } from '../common/src/branch-city-db';
import { cityOccupyView, type CityOccupyRow } from '../api/src/city-occupy-view';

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

test('AISLG-369 玩家分城占领资格：不比较任何官府等级，也不要求主城官府 ≥ 3', () => {
  // 玩家分城判定不接受任何官府等级参数：任何账号 / 出发城等级都放行，只保留名额与旧名城资格
  assert.equal(checkOccupyPlayerBranch({}), null);
  assert.equal(
    checkOccupyPlayerBranch({ ordinaryCount: 4, famous: { famousOwned: 0, bannedUntil: null } }),
    null,
  );
  assert.equal(checkOccupyPlayerBranch({ ordinaryCount: 5 }), 'BRANCH_LIMIT');
  assert.equal(checkOccupyPlayerBranch({ ordinaryCount: 6 }), 'BRANCH_LIMIT');
  assert.equal(
    checkOccupyPlayerBranch({ famous: { famousOwned: 1, bannedUntil: null } }),
    'FAMOUS_LIMIT',
  );
  assert.equal(
    checkOccupyPlayerBranch({
      famous: { famousOwned: 0, bannedUntil: new Date(Date.now() + 3600_000) },
    }),
    'FAMOUS_BANNED',
  );
  // 普通名额优先于旧名城资格
  assert.equal(
    checkOccupyPlayerBranch({
      ordinaryCount: 5,
      famous: { famousOwned: 1, bannedUntil: null },
    }),
    'BRANCH_LIMIT',
  );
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

test('已有多座固定/旧名城仍可继续占领：总分城无上限；普通分城受 5 座上限约束', () => {
  assert.equal(ORDINARY_BRANCH_LIMIT, 5);
  assert.equal(checkOccupyNpcCity({ mainGovernment: 3, fromGovernment: 3, targetLevel: 3 }), null);
  assert.equal(checkOccupyNpcCity({ mainGovernment: 3, fromGovernment: 3, targetLevel: 3, ordinaryCount: 4 }), null);
  assert.equal(checkOccupyNpcCity({ mainGovernment: 3, fromGovernment: 3, targetLevel: 3, ordinaryCount: 5 }), 'BRANCH_LIMIT');
  assert.equal(checkOccupyNpcCity({ mainGovernment: 3, fromGovernment: 3, targetLevel: 3, ordinaryCount: 6 }), 'BRANCH_LIMIT');
  // 多重不满足时优先级：官府门槛 → 不可占领 → 普通分城上限 → 名城限制 → 放弃冷却 → 目标等级
  assert.equal(checkOccupyNpcCity({ mainGovernment: 2, fromGovernment: 2, targetLevel: 9, ordinaryCount: 5 }), 'GOVERNMENT_TOO_LOW');
  assert.equal(checkOccupyNpcCity({ mainGovernment: 3, fromGovernment: 3, targetLevel: 3, occupiable: false, ordinaryCount: 5 }), 'NPC_CITY_NOT_OCCUPIABLE');
  assert.equal(checkOccupyNpcCity({ mainGovernment: 3, fromGovernment: 3, targetLevel: 9, ordinaryCount: 5, discardCooldown: true }), 'BRANCH_LIMIT');
  assert.equal(
    checkOccupyNpcCity({
      mainGovernment: 3,
      fromGovernment: 3,
      targetLevel: 9,
      discardCooldown: true,
      famous: { famousOwned: 1, bannedUntil: null },
    }),
    'FAMOUS_LIMIT',
  );
});

test('城池分类与计数：主城 / 固定城 / 旧名城不计入普通分城名额', () => {
  assert.equal(ownedCityKind(true, null, null), 'main');
  assert.equal(ownedCityKind(true, 11, '洛阳'), 'main', '主城优先');
  assert.equal(ownedCityKind(false, 11, '洛阳'), 'fixed', '固定城优先于旧名城');
  assert.equal(ownedCityKind(false, null, '洛阳'), 'legacy');
  assert.equal(ownedCityKind(false, null, null), 'ordinary');

  assert.equal(npcCityOccupyKind(true, { famous: {}, faction: 'nanman' }), 'fixed', '固定城优先');
  assert.equal(npcCityOccupyKind(false, { famous: {} }), 'legacy');
  assert.equal(npcCityOccupyKind(false, { faction: 'nanman' }), 'special');
  assert.equal(npcCityOccupyKind(false, {}), 'ordinary');

  assert.equal(ordinaryBranchDenial(2, 0), 'GOVERNMENT_TOO_LOW');
  assert.equal(ordinaryBranchDenial(2, 5), 'GOVERNMENT_TOO_LOW');
  assert.equal(ordinaryBranchDenial(3, 4), null);
  assert.equal(ordinaryBranchDenial(3, 5), 'BRANCH_LIMIT');

  const row = (id: string, kind: BranchCityRow['kind'], level: number): BranchCityRow => ({
    id,
    name: id,
    level,
    x: 1,
    y: 1,
    famous_name: kind === 'legacy' ? '洛阳' : null,
    fixed_city_id: kind === 'fixed' ? 11 : null,
    kind,
  });
  const standing = branchStandingOf([
    row('main', 'main', 6),
    row('f1', 'fixed', 3),
    row('l1', 'legacy', 3),
    row('o1', 'ordinary', 2),
    row('o2', 'ordinary', 3),
  ]);
  assert.deepEqual(standing, { mainGovernment: 6, branchCount: 4, ordinaryCount: 2, famousCount: 1 });
});

test('cityOccupyView：预览普通 NPC、固定城、势力特殊城、旧名城与他人主城/分城', () => {
  const base: CityOccupyRow = {
    kind: 'npc_city',
    level: 2,
    npc: { level: 2, garrison: {}, stock: { gold: 0, wood: 0, food: 0, stone: 0, iron: 0 }, buildings: {} },
    fixed_city_id: null,
    owner_account_id: null,
    owner_is_main_city: null,
    owner_famous_name: null,
    owner_government: 0,
    discard_cooldown: false,
    requester_ban_until: null,
  };
  const full = { mainGovernment: 5, branchCount: 7, ordinaryCount: 5, famousCount: 1 };
  assert.deepEqual(cityOccupyView(base, full, 'me'), {
    kind: 'ordinary',
    targetGovernment: 2,
    denial: 'BRANCH_LIMIT',
  });
  assert.deepEqual(cityOccupyView({ ...base, fixed_city_id: 11 }, full, 'me'), {
    kind: 'fixed',
    targetGovernment: 2,
    denial: null,
  });
  assert.deepEqual(
    cityOccupyView({ ...base, npc: { ...base.npc!, faction: 'nanman' } }, full, 'me'),
    { kind: 'special', targetGovernment: 2, denial: 'NPC_CITY_NOT_OCCUPIABLE' },
  );
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: true, owner_government: 4 }, full, 'me'),
    { kind: 'main', targetGovernment: 4, denial: 'TASK_INVALID_FOR_TARGET' },
  );
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, owner_government: 4 }, full, 'me'),
    { kind: 'ordinary', targetGovernment: 4, denial: 'BRANCH_LIMIT' },
  );
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, fixed_city_id: 33, owner_government: 4 }, full, 'me'),
    { kind: 'fixed', targetGovernment: 4, denial: null },
  );
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, fixed_city_id: 4, owner_government: 25 }, full, 'me'),
    { kind: 'fixed', targetGovernment: 25, denial: null },
    '玩家固定城预览保留真实官府等级且不比较等级 / 名额',
  );
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, owner_famous_name: '洛阳', owner_government: 4 }, full, 'me'),
    { kind: 'legacy', targetGovernment: 4, denial: 'FAMOUS_LIMIT' },
  );
  assert.equal(cityOccupyView({ ...base, kind: 'wilderness' }, full, 'me'), null);

  // 主城低于 3 级 + 普通分城名额已满：玩家普通分城返回 BRANCH_LIMIT，不是 GOVERNMENT_TOO_LOW
  const lowMainFull = { mainGovernment: 2, branchCount: 5, ordinaryCount: 5, famousCount: 0 };
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, owner_government: 20 }, lowMainFull, 'me'),
    { kind: 'ordinary', targetGovernment: 20, denial: 'BRANCH_LIMIT' },
  );
  // 主城低于 3 级但名额未满：玩家普通分城放行
  const lowMainFree = { mainGovernment: 2, branchCount: 4, ordinaryCount: 4, famousCount: 0 };
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, owner_government: 20 }, lowMainFree, 'me'),
    { kind: 'ordinary', targetGovernment: 20, denial: null },
  );
  // 无主 NPC 城仍保留主城官府门槛
  assert.deepEqual(
    cityOccupyView(base, lowMainFree, 'me'),
    { kind: 'ordinary', targetGovernment: 2, denial: 'GOVERNMENT_TOO_LOW' },
  );
  // 玩家分城不适用 NPC 主城官府门槛：主城 <3 仍可占固定城与旧名城
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, fixed_city_id: 4, owner_government: 25 }, lowMainFull, 'me'),
    { kind: 'fixed', targetGovernment: 25, denial: null },
  );
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, owner_famous_name: '洛阳', owner_government: 20 }, lowMainFree, 'me'),
    { kind: 'legacy', targetGovernment: 20, denial: null },
  );
});

test('放弃冷却：冷却中的本账号不能再占回该 NPC 城，不可占领与官府门槛先于冷却判定', () => {
  const ok = { mainGovernment: 3, fromGovernment: 3, targetLevel: 3 };
  assert.equal(checkOccupyNpcCity({ ...ok, discardCooldown: true }), 'DISCARD_COOLDOWN');
  assert.equal(checkOccupyNpcCity({ ...ok, discardCooldown: false }), null);
  assert.equal(checkOccupyNpcCity({ ...ok, occupiable: false, discardCooldown: true }), 'NPC_CITY_NOT_OCCUPIABLE');
  assert.equal(checkOccupyNpcCity({ ...ok, mainGovernment: 2, fromGovernment: 2, discardCooldown: true }), 'GOVERNMENT_TOO_LOW');
});