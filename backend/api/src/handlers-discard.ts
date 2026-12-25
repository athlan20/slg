// 放弃分城（v57，AISLG-153）：分城转回 NPC 城池的唯一入口，规则对齐旧游戏 discardCity：
// - 主城不可放弃；该城或其名下野地正有行军在途、有 NPC 来袭未结、名下野地仍有驻军时拒绝；
//   该城仍有部队在外（行军 / 返程 / 运输 / 侦察）时拒绝；
// - 城内资源、驻军、建筑与建造 / 征兵 / 研究队列随城作废（不返还）；城守武将解除任命，武将本身保留；
// - 名下野地转为无主；地块回到同级 NPC 城池（名城恢复为未攻破的名城）；
// - 原账号的占回冷却 = 放弃时的官府等级 天（按时间缩放），冷却内不能再占回该地块（checkOccupyNpcCity）。
// 锁序：先锁城池行（lockCitySnapshot），再锁地块行；与出征 / 到达结算的加锁顺序一致。

import pg from 'pg';
import { EventType, Op, type ErrorCode, type InitiatorRole } from '../../common/src/protocol';
import { insertEvent } from '../../common/src/events';
import { refreshLuoyangHolder } from '../../common/src/luoyang-db';
import { loadBuildingLevels } from '../../common/src/production';
import { discardCooldownUntil } from '../../common/src/branch-city-db';
import { moveNpcLevelOf } from '../../common/src/move-city';
import { FAMOUS_CITY_LEVEL, famousGarrisons, newFamousState } from '../../common/src/famous-city';
import { npcSnapshot, type NpcCitySnapshot } from '../../common/src/world';
import { loadFixedCityAt, restoreFixedCityNpc } from '../../common/src/fixed-city-db';
import { cityInBattle } from '../../common/src/city-battle';
import { scaledMs } from '../../common/src/time-scale';
import { currentCityId } from './city-scope';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';
import { lockCitySnapshot } from './views';
import { isFixedCityTile } from '../../common/src/city-economy';
import { settleExpansionBeforeOwnershipChange } from '../../common/src/city-economy-settle';
import { returnAssistsForCity } from '../../common/src/city-assist-db';
import { destroyFacilitiesOfCity } from '../../common/src/facility-db';
import { cancelSiegesForCity } from '../../common/src/faction-siege-db';
import { cancelOpenHelpsForCity } from '../../common/src/alliance-help-db';

type DiscardOutcome =
  | { ok: true; cityId: string; x: number; y: number; cooldownUntil: Date; assistProviders: string[] }
  | { ok: false; code: ErrorCode };

export async function handleDiscardCity(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const accountId = conn.accountId as string;
  const role = conn.role as InitiatorRole;
  // 必须显式确认（与 RESET_ACCOUNT 同口径）；cityId 必填，缺省主城不能被放弃
  const cityId = currentCityId();
  if (!cityId || data?.confirm !== true) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const client = await ctx.pool.connect();
  try {
    await client.query('BEGIN');
    const outcome = await discardCityTx(client, accountId, cityId);
    if (!outcome.ok) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, outcome.code);
      return;
    }
    await refreshLuoyangHolder(client);
  await insertEvent(client, {
      accountId,
      cityId: null,
      type: EventType.CITY_DISCARDED,
      initiator: role,
      detail: { cityId, x: outcome.x, y: outcome.y, cooldownUntil: outcome.cooldownUntil.toISOString() },
    });
    await client.query('COMMIT');

    respondOk(ctx.registry, conn, op, seq, {
      cityId,
      x: outcome.x,
      y: outcome.y,
      cooldownUntil: outcome.cooldownUntil.toISOString(),
    });
    ctx.registry.broadcast(
      accountId,
      { op: Op.PUSH_CITY_STATE, push: true, data: { reason: 'city_discarded', cityId } },
      conn,
    );
    for (const provider of new Set(outcome.assistProviders)) {
      ctx.registry.broadcast(provider, {
        op: Op.PUSH_CITY_STATE,
        push: true,
        data: { reason: 'assist_changed', cityId },
      });
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** 事务内的放弃判定与结算（调用方负责 BEGIN / COMMIT / ROLLBACK） */
async function discardCityTx(client: pg.PoolClient, accountId: string, cityId: string): Promise<DiscardOutcome> {
  const snap = await lockCitySnapshot(client, accountId, cityId);
  if (!snap) {
    return { ok: false, code: 'INVALID_PARAMS' };
  }
  const mainRes = await client.query(
    `SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1`,
    [accountId],
  );
  if ((mainRes.rows[0] as { id: string } | undefined)?.id === cityId) {
    return { ok: false, code: 'DISCARD_MAIN_CITY' };
  }

  // AISLG-317：放弃本季固定城会减轻账号的非粮 / 人口折扣。在地块加锁前先把其余固定分城
  // 结算到此刻（旧折扣覆盖旧区间），否则新折扣会追溯作用到放弃前的旧区间。
  if (await isFixedCityTile(client, snap.x, snap.y)) {
    await settleExpansionBeforeOwnershipChange(client, [accountId]);
  }

  const tileRes = await client.query(
    `SELECT x, y, level FROM world_tiles WHERE kind = 'city' AND owner_city_id = $1 FOR UPDATE`,
    [cityId],
  );
  if (!tileRes.rowCount) {
    return { ok: false, code: 'INTERNAL' };
  }
  const tile = tileRes.rows[0] as { x: number; y: number; level: number };

  // 部队在外：本城发出的行军（含返程、运输、侦察）或参加的活跃集结
  const outside = await client.query(
    `SELECT 1 FROM marches WHERE from_city_id = $1 AND status = 'marching'
     UNION ALL
     SELECT 1 FROM alliance_rally_members m JOIN alliance_rallies r ON r.id = m.rally_id
     WHERE m.from_city_id = $1 AND r.status IN ('gathering', 'marching')
     LIMIT 1`,
    [cityId],
  );
  if (outside.rowCount) {
    return { ok: false, code: 'ARMY_OUTSIDE' };
  }
  // 战斗中：有行军正指向本城或其名下野地，或本城有未结的 NPC 来袭（v84 起与遣散士兵共用同一判定）
  if (await cityInBattle(client, cityId)) {
    return { ok: false, code: 'CITY_IN_BATTLE' };
  }
  // 名下野地驻军须先召回
  const garrisoned = await client.query(
    `SELECT 1 FROM tile_army ta JOIN world_tiles wt ON wt.x = ta.x AND wt.y = ta.y
     WHERE wt.owner_city_id = $1 AND ta.count > 0 LIMIT 1`,
    [cityId],
  );
  if (garrisoned.rowCount) {
    return { ok: false, code: 'WILDERNESS_GARRISONED' };
  }

  const originRes = await client.query(`SELECT origin_level, famous_name FROM cities WHERE id = $1`, [cityId]);
  const origin = originRes.rows[0] as { origin_level: number | null; famous_name: string | null };
  const levels = await loadBuildingLevels(client, cityId);
  const cooldownUntil = await discardCooldownUntil(client, levels.government);

  // 地块回到 NPC 城池：固定城原地恢复为固定 NPC 城（v143，AISLG-316；fixed_cities 行保留，
  // NPC 等级 / fixed 标记按静态配置重建）；旧名城按登记恢复为未攻破的名城（城守阶段守军、
  // 外围满编）；普通城按来源等级。
  const fixed = await loadFixedCityAt(client, tile.x, tile.y);
  if (fixed) {
    await restoreFixedCityNpc(client, tile.x, tile.y);
  } else {
    const level = origin.famous_name ? FAMOUS_CITY_LEVEL : moveNpcLevelOf(origin.origin_level);
    const base = npcSnapshot(level);
    const npc: NpcCitySnapshot = origin.famous_name
      ? { ...base, garrison: famousGarrisons(level).keeper, famous: newFamousState(origin.famous_name, level) }
      : base;
    await client.query(
      `UPDATE world_tiles SET kind = 'npc_city', level = $3, owner_city_id = NULL, npc = $4::jsonb WHERE x = $1 AND y = $2`,
      [tile.x, tile.y, level, JSON.stringify(npc)],
    );
  }
  await client.query(
    `INSERT INTO city_discards (x, y, account_id, until) VALUES ($1, $2, $3, $4)
     ON CONFLICT (x, y) DO UPDATE SET account_id = EXCLUDED.account_id, until = EXCLUDED.until`,
    [tile.x, tile.y, accountId, cooldownUntil],
  );
  // v74（AISLG-194）：放弃的城若有人协防，协防部队先自动遣返原派出方（否则随城级联消失）
  const returned = await returnAssistsForCity(client, cityId, 'city_discarded');
  // v97（AISLG-232）：该城名下野地上的望楼一并毁掉（名下野地转无主；设施行随城级联删除，事件在这里补写）
  await destroyFacilitiesOfCity(client, cityId, 'city_lost');
  // v100（AISLG-240）：城被放弃，正在围攻这座城的势力本次围攻作废（不战斗）
  await cancelSiegesForCity(client, cityId);
  // v168（AISLG-350）：受助城被放弃，取消指向该城的未募满资源求助（已发出商队照常送达）
  await cancelOpenHelpsForCity(client, cityId, 'city_discarded');
  // 名下野地转为无主（owner_city_id 外键 ON DELETE SET NULL），随后删除城池行：
  // 建筑、城内驻军、建造 / 征兵 / 研究队列与城守任命随外键级联清理（资源随城作废）
  await client.query(`DELETE FROM cities WHERE id = $1`, [cityId]);
  return { ok: true, cityId, x: tile.x, y: tile.y, cooldownUntil, assistProviders: returned.map((row) => row.providerAccountId) };
}


