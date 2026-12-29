// GET_TILE / GET_TILES 城池占领资格预览（AISLG-341）：
// 从 views-world.ts 拆出以控制单文件行数，判定口径与 march-target / Worker 共用 branch-city.ts。

import { checkOccupyNpcCity, checkOccupyPlayerBranch, npcCityOccupyKind, ownedCityKind } from '../../common/src/branch-city';
import type { BranchStanding } from '../../common/src/branch-city-db';
import type { TileDetailView } from '../../common/src/protocol-world';
import type { NpcCitySnapshot } from '../../common/src/world';

export interface CityOccupyRow {
  kind: string;
  level: number;
  npc: NpcCitySnapshot | null;
  fixed_city_id: number | null;
  owner_account_id: string | null;
  owner_is_main_city?: boolean | null;
  owner_famous_name: string | null;
  owner_government: number;
  discard_cooldown: boolean;
  requester_ban_until?: Date | null;
}

export function cityOccupyView(
  row: CityOccupyRow,
  standing: BranchStanding | null,
  accountId?: string,
): TileDetailView['cityOccupy'] {
  if (row.kind !== 'city' && row.kind !== 'npc_city') {
    return null;
  }
  const npc = row.kind === 'npc_city';
  const kind = npc
    ? npcCityOccupyKind(row.fixed_city_id !== null, row.npc ?? {})
    : ownedCityKind(row.owner_is_main_city === true, row.fixed_city_id, row.owner_famous_name);
  const targetGovernment = npc ? row.level : row.owner_government;
  const occupiable = !npc || kind === 'fixed' || kind === 'ordinary';
  let denial: NonNullable<TileDetailView['cityOccupy']>['denial'] = null;
  if (kind === 'main' || row.owner_account_id === accountId) {
    denial = 'TASK_INVALID_FOR_TARGET';
  } else if (!occupiable) {
    denial = 'NPC_CITY_NOT_OCCUPIABLE';
  } else if (standing) {
    if (npc) {
      // 无主 NPC 城（含固定城）：预览账号与目标城门槛；出发城等级由前端 / MARCH 复核
      const isSharedBranch = kind === 'ordinary' || kind === 'fixed';
      denial = checkOccupyNpcCity({
        mainGovernment: standing.mainGovernment,
        fromGovernment: targetGovernment,
        targetLevel: targetGovernment,
        sharedBranchCount: isSharedBranch ? standing.sharedBranchCount : undefined,
        totalHoldingCount: standing.totalHoldingCount,
        discardCooldown: row.discard_cooldown,
      });
    } else {
      // 玩家分城（含固定城 / 存量旧名城）：不比较官府等级，保留 60 分城共用名额、500 合计上限与旧名城资格
      const isSharedBranch = kind === 'ordinary' || kind === 'fixed';
      denial = checkOccupyPlayerBranch({
        sharedBranchCount: isSharedBranch ? standing.sharedBranchCount : undefined,
        totalHoldingCount: standing.totalHoldingCount,
        famous:
          kind === 'legacy'
            ? { famousOwned: standing.famousCount, bannedUntil: row.requester_ban_until ?? null }
            : undefined,
      });
    }
  }
  return { kind, targetGovernment, denial };
}
