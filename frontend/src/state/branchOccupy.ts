// 占领资格预览的前端判定（AISLG-369）：
// - 玩家分城（含固定城与存量旧名城）不比较任何官府等级，也不适用主城官府 ≥ 3；
//   只保留普通分城名额（BRANCH_LIMIT）、旧名城资格与不可占目标等服务端预览拒绝。
// - 无主 NPC 城（含固定城）继续校验主城官府 ≥ 3、出发城官府 ≥ 目标城等级。
// 权威判定在服务端 branch-city.ts；本文件只负责把服务端预览与账号现状合成表单提示。

import type { ErrorCode } from '../api/protocol';

export interface OccupyDenialInput {
  isNpc: boolean;
  previewKind?: 'ordinary' | 'fixed' | 'legacy' | 'special' | 'main' | null;
  previewDenial?: ErrorCode | null;
  targetGovernment?: number | null;
  originGovernment?: number | null;
  branch?: {
    ordinaryDenial?: 'GOVERNMENT_TOO_LOW' | 'BRANCH_LIMIT' | null;
    ordinaryCount?: number;
    ordinaryLimit?: number;
  } | null;
}

export function occupyDenial(input: OccupyDenialInput): ErrorCode | null {
  const { isNpc, previewKind, previewDenial, targetGovernment, originGovernment, branch } = input;

  if (!isNpc) {
    // 玩家分城：普通分城名额只看持有数；GET_STATE 的 branch.ordinaryDenial 可能因主城官府低
    // 先返回 GOVERNMENT_TOO_LOW，这里以名额计数 / BRANCH_LIMIT 为准，不被旧顺序覆盖。
    if (previewKind === 'ordinary') {
      if (branch?.ordinaryCount !== undefined && branch?.ordinaryLimit !== undefined) {
        return branch.ordinaryCount >= branch.ordinaryLimit ? 'BRANCH_LIMIT' : null;
      }
      return branch?.ordinaryDenial === 'BRANCH_LIMIT' || previewDenial === 'BRANCH_LIMIT' ? 'BRANCH_LIMIT' : null;
    }
    // 固定城 / 存量旧名城：仅保留旧名城等资格拒绝，忽略任何官府等级限制
    if (previewDenial === 'GOVERNMENT_TOO_LOW' || previewDenial === 'TARGET_LEVEL_TOO_HIGH') {
      return null;
    }
    return previewDenial ?? null;
  }

  // 无主 NPC 城（含固定城）
  const hasBranchOrdinary = previewKind === 'ordinary' && branch?.ordinaryDenial !== undefined;
  let denial: ErrorCode | null = hasBranchOrdinary
    ? (branch?.ordinaryDenial ?? null)
    : (previewDenial ?? null);
  if (!denial && hasBranchOrdinary) {
    denial =
      previewDenial && previewDenial !== 'BRANCH_LIMIT' && previewDenial !== 'GOVERNMENT_TOO_LOW'
        ? previewDenial
        : null;
  }
  if (denial) {
    return denial;
  }
  if (
    previewKind !== undefined &&
    previewKind !== null &&
    targetGovernment !== undefined &&
    targetGovernment !== null &&
    originGovernment !== undefined &&
    originGovernment !== null &&
    targetGovernment > originGovernment
  ) {
    return 'TARGET_LEVEL_TOO_HIGH';
  }
  return null;
}
