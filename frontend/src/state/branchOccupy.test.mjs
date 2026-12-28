// 占领资格预览的前端判定单测（AISLG-369，纯函数）：
// 玩家分城取消全部官府等级限制；NPC 城保留主城官府 ≥ 3 与出发城官府 ≥ 目标城等级。
import test from 'node:test';
import assert from 'node:assert/strict';
import { occupyDenial } from './branchOccupy.ts';

test('玩家普通分城：不看出发城 / 主城官府等级，只受普通分城名额限制', () => {
  const base = {
    isNpc: false,
    previewKind: 'ordinary',
    targetGovernment: 25,
    originGovernment: 19,
    branch: { ordinaryCount: 4, ordinaryLimit: 5, ordinaryDenial: null },
  };
  assert.equal(occupyDenial(base), null, '4/5 名额，19 级打 25 级也放行');
  assert.equal(occupyDenial({ ...base, originGovernment: 1 }), null, '低级出发城同样放行');
  assert.equal(
    occupyDenial({ ...base, branch: { ordinaryCount: 5, ordinaryLimit: 5, ordinaryDenial: 'BRANCH_LIMIT' } }),
    'BRANCH_LIMIT',
    '5/5 名额已满仍拒绝',
  );
});

test('玩家普通分城：主城低于 3 级且名额已满时返回 BRANCH_LIMIT，不被 GOVERNMENT_TOO_LOW 覆盖', () => {
  const denial = occupyDenial({
    isNpc: false,
    previewKind: 'ordinary',
    previewDenial: 'BRANCH_LIMIT',
    targetGovernment: 20,
    originGovernment: 2,
    // 服务端 GET_STATE.branch.ordinaryDenial 旧口径在主城 <3 时先返回 GOVERNMENT_TOO_LOW
    branch: { ordinaryCount: 5, ordinaryLimit: 5, ordinaryDenial: 'GOVERNMENT_TOO_LOW' },
  });
  assert.equal(denial, 'BRANCH_LIMIT');
  assert.equal(
    occupyDenial({
      isNpc: false,
      previewKind: 'ordinary',
      previewDenial: null,
      targetGovernment: 20,
      originGovernment: 2,
      branch: { ordinaryCount: 4, ordinaryLimit: 5, ordinaryDenial: 'GOVERNMENT_TOO_LOW' },
    }),
    null,
    '主城 <3 但名额未满：玩家普通分城仍可占领',
  );
});

test('玩家固定城 / 存量旧名城：忽略任何官府等级限制，保留旧名城资格拒绝', () => {
  assert.equal(
    occupyDenial({
      isNpc: false,
      previewKind: 'fixed',
      previewDenial: null,
      targetGovernment: 25,
      originGovernment: 1,
      branch: { ordinaryCount: 5, ordinaryLimit: 5, ordinaryDenial: 'GOVERNMENT_TOO_LOW' },
    }),
    null,
    '固定城不受名额与等级限制',
  );
  assert.equal(
    occupyDenial({
      isNpc: false,
      previewKind: 'fixed',
      previewDenial: 'TARGET_LEVEL_TOO_HIGH',
      targetGovernment: 25,
      originGovernment: 19,
    }),
    null,
    '旧服务端残留等级拒绝也不拦玩家分城',
  );
  assert.equal(
    occupyDenial({
      isNpc: false,
      previewKind: 'legacy',
      previewDenial: 'FAMOUS_LIMIT',
      targetGovernment: 10,
      originGovernment: 2,
    }),
    'FAMOUS_LIMIT',
    '旧名城每账号 1 座限制保留',
  );
  assert.equal(
    occupyDenial({
      isNpc: false,
      previewKind: 'legacy',
      previewDenial: 'FAMOUS_BANNED',
      targetGovernment: 10,
      originGovernment: 2,
    }),
    'FAMOUS_BANNED',
    '旧名城到期封禁保留',
  );
});

test('NPC 城：保留主城官府 ≥ 3 与出发城官府 ≥ 目标城等级限制', () => {
  assert.equal(
    occupyDenial({
      isNpc: true,
      previewKind: 'fixed',
      previewDenial: null,
      targetGovernment: 25,
      originGovernment: 19,
    }),
    'TARGET_LEVEL_TOO_HIGH',
  );
  assert.equal(
    occupyDenial({
      isNpc: true,
      previewKind: 'ordinary',
      previewDenial: 'GOVERNMENT_TOO_LOW',
      targetGovernment: 3,
      originGovernment: 20,
      branch: { ordinaryCount: 0, ordinaryLimit: 5, ordinaryDenial: 'GOVERNMENT_TOO_LOW' },
    }),
    'GOVERNMENT_TOO_LOW',
  );
  assert.equal(
    occupyDenial({
      isNpc: true,
      previewKind: 'ordinary',
      previewDenial: 'BRANCH_LIMIT',
      targetGovernment: 3,
      originGovernment: 20,
      branch: { ordinaryCount: 5, ordinaryLimit: 5, ordinaryDenial: 'BRANCH_LIMIT' },
    }),
    'BRANCH_LIMIT',
  );
  assert.equal(
    occupyDenial({
      isNpc: true,
      previewKind: 'ordinary',
      previewDenial: null,
      targetGovernment: 20,
      originGovernment: 19,
      branch: { ordinaryCount: 4, ordinaryLimit: 5, ordinaryDenial: null },
    }),
    'TARGET_LEVEL_TOO_HIGH',
  );
  assert.equal(
    occupyDenial({
      isNpc: true,
      previewKind: 'ordinary',
      previewDenial: null,
      targetGovernment: 19,
      originGovernment: 19,
      branch: { ordinaryCount: 4, ordinaryLimit: 5, ordinaryDenial: null },
    }),
    null,
  );
});
