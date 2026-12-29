// 占领资格预览的前端判定单测（AISLG-369 / AISLG-370，纯函数）：
// 玩家分城取消全部官府等级限制；普通分城与固定城共用 60 座，非主城 + 全部所属野地合计最多 500。
import test from 'node:test';
import assert from 'node:assert/strict';
import { occupyDenial } from './branchOccupy.ts';

test('玩家普通分城：取消 5 座限制、不看官府等级，受共用 60 与合计 500 约束', () => {
  const base = {
    isNpc: false,
    previewKind: 'ordinary',
    targetGovernment: 25,
    originGovernment: 19,
    branch: { sharedCount: 59, sharedLimit: 60, totalCount: 499, totalLimit: 500, holdingDenial: null, ordinaryDenial: null },
  };
  assert.equal(occupyDenial(base), null, '59/60 与 499/500 放行');
  assert.equal(occupyDenial({ ...base, originGovernment: 1 }), null, '低级出发城同样放行');
  assert.equal(
    occupyDenial({ ...base, branch: { sharedCount: 60, sharedLimit: 60, totalCount: 499, totalLimit: 500, holdingDenial: 'BRANCH_LIMIT' } }),
    'BRANCH_LIMIT',
    '60/60 拒绝为 BRANCH_LIMIT',
  );
  assert.equal(
    occupyDenial({ ...base, branch: { sharedCount: 30, sharedLimit: 60, totalCount: 500, totalLimit: 500, holdingDenial: 'TERRITORY_TOTAL_LIMIT' } }),
    'TERRITORY_TOTAL_LIMIT',
    '500/500 拒绝为 TERRITORY_TOTAL_LIMIT',
  );
});

test('玩家普通与固定分城：主城低于 3 级且满额时返回 BRANCH_LIMIT，不被 GOVERNMENT_TOO_LOW 覆盖', () => {
  for (const previewKind of ['ordinary', 'fixed']) {
    assert.equal(
      occupyDenial({
        isNpc: false,
        previewKind,
        previewDenial: 'BRANCH_LIMIT',
        targetGovernment: 20,
        originGovernment: 2,
        branch: { sharedCount: 60, sharedLimit: 60, totalCount: 60, totalLimit: 500, ordinaryDenial: 'GOVERNMENT_TOO_LOW' },
      }),
      'BRANCH_LIMIT',
    );
    assert.equal(
      occupyDenial({
        isNpc: false,
        previewKind,
        previewDenial: null,
        targetGovernment: 20,
        originGovernment: 2,
        branch: { sharedCount: 59, sharedLimit: 60, totalCount: 59, totalLimit: 500, ordinaryDenial: 'GOVERNMENT_TOO_LOW' },
      }),
      null,
    );
  }
});

test('玩家旧名城：不占 60 名额，但受 500 合计与旧名城资格限制，忽略官府等级', () => {
  assert.equal(
    occupyDenial({
      isNpc: false,
      previewKind: 'legacy',
      previewDenial: 'TARGET_LEVEL_TOO_HIGH',
      targetGovernment: 25,
      originGovernment: 1,
      branch: { sharedCount: 60, sharedLimit: 60, totalCount: 499, totalLimit: 500 },
    }),
    null,
  );
  assert.equal(
    occupyDenial({
      isNpc: false,
      previewKind: 'legacy',
      previewDenial: null,
      targetGovernment: 25,
      originGovernment: 1,
      branch: { sharedCount: 60, sharedLimit: 60, totalCount: 500, totalLimit: 500 },
    }),
    'TERRITORY_TOTAL_LIMIT',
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
  );
});

test('NPC 城：保留主城官府 ≥ 3 与出发城官府 ≥ 目标城等级，同时校 60 / 500', () => {
  assert.equal(
    occupyDenial({ isNpc: true, previewKind: 'fixed', previewDenial: null, targetGovernment: 25, originGovernment: 19 }),
    'TARGET_LEVEL_TOO_HIGH',
  );
  assert.equal(
    occupyDenial({
      isNpc: true, previewKind: 'ordinary', previewDenial: 'GOVERNMENT_TOO_LOW', targetGovernment: 3, originGovernment: 20,
      branch: { sharedCount: 0, sharedLimit: 60, totalCount: 0, totalLimit: 500, ordinaryDenial: 'GOVERNMENT_TOO_LOW' },
    }),
    'GOVERNMENT_TOO_LOW',
  );
  assert.equal(
    occupyDenial({
      isNpc: true, previewKind: 'fixed', previewDenial: 'BRANCH_LIMIT', targetGovernment: 3, originGovernment: 20,
      branch: { sharedCount: 60, sharedLimit: 60, totalCount: 60, totalLimit: 500, holdingDenial: 'BRANCH_LIMIT' },
    }),
    'BRANCH_LIMIT',
  );
  assert.equal(
    occupyDenial({
      isNpc: true, previewKind: 'ordinary', previewDenial: null, targetGovernment: 3, originGovernment: 20,
      branch: { sharedCount: 30, sharedLimit: 60, totalCount: 500, totalLimit: 500, holdingDenial: 'TERRITORY_TOTAL_LIMIT' },
    }),
    'TERRITORY_TOTAL_LIMIT',
  );
  assert.equal(
    occupyDenial({
      isNpc: true, previewKind: 'ordinary', previewDenial: null, targetGovernment: 20, originGovernment: 19,
      branch: { sharedCount: 59, sharedLimit: 60, totalCount: 499, totalLimit: 500, ordinaryDenial: null },
    }),
    'TARGET_LEVEL_TOO_HIGH',
  );
  assert.equal(
    occupyDenial({
      isNpc: true, previewKind: 'ordinary', previewDenial: null, targetGovernment: 19, originGovernment: 19,
      branch: { sharedCount: 59, sharedLimit: 60, totalCount: 499, totalLimit: 500, ordinaryDenial: null },
    }),
    null,
  );
});
