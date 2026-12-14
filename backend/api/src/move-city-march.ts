import type pg from 'pg';
import type { MarchTask } from '../../common/src/protocol';
import type { TileRow } from '../../common/src/world-db';
import { isMoveLockOwnTile, isMoveLockPveTarget } from '../../common/src/move-city-db';

/** 迁城锁允许普通 PvE 和原有内部调动。调用方已锁出发城和目标格。 */
export async function moveAttackAllowed(
  client: pg.PoolClient,
  accountId: string,
  tile: TileRow | null,
  task: MarchTask,
  targetId: string | null,
): Promise<boolean> {
  if (targetId) {
    return false;
  }
  if (!tile || task === 'transport') {
    return true; // 交给原有参数和运输校验。
  }
  return await isMoveLockOwnTile(client, accountId, tile) ||
    (task !== 'assist' && await isMoveLockPveTarget(client, tile));
}
