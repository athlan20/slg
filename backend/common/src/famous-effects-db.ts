// 名城独有效果的数据库读取（v62 AISLG-166；AISLG-338 迁移至对应固定城，兼容存量旧名城）：
// 优先按坐标关联 fixed_cities.id 映射名城特色名，回落存量旧名城 cities.famous_name。
// 纯规则在 famous-effects.ts；本文件只提供读取，供守城战、掠夺与行军的消费方在事务内调用。

import type pg from 'pg';
import { effectiveFamousEffectName } from './fixed-cities';

/** 城池当前的名城特色名（固定城编号优先，回落存量旧名城；普通城 / 城不存在为 null）；须在调用方事务内调用 */
export async function loadFamousName(q: pg.Pool | pg.PoolClient, cityId: string): Promise<string | null> {
  const res = await q.query(
    `SELECT c.famous_name, f.id AS fixed_id
     FROM cities c
     LEFT JOIN fixed_cities f ON f.x = c.x AND f.y = c.y
     WHERE c.id = $1`,
    [cityId],
  );
  const row = res.rows[0] as { famous_name: string | null; fixed_id: number | null } | undefined;
  return row ? effectiveFamousEffectName(row.famous_name, row.fixed_id === null ? null : Number(row.fixed_id)) : null;
}
