// 设为主城（v82，AISLG-205）的数据读取：冷却记录、来袭判定与 GET_STATE 的 capitalSwap 视图。
// 写入（对调身份、记冷却）在 API 的 handlers-capital.ts 事务内完成；判定规则在 capital-swap.ts。

import type pg from 'pg';
import { effectiveLevelSql } from './production';
import { settleDurability } from './protection';
import { repairPercent } from './tech';
import { loadTechLevels } from './tech-db';
import { capitalSwapDenial } from './capital-swap';
import type { CapitalSwapBlockCode, CapitalSwapView } from './protocol-city';

/**
 * 有他人玩家的出征正奔向本账号任一城或任一块野地（设为主城的来袭判定，与「有人来袭」预警同一数据源）。
 * 只认掠夺 / 占领两类攻击出征（即会触发 player_attack_warning 的那些），NPC 来袭不算。
 */
export async function loadIncomingAttack(q: pg.Pool | pg.PoolClient, accountId: string): Promise<boolean> {
  const res = await q.query(
    `WITH my_tiles AS MATERIALIZED (
       SELECT x, y FROM world_tiles
       WHERE owner_city_id = ANY(ARRAY(SELECT id FROM cities WHERE account_id = $1))
     )
     SELECT 1 FROM my_tiles t
     JOIN LATERAL (
       SELECT 1 FROM marches m
       WHERE m.status = 'marching' AND m.x = t.x AND m.y = t.y
         AND m.purpose IN ('plunder', 'occupy')
         AND m.account_id <> $1
       LIMIT 1
     ) hit ON true
     LIMIT 1`,
    [accountId],
  );
  return (res.rowCount ?? 0) > 0;
}

/** 供 GET_STATE 复用的城池行（与 loadBranchCitiesWithDurability 同形） */
export interface CapitalSwapCityRow {
  id: string;
  famous_name: string | null;
  durability: number | null;
  durability_settled_at: Date | null;
  truce_until: Date | null;
  government: number;
  fixed: boolean;
}

/** 一次查询同时取齐换主城冷却与来袭状态（GET_STATE 复用已查出的城池 / 科技 / 数据库时钟） */
export async function loadCapitalSwapFlags(
  q: pg.Pool | pg.PoolClient,
  accountId: string,
): Promise<{ until: Date | null; db_now: Date; underAttack: boolean }> {
  const res = await q.query(
    `WITH my_tiles AS MATERIALIZED (
       SELECT x, y FROM world_tiles
       WHERE owner_city_id = ANY(ARRAY(SELECT id FROM cities WHERE account_id = $1))
     )
     SELECT (SELECT until FROM capital_swaps WHERE account_id = $1) AS until,
            EXISTS (
              SELECT 1 FROM my_tiles t
              JOIN LATERAL (
                SELECT 1 FROM marches m
                WHERE m.status = 'marching' AND m.x = t.x AND m.y = t.y
                  AND m.purpose IN ('plunder', 'occupy')
                  AND m.account_id <> $1
                LIMIT 1
              ) hit ON true
            ) AS under_attack,
            now() AS db_now`,
    [accountId],
  );
  const row = res.rows[0] as { until: Date | null; under_attack: boolean; db_now: Date };
  return { until: row.until, db_now: row.db_now, underAttack: row.under_attack === true };
}

/** 由已查出的冷却/来袭/城池/科技组装 capitalSwap 视图（纯函数） */
export function buildCapitalSwapView(
  flags: { until: Date | null; db_now: Date; underAttack: boolean },
  rows: readonly CapitalSwapCityRow[],
  techs: Parameters<typeof repairPercent>[0],
  now: Date = flags.db_now,
): CapitalSwapView {
  const cooldownUntil = flags.until && flags.until.getTime() > now.getTime() ? flags.until : null;
  const blocked: Record<string, CapitalSwapBlockCode> = {};
  // rows[0] 是主城，不参与；分城逐个判定（冷却 / 来袭为账号级，此处传空）
  for (const row of rows.slice(1)) {
    const denial = capitalSwapDenial({
      fixed: row.fixed,
      famous: row.famous_name !== null,
      cooldownUntil: null,
      underAttack: false,
      durability: settleDurability(row.durability, row.durability_settled_at, row.truce_until, now, repairPercent(techs)),
      branchCount: rows.length - 1,
      newMainGovernment: row.government,
      now,
    });
    if (denial && denial.code !== 'CAPITAL_SWAP_COOLDOWN' && denial.code !== 'CAPITAL_SWAP_UNDER_ATTACK') {
      blocked[row.id] = denial.code;
    }
  }
  return {
    cooldownUntil: cooldownUntil ? cooldownUntil.toISOString() : null,
    underAttack: flags.underAttack,
    blocked,
  };
}

/**
 * GET_STATE 的 capitalSwap 视图：冷却截止（仅未结束时给出）、来袭状态，以及逐分城的不可设原因。
 * 逐城原因只含与城本身有关的判定（名城 / 城防未满 / 分城数超新上限），冷却与来袭是账号级的，单独给出。
 */
export async function loadCapitalSwapView(q: pg.Pool | pg.PoolClient, accountId: string): Promise<CapitalSwapView> {
  const flags = await loadCapitalSwapFlags(q, accountId);
  const cityRes = await q.query(
    `SELECT c.id, c.famous_name, c.durability, c.durability_settled_at, c.truce_until,
            COALESCE(${effectiveLevelSql('g.level', "'government'", 'c.famous_name')}, 0)::int AS government,
            EXISTS (SELECT 1 FROM fixed_cities f WHERE f.x = c.x AND f.y = c.y) AS fixed
     FROM cities c LEFT JOIN city_buildings g ON g.city_id = c.id AND g.kind = 'government'
     WHERE c.account_id = $1
     ORDER BY c.created_at, c.id`,
    [accountId],
  );
  const rows = cityRes.rows as CapitalSwapCityRow[];
  const techs = await loadTechLevels(q, accountId);
  return buildCapitalSwapView(flags, rows, techs, flags.db_now);
}
