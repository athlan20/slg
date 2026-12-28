// GET_TILE / GET_TILES 城池占领资格预览（AISLG-341）：
// 从 views-world.ts 拆出以控制单文件行数，判定口径与 march-target / Worker 共用 branch-city.ts。

import { checkOccupyNpcCity, npcCityOccupyKind, ownedCityKind, playerBranchOccupyTargetLevel } from '../../common/src/branch-city';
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
  const denial =
    kind === 'main' || row.owner_account_id === accountId
      ? 'TASK_INVALID_FOR_TARGET'
      : !occupiable
        ? 'NPC_CITY_NOT_OCCUPIABLE'
        : !standing
          ? null
          : checkOccupyNpcCity({
              mainGovernment: standing.mainGovernment,
              fromGovernment: targetGovernment, // 出发城由玩家选择；这里只预览账号与目标城资格
              targetLevel: npc ? targetGovernment : playerBranchOccupyTargetLevel(targetGovernment),
              ordinaryCount: kind === 'ordinary' ? standing.ordinaryCount : undefined,
              discardCooldown: npc && row.discard_cooldown,
              famous:
                !npc && kind === 'legacy'
                  ? { famousOwned: standing.famousCount, bannedUntil: row.requester_ban_until ?? null }
                  : undefined,
            });
  return { kind, targetGovernment, denial };
}
