// 玩家分城占领资格等级封顶的前端预判单测（AISLG-369，纯函数）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PLAYER_BRANCH_OCCUPY_LEVEL_CAP, occupyTargetLevel } from './branchOccupy.ts';

test('玩家分城占领资格按普通建筑上限 20 级封顶：20/21/25 级均按 20 比较', () => {
  assert.equal(PLAYER_BRANCH_OCCUPY_LEVEL_CAP, 20);
  assert.equal(occupyTargetLevel(false, 19), 19);
  assert.equal(occupyTargetLevel(false, 20), 20);
  assert.equal(occupyTargetLevel(false, 21), 20);
  assert.equal(occupyTargetLevel(false, 25), 20);
});

test('NPC 城等级不封顶，保持原值参与比较', () => {
  assert.equal(occupyTargetLevel(true, 19), 19);
  assert.equal(occupyTargetLevel(true, 20), 20);
  assert.equal(occupyTargetLevel(true, 21), 21);
  assert.equal(occupyTargetLevel(true, 25), 25);
});
