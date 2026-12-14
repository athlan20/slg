// 锁目标地块前，定位并结算可能参与行军结算的其他城池。
import type pg from 'pg';
import { settleOwnerCity, type MarchRow } from './tick-shared';

/** 运输到达前：无锁读目标地块定位目标城（须为本账号另一座城），锁定并结算其生产到到达时刻 */
export async function settleTransportTarget(client: pg.PoolClient, march: MarchRow): Promise<void> {
  const res = await client.query(
    `SELECT c.id FROM world_tiles t JOIN cities c ON c.id = t.owner_city_id
     WHERE t.x = $1 AND t.y = $2 AND t.kind = 'city' AND c.account_id = $3 AND c.id <> $4`,
    [march.x, march.y, march.account_id, march.from_city_id],
  );
  if (res.rowCount) {
    await settleOwnerCity(client, (res.rows[0] as { id: string }).id, march.arrive_at);
  }
}

/** 掠夺到达前（v38，AISLG-122）：无锁读目标地块，是他人城池时锁定并结算其生产到到达时刻。
 *  预判与地块加锁之间存在极小竞态（地块恰好转为玩家城）：到达结算按目标失效返程兜底 */
export async function settlePvpTarget(client: pg.PoolClient, march: MarchRow): Promise<void> {
  const res = await client.query(
    `SELECT c.id FROM world_tiles t JOIN cities c ON c.id = t.owner_city_id
     WHERE t.x = $1 AND t.y = $2 AND t.kind = 'city' AND c.account_id <> $3`,
    [march.x, march.y, march.account_id],
  );
  if (res.rowCount) {
    await settleOwnerCity(client, (res.rows[0] as { id: string }).id, march.arrive_at);
  }
}

/** 占领到达前（v40，AISLG-124）：目标是他人的**分城**时，锁定并结算目标城与守方主城
 *  （换主事务要把野地驻军 / 在外部队收回守方主城，主城必须先于地块加锁；
 *  目标是主城或非城池时不动作——发起时已拒绝，在途变化由到达结算兜底） */
export async function settleConquestTargets(client: pg.PoolClient, march: MarchRow): Promise<void> {
  const res = await client.query(
    `SELECT c.id, c.account_id,
            (SELECT c2.id FROM cities c2 WHERE c2.account_id = c.account_id ORDER BY c2.created_at LIMIT 1) AS main_id
     FROM world_tiles t JOIN cities c ON c.id = t.owner_city_id
     WHERE t.x = $1 AND t.y = $2 AND t.kind = 'city' AND c.account_id <> $3`,
    [march.x, march.y, march.account_id],
  );
  if (!res.rowCount) {
    return;
  }
  const row = res.rows[0] as { id: string; account_id: string; main_id: string };
  await settleOwnerCity(client, row.id, march.arrive_at);
  if (row.main_id !== row.id) {
    await settleOwnerCity(client, row.main_id, march.arrive_at);
  }
}
