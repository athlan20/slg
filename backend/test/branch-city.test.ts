// 城池等级与占领规则（v24，AISLG-58；v173 AISLG-370 普通分城与固定城共用 60 座、分城+野地合计 500）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BRANCH_AND_WILD_LIMIT,
  BRANCH_CITY_LIMIT,
  branchCityLimit,
  branchHoldingDenial,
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

test('v173 分城上限 60 座（普通与固定共用），分城与野地合计上限 500', () => {
  assert.equal(BRANCH_CITY_LIMIT, 60);
  assert.equal(BRANCH_AND_WILD_LIMIT, 500);
  assert.deepEqual([0, 1, 2, 3, 4, 20].map(branchCityLimit), [60, 60, 60, 60, 60, 60]);
  assert.equal(branchHoldingDenial({ sharedBranchCount: 59, totalHoldingCount: 499 }), null);
  assert.equal(branchHoldingDenial({ sharedBranchCount: 60, totalHoldingCount: 499 }), 'BRANCH_LIMIT');
  assert.equal(branchHoldingDenial({ sharedBranchCount: 59, totalHoldingCount: 500 }), 'TERRITORY_TOTAL_LIMIT');
  assert.equal(branchHoldingDenial({ sharedBranchCount: 60, totalHoldingCount: 500 }), 'BRANCH_LIMIT');
  assert.equal(branchHoldingDenial({ totalHoldingCount: 500 }), 'TERRITORY_TOTAL_LIMIT');
});

test('放弃冷却天数 = 放弃时的官府等级，未建官府按 1 天', () => {
  assert.deepEqual([0, 1, 3, 20].map(discardCooldownDays), [1, 1, 3, 20]);
});

test('城池等级 = 官府等级（未建官府为 0）', () => {
  assert.equal(cityLevelOf(0), 0);
  assert.equal(cityLevelOf(7), 7);
});

test('AISLG-369 / AISLG-370 玩家分城占领资格：不比较官府等级，校验 60 共用上限与 500 合计上限', () => {
  assert.equal(checkOccupyPlayerBranch({}), null);
  assert.equal(
    checkOccupyPlayerBranch({ sharedBranchCount: 5, totalHoldingCount: 5, famous: { famousOwned: 0, bannedUntil: null } }),
    null,
    '取消旧的普通分城 5 座限制',
  );
  assert.equal(checkOccupyPlayerBranch({ sharedBranchCount: 59, totalHoldingCount: 499 }), null);
  assert.equal(checkOccupyPlayerBranch({ sharedBranchCount: 60, totalHoldingCount: 499 }), 'BRANCH_LIMIT');
  assert.equal(checkOccupyPlayerBranch({ sharedBranchCount: 65, totalHoldingCount: 499 }), 'BRANCH_LIMIT');
  assert.equal(checkOccupyPlayerBranch({ sharedBranchCount: 10, totalHoldingCount: 500 }), 'TERRITORY_TOTAL_LIMIT');
  assert.equal(checkOccupyPlayerBranch({ totalHoldingCount: 500 }), 'TERRITORY_TOTAL_LIMIT', '旧名城也受 500 合计上限约束');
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
  // 名额优先级：60 分城 → 500 合计 → 旧名城资格
  assert.equal(
    checkOccupyPlayerBranch({
      sharedBranchCount: 60,
      totalHoldingCount: 500,
      famous: { famousOwned: 1, bannedUntil: null },
    }),
    'BRANCH_LIMIT',
  );
  assert.equal(
    checkOccupyPlayerBranch({
      totalHoldingCount: 500,
      famous: { famousOwned: 1, bannedUntil: null },
    }),
    'TERRITORY_TOTAL_LIMIT',
  );
});

test('占领 NPC 城资格：官府门槛 → 不可占领 → 60 分城上限 → 500 合计上限 → 旧名城 → 放弃冷却 → 目标等级', () => {
  const ok = { mainGovernment: 3, fromGovernment: 3, targetLevel: 3 };
  assert.equal(checkOccupyNpcCity(ok), null);
  assert.equal(checkOccupyNpcCity({ ...ok, mainGovernment: 2, fromGovernment: 2 }), 'GOVERNMENT_TOO_LOW');
  assert.equal(checkOccupyNpcCity({ ...ok, occupiable: false }), 'NPC_CITY_NOT_OCCUPIABLE');
  assert.equal(checkOccupyNpcCity({ ...ok, sharedBranchCount: 5, totalHoldingCount: 10 }), null, '取消 5 座限制');
  assert.equal(checkOccupyNpcCity({ ...ok, sharedBranchCount: 59, totalHoldingCount: 499 }), null);
  assert.equal(checkOccupyNpcCity({ ...ok, sharedBranchCount: 60, totalHoldingCount: 499 }), 'BRANCH_LIMIT');
  assert.equal(checkOccupyNpcCity({ ...ok, sharedBranchCount: 59, totalHoldingCount: 500 }), 'TERRITORY_TOTAL_LIMIT');
  assert.equal(checkOccupyNpcCity({ ...ok, targetLevel: 4 }), 'TARGET_LEVEL_TOO_HIGH');
  assert.equal(checkOccupyNpcCity({ mainGovernment: 6, fromGovernment: 2, targetLevel: 3 }), 'TARGET_LEVEL_TOO_HIGH');
  assert.equal(checkOccupyNpcCity({ mainGovernment: 2, fromGovernment: 2, occupiable: false, sharedBranchCount: 60, totalHoldingCount: 500, targetLevel: 9 }), 'GOVERNMENT_TOO_LOW');
  assert.equal(checkOccupyNpcCity({ mainGovernment: 3, fromGovernment: 3, occupiable: false, sharedBranchCount: 60, totalHoldingCount: 500, targetLevel: 3 }), 'NPC_CITY_NOT_OCCUPIABLE');
  assert.equal(checkOccupyNpcCity({ mainGovernment: 3, fromGovernment: 3, targetLevel: 9, sharedBranchCount: 60, totalHoldingCount: 500, discardCooldown: true }), 'BRANCH_LIMIT');
  assert.equal(checkOccupyNpcCity({ mainGovernment: 3, fromGovernment: 3, targetLevel: 9, sharedBranchCount: 59, totalHoldingCount: 500, discardCooldown: true }), 'TERRITORY_TOTAL_LIMIT');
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

test('城池分类与计数：普通与固定共用 60，非主城 + 全部所属野地计入 500', () => {
  assert.equal(ownedCityKind(true, null, null), 'main');
  assert.equal(ownedCityKind(true, 11, '洛阳'), 'main', '主城优先');
  assert.equal(ownedCityKind(false, 11, '洛阳'), 'fixed', '固定城优先于旧名城');
  assert.equal(ownedCityKind(false, null, '洛阳'), 'legacy');
  assert.equal(ownedCityKind(false, null, null), 'ordinary');

  assert.equal(npcCityOccupyKind(true, { famous: {}, faction: 'nanman' }), 'fixed', '固定城优先');
  assert.equal(npcCityOccupyKind(false, { famous: {} }), 'legacy');
  assert.equal(npcCityOccupyKind(false, { faction: 'nanman' }), 'special');
  assert.equal(npcCityOccupyKind(false, {}), 'ordinary');

  assert.equal(ordinaryBranchDenial(2, 0, 0), 'GOVERNMENT_TOO_LOW');
  assert.equal(ordinaryBranchDenial(2, 60, 500), 'GOVERNMENT_TOO_LOW');
  assert.equal(ordinaryBranchDenial(3, 59, 499), null);
  assert.equal(ordinaryBranchDenial(3, 60, 499), 'BRANCH_LIMIT');
  assert.equal(ordinaryBranchDenial(3, 59, 500), 'TERRITORY_TOTAL_LIMIT');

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
  ], 12);
  assert.deepEqual(standing, {
    mainGovernment: 6,
    branchCount: 4,
    ordinaryCount: 2,
    fixedCount: 1,
    sharedBranchCount: 3,
    famousCount: 1,
    wildernessCount: 12,
    totalHoldingCount: 16,
  });
});

test('cityOccupyView：预览普通 NPC、固定城、势力特殊城、旧名城与他人主城/分城（60 / 500）', () => {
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
  const branchFull = {
    mainGovernment: 5, branchCount: 61, ordinaryCount: 30, fixedCount: 30,
    sharedBranchCount: 60, famousCount: 1, wildernessCount: 100, totalHoldingCount: 161,
  };
  const totalFull = {
    mainGovernment: 5, branchCount: 20, ordinaryCount: 10, fixedCount: 10,
    sharedBranchCount: 20, famousCount: 0, wildernessCount: 480, totalHoldingCount: 500,
  };
  const open = {
    mainGovernment: 5, branchCount: 59, ordinaryCount: 30, fixedCount: 29,
    sharedBranchCount: 59, famousCount: 0, wildernessCount: 440, totalHoldingCount: 499,
  };

  assert.deepEqual(cityOccupyView(base, open, 'me'), { kind: 'ordinary', targetGovernment: 2, denial: null });
  assert.deepEqual(cityOccupyView({ ...base, fixed_city_id: 11 }, open, 'me'), { kind: 'fixed', targetGovernment: 2, denial: null });
  assert.deepEqual(cityOccupyView(base, branchFull, 'me'), { kind: 'ordinary', targetGovernment: 2, denial: 'BRANCH_LIMIT' });
  assert.deepEqual(cityOccupyView({ ...base, fixed_city_id: 11 }, branchFull, 'me'), { kind: 'fixed', targetGovernment: 2, denial: 'BRANCH_LIMIT' });
  assert.deepEqual(cityOccupyView(base, totalFull, 'me'), { kind: 'ordinary', targetGovernment: 2, denial: 'TERRITORY_TOTAL_LIMIT' });
  assert.deepEqual(cityOccupyView({ ...base, fixed_city_id: 11 }, totalFull, 'me'), { kind: 'fixed', targetGovernment: 2, denial: 'TERRITORY_TOTAL_LIMIT' });
  assert.deepEqual(
    cityOccupyView({ ...base, npc: { ...base.npc!, faction: 'nanman' } }, branchFull, 'me'),
    { kind: 'special', targetGovernment: 2, denial: 'NPC_CITY_NOT_OCCUPIABLE' },
  );
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: true, owner_government: 4 }, branchFull, 'me'),
    { kind: 'main', targetGovernment: 4, denial: 'TASK_INVALID_FOR_TARGET' },
  );
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, owner_government: 4 }, branchFull, 'me'),
    { kind: 'ordinary', targetGovernment: 4, denial: 'BRANCH_LIMIT' },
  );
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, fixed_city_id: 33, owner_government: 25 }, branchFull, 'me'),
    { kind: 'fixed', targetGovernment: 25, denial: 'BRANCH_LIMIT' },
  );
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, fixed_city_id: 33, owner_government: 25 }, open, 'me'),
    { kind: 'fixed', targetGovernment: 25, denial: null },
  );
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, owner_famous_name: '洛阳', owner_government: 4 }, totalFull, 'me'),
    { kind: 'legacy', targetGovernment: 4, denial: 'TERRITORY_TOTAL_LIMIT' },
  );
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, owner_famous_name: '洛阳', owner_government: 4 }, branchFull, 'me'),
    { kind: 'legacy', targetGovernment: 4, denial: 'FAMOUS_LIMIT' },
  );
  assert.equal(cityOccupyView({ ...base, kind: 'wilderness' }, branchFull, 'me'), null);

  // 主城低于 3 级 + 60 满额：玩家普通/固定分城返回 BRANCH_LIMIT，不是 GOVERNMENT_TOO_LOW
  const lowMainFull = {
    mainGovernment: 2, branchCount: 60, ordinaryCount: 60, fixedCount: 0,
    sharedBranchCount: 60, famousCount: 0, wildernessCount: 0, totalHoldingCount: 60,
  };
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, owner_government: 20 }, lowMainFull, 'me'),
    { kind: 'ordinary', targetGovernment: 20, denial: 'BRANCH_LIMIT' },
  );
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, fixed_city_id: 4, owner_government: 25 }, lowMainFull, 'me'),
    { kind: 'fixed', targetGovernment: 25, denial: 'BRANCH_LIMIT' },
  );
  // 主城低于 3 级 + 59/60：玩家分城放行，无主 NPC 城仍保留主城官府门槛
  const lowMainFree = {
    mainGovernment: 2, branchCount: 59, ordinaryCount: 59, fixedCount: 0,
    sharedBranchCount: 59, famousCount: 0, wildernessCount: 0, totalHoldingCount: 59,
  };
  assert.deepEqual(
    cityOccupyView({ ...base, kind: 'city', owner_account_id: 'other', owner_is_main_city: false, owner_government: 20 }, lowMainFree, 'me'),
    { kind: 'ordinary', targetGovernment: 20, denial: null },
  );
  assert.deepEqual(
    cityOccupyView(base, lowMainFree, 'me'),
    { kind: 'ordinary', targetGovernment: 2, denial: 'GOVERNMENT_TOO_LOW' },
  );
});

test('放弃冷却：冷却中的本账号不能再占回该 NPC 城，不可占领与官府门槛先于冷却判定', () => {
  const ok = { mainGovernment: 3, fromGovernment: 3, targetLevel: 3 };
  assert.equal(checkOccupyNpcCity({ ...ok, discardCooldown: true }), 'DISCARD_COOLDOWN');
  assert.equal(checkOccupyNpcCity({ ...ok, discardCooldown: false }), null);
  assert.equal(checkOccupyNpcCity({ ...ok, occupiable: false, discardCooldown: true }), 'NPC_CITY_NOT_OCCUPIABLE');
  assert.equal(checkOccupyNpcCity({ ...ok, mainGovernment: 2, fromGovernment: 2, discardCooldown: true }), 'GOVERNMENT_TOO_LOW');
});