// 占领资格预览的前端判定（AISLG-369 / AISLG-370）：
// - 玩家分城（含固定城与存量旧名城）不比较任何官府等级，也不适用主城官府 ≥ 3；
//   普通分城与固定城共用 60 座上限（BRANCH_LIMIT），所有非主城受 500 合计上限约束（TERRITORY_TOTAL_LIMIT），
//   旧名城另保留原有资格拒绝。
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
    ordinaryDenial?: 'GOVERNMENT_TOO_LOW' | 'BRANCH_LIMIT' | 'TERRITORY_TOTAL_LIMIT' | null;
    holdingDenial?: 'BRANCH_LIMIT' | 'TERRITORY_TOTAL_LIMIT' | null;
    ordinaryCount?: number;
    ordinaryLimit?: number;
    sharedCount?: number;
    sharedLimit?: number;
    totalCount?: number;
    totalLimit?: number;
  } | null;
}

function capDenialOf(
  previewKind: OccupyDenialInput['previewKind'],
  previewDenial: ErrorCode | null | undefined,
  branch: OccupyDenialInput['branch'],
): 'BRANCH_LIMIT' | 'TERRITORY_TOTAL_LIMIT' | null {
  const isShared = previewKind === 'ordinary' || previewKind === 'fixed';
  if (isShared) {
    if (branch?.sharedCount !== undefined && branch?.sharedLimit !== undefined) {
      if (branch.sharedCount >= branch.sharedLimit) return 'BRANCH_LIMIT';
    } else if (branch?.holdingDenial === 'BRANCH_LIMIT' || branch?.ordinaryDenial === 'BRANCH_LIMIT' || previewDenial === 'BRANCH_LIMIT') {
      return 'BRANCH_LIMIT';
    }
  }
  if (branch?.totalCount !== undefined && branch?.totalLimit !== undefined) {
    if (branch.totalCount >= branch.totalLimit) return 'TERRITORY_TOTAL_LIMIT';
  } else if (
    branch?.holdingDenial === 'TERRITORY_TOTAL_LIMIT' ||
    branch?.ordinaryDenial === 'TERRITORY_TOTAL_LIMIT' ||
    previewDenial === 'TERRITORY_TOTAL_LIMIT'
  ) {
    return 'TERRITORY_TOTAL_LIMIT';
  }
  return null;
}

export function occupyDenial(input: OccupyDenialInput): ErrorCode | null {
  const { isNpc, previewKind, previewDenial, targetGovernment, originGovernment, branch } = input;

  if (!isNpc) {
    // 玩家分城：不看官府等级；优先按共用 60 分城与 500 合计上限校验，再保留旧名城资格拒绝。
    const cap = capDenialOf(previewKind, previewDenial, branch);
    if (cap) {
      return cap;
    }
    if (
      previewDenial === 'GOVERNMENT_TOO_LOW' ||
      previewDenial === 'TARGET_LEVEL_TOO_HIGH' ||
      previewDenial === 'BRANCH_LIMIT' ||
      previewDenial === 'TERRITORY_TOTAL_LIMIT'
    ) {
      return null;
    }
    return previewDenial ?? null;
  }

  // 无主 NPC 城（含固定城）：官府门槛 → 不可占领 → 分城 60 / 合计 500 → 其余预览拒绝 → 目标等级
  const govTooLow =
    previewDenial === 'GOVERNMENT_TOO_LOW' ||
    ((previewKind === 'ordinary' || previewKind === 'fixed') && branch?.ordinaryDenial === 'GOVERNMENT_TOO_LOW');
  if (govTooLow) {
    return 'GOVERNMENT_TOO_LOW';
  }
  if (previewDenial === 'NPC_CITY_NOT_OCCUPIABLE') {
    return 'NPC_CITY_NOT_OCCUPIABLE';
  }
  const cap = capDenialOf(previewKind, previewDenial, branch);
  if (cap) {
    return cap;
  }
  if (
    previewDenial &&
    previewDenial !== 'BRANCH_LIMIT' &&
    previewDenial !== 'TERRITORY_TOTAL_LIMIT'
  ) {
    return previewDenial;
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
