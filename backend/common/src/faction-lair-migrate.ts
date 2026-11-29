// 老巢整体调弱的上线迁移（AISLG-273，v121）：把本季现存老巢的两个战力锚点按新公式重算并直接覆盖。
//
// 为什么要覆盖：faction_lairs.camp_power_g1 / camp_power_g20 存的是「历史最大值」（每天刷新只升不降），
// 新公式算出的更低的锚点不覆盖就永远不会生效。所以这一次**允许下调**：
// - 只动本季现存、未灭亡的老巢（destroyed_at IS NULL），已灭亡的老巢保持原样；
// - 两个锚点直接取新公式的值（G1 = max(3,000, 第 20 名 × 30%)、G20 = max(G1, 第 3 名 × 25%)），不与旧值取 max；
// - 当前营的残血按 rescaledLairRemaining 的比例换算到新满编（满营仍是满营）；
// - power_at 保持不动：下一次每日刷新照旧按「只升不降」处理，不会把刚降下来的值又抬回旧值。
//
// 幂等：以 settings 的标记为准，跑过一次就不再动任何数据（重跑是空操作）；迁移整体在
// db.ts 的 migrateDataOnce 事务里执行，中途失败整体回滚、下次启动重试。
// 调用时机：API / Worker 启动时的 ensureSchema（此时表已建好）。

import type pg from 'pg';
import {
  FACTION_LAIR_CAMPS,
  factionLairAnchorPower,
  factionLairCampNo,
  factionLairCampPowerAt,
  rescaledLairRemaining,
} from './faction-lair';
import { serverAnchorPowers } from './faction-lair-rank-db';
import type { TroopKind } from './protocol';

/** 一次性迁移的 settings 标记（与既有迁移同一命名习惯） */
export const FACTION_LAIR_ANCHOR_MIGRATION_KEY = 'faction_lair_anchor_v121';

interface LairAnchorRow {
  key: string;
  camps_total: number;
  camps_remaining: number;
  remaining: Partial<Record<TroopKind, number>> | null;
  camp_power_g1: number;
  camp_power_g20: number;
}

/**
 * 把本季现存老巢的锚点按新公式覆盖、残血按比例换算；返回被改写的行数。
 * 已经跑过（settings 有标记）时返回 0，不做任何读写之外的动作。
 */
export async function migrateFactionLairAnchors(client: pg.PoolClient): Promise<number> {
  const done = await client.query(`SELECT 1 FROM settings WHERE key = $1`, [FACTION_LAIR_ANCHOR_MIGRATION_KEY]);
  if (done.rowCount) {
    return 0;
  }
  const res = await client.query(
    `SELECT key, camps_total, camps_remaining, remaining, camp_power_g1, camp_power_g20
     FROM faction_lairs WHERE destroyed_at IS NULL FOR UPDATE`,
  );
  const rows = res.rows as LairAnchorRow[];
  const anchors = await serverAnchorPowers(client);
  const next = factionLairAnchorPower(anchors.r20, anchors.r3);
  let updated = 0;
  for (const row of rows) {
    const campNo = factionLairCampNo(row.camps_total || FACTION_LAIR_CAMPS, row.camps_remaining);
    const oldPower = factionLairCampPowerAt(row.camp_power_g1, row.camp_power_g20, campNo);
    const newPower = factionLairCampPowerAt(next.g1, next.g20, campNo);
    const remaining = newPower === oldPower ? row.remaining : rescaledLairRemaining(row.remaining, oldPower, newPower);
    await client.query(
      `UPDATE faction_lairs SET camp_power_g1 = $2, camp_power_g20 = $3, remaining = $4::jsonb,
              remaining_at = CASE WHEN $4::jsonb IS NULL THEN NULL ELSE remaining_at END
       WHERE key = $1`,
      [row.key, next.g1, next.g20, remaining ? JSON.stringify(remaining) : null],
    );
    updated += 1;
  }
  await client.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING`,
    [FACTION_LAIR_ANCHOR_MIGRATION_KEY, JSON.stringify({ done: true, updated, g1: next.g1, g20: next.g20 })],
  );
  return updated;
}