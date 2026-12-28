// 能工巧匠令对建造任务的操作（AISLG-363）：校验目标、扣减剩余施工时间、连续升级逐级顺延，
// 以及加速后立即完工的产量结算 / 建筑等级落库 / 事件 / 队列激活。
// Worker 的到点完成逻辑在 worker/src/queue-tick.ts；这里按同样的完成口径在 API 事务内即时结算，
// 并统一持有 builds 行锁（之后才锁 cities），与取消、Worker 到期完成并发时由行锁串行，
// 只有一方生效，不会重复升级或重复发放收益。

import type pg from 'pg';
import { EventType, type InitiatorRole } from './protocol';
import { insertEvent } from './events';
import {
  planArtisanAcceleration,
  isArtisanOrderKind,
  ARTISAN_ORDER_REDUCE_MS,
} from './artisan-order';
import { upgradeSeconds } from './rules';
import { loadTerritory } from './world-db';
import { activateQueuedBuilds } from './queue-activate';
import { NEWBIE_GOVERNMENT_LEVEL } from './protection';
import {
  loadArmyFoodUsePerHour,
  loadBuildingLevels,
  settleCityProduction,
  type CityProductionRow,
} from './production';

export interface ArtisanBuildRow {
  id: string;
  account_id: string;
  city_id: string;
  kind: string;
  status: string;
  level: number;
  to_level: number | null;
  initiator: string;
  started_at: Date;
  due_at: Date | null;
  completed_at: Date | null;
  cost: Record<string, unknown> | null;
}

export type ArtisanBuildLockResult =
  | { ok: true; row: ArtisanBuildRow }
  | { ok: false; code: 'ARTISAN_ORDER_TARGET_INVALID' | 'ARTISAN_ORDER_TARGET_NOT_ACTIVE'; reason: string };

/**
 * 锁住目标建造行并按能工巧匠令规则校验（调用方事务内）。
 * 锁序：只先锁 builds 行；失败时调用方回滚即可，不扣道具也不消耗每日额度。
 * - buildId 不存在 / 不属于本账号 / cityId 不匹配 / 建筑类型不在四种资源建筑与官府 → TARGET_INVALID
 * - 仅排队、已完成 / 已取消、或已到到期时刻（等 Worker 自然完工）→ TARGET_NOT_ACTIVE
 */
export async function lockArtisanBuild(
  client: pg.PoolClient,
  accountId: string,
  buildId: string,
  cityId: string | null,
  now: Date,
): Promise<ArtisanBuildLockResult> {
  const res = await client.query(
    `SELECT * FROM builds WHERE id = $1 AND account_id = $2 FOR UPDATE`,
    [buildId, accountId],
  );
  if (!res.rowCount) {
    return { ok: false, code: 'ARTISAN_ORDER_TARGET_INVALID', reason: 'not_found' };
  }
  const row = res.rows[0] as ArtisanBuildRow;
  if (cityId !== null && row.city_id !== cityId) {
    return { ok: false, code: 'ARTISAN_ORDER_TARGET_INVALID', reason: 'city_mismatch' };
  }
  if (!isArtisanOrderKind(row.kind)) {
    return { ok: false, code: 'ARTISAN_ORDER_TARGET_INVALID', reason: 'kind' };
  }
  if (row.status !== 'building') {
    return {
      ok: false,
      code: 'ARTISAN_ORDER_TARGET_NOT_ACTIVE',
      reason: row.status === 'queued' ? 'queued' : row.status === 'completed' ? 'completed' : 'cancelled',
    };
  }
  if (!row.due_at || row.due_at.getTime() <= now.getTime()) {
    return { ok: false, code: 'ARTISAN_ORDER_TARGET_NOT_ACTIVE', reason: 'due' };
  }
  return { ok: true, row };
}

export interface ArtisanApplyResult {
  build: ArtisanBuildRow;
  completedLevels: number[];
  activatedBuilds: ArtisanBuildRow[];
  spilloverMs: number;
}

/**
 * 对已锁定的在建条目应用一张能工巧匠令（调用方事务内、已通过 lockArtisanBuild 校验）。
 * 每张减去 30 分钟实际剩余施工时间：
 * - 剩余 > 30 分钟：只把 due_at 前移 30 分钟；
 * - 剩余 ≤ 30 分钟：当前级立即完成（按完成前等级把城池产量结算到当前时刻、写建筑等级与事件），
 *   剩余加速时间顺延到同一建筑的后续连续升级级；连续升级逐级结算，直到加速时间用完或整链完成；
 *   整链完成则写 completed 并激活该城排队条目（沿用现有队列激活规则）；单级 / 新建完成时剩余时间作废，不传给其它建筑。
 */
export async function applyArtisanOrderAcceleration(
  client: pg.PoolClient,
  row: ArtisanBuildRow,
  now: Date,
  initiator: InitiatorRole,
): Promise<ArtisanApplyResult> {
  const dueAt = row.due_at as Date;
  const plan = planArtisanAcceleration(dueAt.getTime() - now.getTime(), ARTISAN_ORDER_REDUCE_MS);
  if (!plan.completes) {
    const nextDue = new Date(now.getTime() + plan.remainingAfterMs);
    const upd = await client.query(
      `UPDATE builds SET due_at = $2 WHERE id = $1 AND status = 'building' RETURNING *`,
      [row.id, nextDue],
    );
    return {
      build: upd.rows[0] as ArtisanBuildRow,
      completedLevels: [],
      activatedBuilds: [],
      spilloverMs: 0,
    };
  }

  // 立即完工路径：先锁城池行（与 Worker 相同锁序 builds → cities），把产量结算到当前时刻。
  const cityRes = await client.query(
    `SELECT id, gold, wood, food, stone, iron, settled_at,
            gold_rem, food_rem, wood_rem, stone_rem, iron_rem, population, population_rem
     FROM cities WHERE id = $1 FOR UPDATE`,
    [row.city_id],
  );
  const cityRow = cityRes.rows[0] as CityProductionRow | undefined;
  if (cityRow) {
    const levels = await loadBuildingLevels(client, row.city_id);
    const territory = await loadTerritory(client, row.city_id);
    const armyFoodUsePerHour = await loadArmyFoodUsePerHour(client, row.city_id);
    const target = now > cityRow.settled_at ? now : cityRow.settled_at;
    await settleCityProduction(client, cityRow, levels, target, territory, armyFoodUsePerHour);
  }

  const chainTarget = row.to_level ?? null;
  let level = row.level;
  let leftover = plan.spilloverMs;
  const completedLevels: number[] = [];
  let status: 'building' | 'completed' = 'building';
  let nextDue: Date | null = null;

  for (;;) {
    const completedLevel = level;
    // 建筑权威等级落库（GREATEST 防乱序完成回退等级；在产量结算之后，与 Worker 一致）
    await client.query(
      `INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, $2, $3)
       ON CONFLICT (city_id, kind)
       DO UPDATE SET level = GREATEST(city_buildings.level, EXCLUDED.level), updated_at = now()`,
      [row.city_id, row.kind, completedLevel],
    );
    // 任一城官府升到阈值 → 新手保护提前结束（与 Worker 到点完成同口径）
    if (row.kind === 'government' && completedLevel >= NEWBIE_GOVERNMENT_LEVEL) {
      const ended = await client.query(
        `UPDATE accounts SET newbie_until = NULL WHERE id = $1 AND newbie_until IS NOT NULL`,
        [row.account_id],
      );
      if (ended.rowCount) {
        await insertEvent(client, {
          accountId: row.account_id,
          cityId: row.city_id,
          type: EventType.NEWBIE_PROTECTION_ENDED,
          initiator,
          detail: { cause: 'government', level: completedLevel },
        });
      }
    }
    await insertEvent(client, {
      accountId: row.account_id,
      cityId: row.city_id,
      buildId: row.id,
      type: EventType.BUILD_COMPLETED,
      initiator,
      detail: { kind: row.kind, level: completedLevel, ...(chainTarget !== null ? { toLevel: chainTarget } : {}) },
    });
    completedLevels.push(completedLevel);

    const chainContinues = chainTarget !== null && completedLevel < chainTarget;
    if (!chainContinues) {
      status = 'completed';
      break;
    }
    // 下一级的目标等级 = 当前刚完成的等级 + 1；时长与 Worker 的连升推进口径一致（upgradeSeconds(已完成等级)）
    const nextLevel = completedLevel + 1;
    const nextMs = upgradeSeconds(completedLevel) * 1000;
    if (leftover >= nextMs) {
      leftover -= nextMs;
      level = nextLevel;
      continue;
    }
    level = nextLevel;
    nextDue = new Date(now.getTime() + (nextMs - leftover));
    leftover = 0;
    status = 'building';
    break;
  }

  const finalDue = status === 'completed' ? now : nextDue;
  const finalCompletedAt = status === 'completed' ? now : null;
  const upd = await client.query(
    `UPDATE builds SET status = $2, level = $3, due_at = $4, completed_at = $5
     WHERE id = $1 AND status = 'building' RETURNING *`,
    [row.id, status, level, finalDue, finalCompletedAt],
  );
  const build = upd.rows[0] as ArtisanBuildRow;

  // 整链 / 单级完成让出在建位：把该城排队下一条激活（沿用 Worker / CANCEL_BUILD 的共用逻辑）
  const activatedBuilds: ArtisanBuildRow[] = [];
  if (status === 'completed') {
    const act = await activateQueuedBuilds<ArtisanBuildRow>(client, row.city_id);
    for (const activated of act) {
      await insertEvent(client, {
        accountId: activated.account_id,
        cityId: activated.city_id,
        buildId: activated.id,
        type: EventType.BUILD_STARTED,
        initiator: activated.initiator as InitiatorRole,
        detail: {
          kind: activated.kind,
          cost: activated.cost ?? {},
          level: activated.level,
          ...(activated.to_level ? { toLevel: activated.to_level } : {}),
          fromQueue: true,
        },
      });
      activatedBuilds.push(activated);
    }
  }

  return { build, completedLevels, activatedBuilds, spilloverMs: plan.spilloverMs };
}
