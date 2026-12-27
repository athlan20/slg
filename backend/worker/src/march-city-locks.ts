import type pg from 'pg';
import type { MarchRow } from './tick-shared';

// 同一批次的行锁要到 COMMIT 才释放。逐队执行「城 → 地块」仍可能先锁 B 的
// 野地、再锁下一队的 B 城，和 API 在 B 城结算野地储量构成环。
// 只预锁可确定的城，不提前结算，目标归属和有效性仍由各到达路径重新判断。
export async function lockMarchBatchCities(client: pg.PoolClient, rows: readonly MarchRow[]): Promise<void> {
  const ids = new Set<string>();
  const targets: string[] = [];
  for (const row of rows) {
    if (row.purpose === 'caravan') {
      if (row.to_city_id) ids.add(row.to_city_id);
      continue;
    }
    ids.add(row.from_city_id);
    if (row.fog_denied || row.move_locked_pve) continue;
    if (['plunder', 'occupy', 'transport', 'transfer', 'assist'].includes(row.purpose)) {
      targets.push(row.id);
    }
  }

  // 与 world-tick-targets 保持一致。占城可能触发双方固定分城分段结算及守方主城收兵。
  if (targets.length) {
    const result = await client.query<{ id: string }>(
      `WITH target AS (
         SELECT m.purpose, m.account_id AS attacker, c.id, c.account_id AS defender, f.id AS fixed_id
         FROM marches m
         LEFT JOIN world_tiles t ON (t.x,t.y)=(m.x,m.y) AND t.kind='city'
         LEFT JOIN cities c ON c.id=t.owner_city_id
         LEFT JOIN fixed_cities f ON (f.x,f.y)=(m.x,m.y) AND m.purpose='occupy'
         WHERE m.id=ANY($1::uuid[])
       ), conquest AS (
         SELECT DISTINCT defender FROM target WHERE purpose='occupy' AND defender<>attacker
       ), expansion AS (
         SELECT defender AS account_id FROM conquest
         UNION SELECT attacker FROM target WHERE fixed_id IS NOT NULL
       )
       SELECT id FROM target WHERE id IS NOT NULL
       UNION SELECT c.id FROM expansion e JOIN cities c ON c.account_id=e.account_id
         JOIN fixed_cities f ON (f.x,f.y)=(c.x,c.y)
       UNION SELECT (SELECT id FROM cities WHERE account_id=d.defender ORDER BY created_at LIMIT 1)
         FROM conquest d`, [targets],
    );
    for (const row of result.rows) ids.add(row.id);
  }

  // 单城时原有路径在首次结算前就会锁城，空批次也不增加查询。
  if (ids.size > 1) {
    await client.query('SELECT id FROM cities WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[...ids]]);
  }
}
