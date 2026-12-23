// 攻城结算的取数 / 事件小工具（v111，AISLG-259 从 pvp-conquer.ts 拆出以控制单文件行数）：
// 城守经验、城池命名、扑空返程。只被 pvp-conquer 使用，放这里是为了让到达结算本体留在 500 行内。

import type pg from 'pg';
import { EventType, type Resources, type TroopKind } from '../../common/src/protocol';
import { insertEvent } from '../../common/src/events';
import { grantHeroExp } from '../../common/src/hero-db';
import { armyCarryCapacity } from '../../common/src/troops';
import { carryingPercent, type TechLevels } from '../../common/src/tech';
import { loadByCarry } from '../../common/src/plunder';
import { emptyResources } from '../../common/src/loot-cap';
import { famousWarehousePercent } from '../../common/src/famous-effects';
import { lootFirePercentOf } from '../../common/src/stratagem-db';
import { pvpConquestPartialPlunderPool } from '../../common/src/protection';
import {
  completeMarchEvent,
  createReturnMarch,
  markMarchArrived,
  type MarchRow,
  type TileNotify,
} from './tick-shared';

/** 城守经验（守城战同口径；升级事件 + 推送载荷） */
export async function grantGuardExp(
  client: pg.PoolClient,
  accountId: string,
  cityId: string,
  heroId: string,
  heroName: string,
  gained: number,
): Promise<{ gained: number; level: number; leveledTo: number | null }> {
  const exp = await grantHeroExp(client, heroId, gained);
  if (exp?.leveledTo) {
    await insertEvent(client, {
      accountId, cityId, buildId: heroId,
      type: EventType.HERO_LEVEL_UP, initiator: null,
      detail: { heroId, heroName, level: exp.leveledTo },
    });
  }
  return { gained, level: exp?.level ?? 0, leveledTo: exp?.leveledTo ?? null };
}

/** 城池命名（攻守双方战报 / 事件用） */
export async function loadNaming(
  client: pg.PoolClient,
  cityId: string,
): Promise<{ accountId: string; username: string; cityName: string } | null> {
  const res = await client.query(
    `SELECT c.account_id, a.username, c.name AS city_name FROM cities c JOIN accounts a ON a.id = c.account_id WHERE c.id = $1`,
    [cityId],
  );
  if (!res.rowCount) {
    return null;
  }
  const row = res.rows[0] as { account_id: string; username: string; city_name: string };
  return { accountId: row.account_id, username: row.username, cityName: row.city_name };
}

/** 目标局面已变 / 受保护：不战斗，部队扑空原路返程并记录原因 */
export async function abortConquest(
  client: pg.PoolClient,
  march: MarchRow,
  troops: Partial<Record<TroopKind, number>>,
  settled: { row: { x: number | null; y: number | null } | null },
  notifies: TileNotify[],
  cause: string,
  until: Date | null,
): Promise<void> {
  await markMarchArrived(client, march.id);
  const returning = await createReturnMarch(client, march, troops, settled, march.initiator);
  await completeMarchEvent(client, march, 'aborted', {
    troops,
    returning,
    cause,
    ...(until ? { until: until.toISOString() } : {}),
  });
  notifies.push({ reason: 'march_resolved', accountId: march.account_id, marchId: march.id });
}

/** 所有参战者的战报保留本次结算写入的保护截止，与城池和事件共用同一时刻。 */
export async function recordConquestProtection(client: pg.PoolClient, reportIds: number[], protectedUntil: string | null): Promise<void> {
  await client.query(
    `UPDATE battle_reports SET detail = detail || $2::jsonb WHERE id = ANY($1::bigint[])`,
    [reportIds, JSON.stringify({ protectedUntil })],
  );
}

/** 未换主阶段性掠夺（v163，AISLG-346）：计算掠夺明细（普通 PvP 掠夺池 × 0.5，再按幸存负重装填）。 */
export async function computeConquestPartialLoot(
  client: pg.PoolClient,
  args: {
    cityId: string;
    resources: Resources;
    warehouseLevel: number;
    famousName: string | null;
    attackerGovernment: number;
    defenderGovernment: number;
    attackerTechs: TechLevels;
    survivors: Partial<Record<TroopKind, number>>;
    hasOriginCity: boolean;
    now: Date;
  },
): Promise<{ carry: number; loot: Resources; hasLoot: boolean }> {
  const carry = armyCarryCapacity(args.survivors, carryingPercent(args.attackerTechs));
  if (!args.hasOriginCity) {
    return { carry, loot: emptyResources(), hasLoot: false };
  }
  const lootFire = await lootFirePercentOf(client, args.cityId, args.now);
  const pool = pvpConquestPartialPlunderPool(
    args.resources,
    args.warehouseLevel,
    Math.max(1, args.attackerGovernment),
    Math.max(1, args.defenderGovernment),
    famousWarehousePercent(args.famousName) - lootFire,
  );
  const loot = loadByCarry(carry, pool);
  const hasLoot = loot.gold > 0 || loot.food > 0 || loot.wood > 0 || loot.stone > 0 || loot.iron > 0;
  return { carry, loot, hasLoot };
}

/** 将未换主阶段性掠夺明细写入攻守双方 pvp_conquest 战报（与保护截止同口径）。 */
export async function recordConquestLootReports(client: pg.PoolClient, reportIds: number[], loot: Resources): Promise<void> {
  await client.query(
    `UPDATE battle_reports SET detail = detail || $2::jsonb WHERE id = ANY($1::bigint[])`,
    [reportIds, JSON.stringify({ loot })],
  );
}

/** 未换主结算（v158 / v163）：扣城防、设分档免战（洛阳例外）、扣减 50% 可掠资源、装入返程行军并写战报/事件。 */
export async function settleConquestHold(
  client: pg.PoolClient,
  args: {
    march: MarchRow;
    city: { id: string; account_id: string; gold: number; wood: number; food: number; stone: number; iron: number };
    tile: { x: number; y: number };
    settled: { row: { x: number | null; y: number | null } | null };
    notifies: TileNotify[];
    truceUntil: Date | null;
    before: number;
    damage: number;
    ramBonus: number;
    after: number;
    denial: string | null;
    warehouseLevel: number;
    famousName: string | null;
    attackerGovernment: number;
    defenderGovernment: number;
    attackerTechs: TechLevels;
    survivors: Partial<Record<TroopKind, number>>;
    defenderLosses: Partial<Record<TroopKind, number>>;
    defenderCityName?: string | null;
    rounds: number;
    attackerPower: number;
    defenderPower: number;
    attackerNaming: { username: string; cityName: string } | null;
    attackerReportId: number;
    defenderReportId: number;
    reportIds: number[];
    base: Record<string, unknown>;
    now: Date;
  },
): Promise<void> {
  const { march, city, tile, settled, notifies, truceUntil, before, damage, ramBonus, after, denial, now } = args;
  const { carry, loot, hasLoot } = await computeConquestPartialLoot(client, {
    cityId: city.id,
    resources: {
      gold: Number(city.gold), wood: Number(city.wood), food: Number(city.food),
      stone: Number(city.stone), iron: Number(city.iron),
    },
    warehouseLevel: args.warehouseLevel,
    famousName: args.famousName,
    attackerGovernment: args.attackerGovernment,
    defenderGovernment: args.defenderGovernment,
    attackerTechs: args.attackerTechs,
    survivors: args.survivors,
    hasOriginCity: settled.row !== null,
    now,
  });
  await client.query(
    `UPDATE cities SET durability = $2, durability_settled_at = $3, truce_until = $4,
            gold = gold - $5, wood = wood - $6, food = food - $7, stone = stone - $8, iron = iron - $9
     WHERE id = $1`,
    [city.id, after, now, truceUntil, loot.gold, loot.wood, loot.food, loot.stone, loot.iron],
  );
  const plunderFour = loot.food + loot.wood + loot.stone + loot.iron;
  if (plunderFour > 0) {
    await client.query(`UPDATE accounts SET plunder_total = plunder_total + $2 WHERE id = $1`, [
      march.account_id, plunderFour,
    ]);
  }
  const protectedUntil = truceUntil?.toISOString() ?? null;
  await recordConquestProtection(client, args.reportIds, protectedUntil);
  await recordConquestLootReports(client, [args.attackerReportId, args.defenderReportId], loot);
  const returning = await createReturnMarch(
    client, march, args.survivors, settled, march.initiator, hasLoot ? loot : null,
  );
  await completeMarchEvent(client, march, 'battle_won', {
    ...args.base,
    occupied: false,
    ...(denial ? { denial } : {}),
    loot,
    carry,
    conquest: { before, damage, ramBonus, after, protectedUntil },
    returning,
  });
  await insertEvent(client, {
    accountId: city.account_id,
    cityId: city.id,
    type: EventType.PVP_RAID,
    initiator: null,
    detail: {
      x: tile.x, y: tile.y, target: 'city',
      ...(args.defenderCityName ? { cityName: args.defenderCityName } : {}),
      outcome: 'garrison_lost',
      attacker: { username: args.attackerNaming?.username ?? null, cityId: march.from_city_id, cityName: args.attackerNaming?.cityName ?? null },
      loot,
      conquest: { before, damage, ramBonus, after, protectedUntil },
      losses: args.defenderLosses,
      rounds: args.rounds,
      attackerPower: args.attackerPower,
      defenderPower: args.defenderPower,
      reportId: args.defenderReportId,
    },
  });
  notifies.push({ reason: 'march_resolved', accountId: march.account_id, marchId: march.id });
  notifies.push({ reason: 'tile_changed', accountId: city.account_id, x: tile.x, y: tile.y, tileReason: 'city_durability_hit' });
  notifies.push({ reason: 'tile_changed', accountId: march.account_id, x: tile.x, y: tile.y, tileReason: 'city_durability_hit' });
}
