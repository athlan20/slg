// 玩家分城占领资格的等级比较（AISLG-369）：固定城主题官府可升到 25 级，但占领资格按普通建筑上限 20 级封顶；
// NPC 城保持原等级，不受影响。仅用于前端预判，权威判定在服务端 branch-city.ts。

/** 普通建筑等级上限（镜像 backend/common/src/rules.ts 的 MAX_BUILDING_LEVEL） */
export const PLAYER_BRANCH_OCCUPY_LEVEL_CAP = 20;

export function occupyTargetLevel(isNpc: boolean, targetGovernment: number): number {
  return isNpc ? targetGovernment : Math.min(targetGovernment, PLAYER_BRANCH_OCCUPY_LEVEL_CAP);
}
