import { BATTLEFIELD_ENTRY_POPULATION, battlefieldEntryPopulation } from '../../common/src/battlefield';
import { insertEvent } from '../../common/src/events';
import { loadMoveAttackLock } from '../../common/src/move-city-db';
import { EventType, TROOP_KINDS } from '../../common/src/protocol';
import type { ConnInfo } from './connections';
import { respondError } from './frames';
import { broadcastState, readTroops, respondState } from './handlers-battlefield';
import type { HandlerContext } from './handlers';
import { cityDispatchBlockedSeconds } from './stratagem-target';

/** ENTER_BATTLEFIELD（op 122）：开战前从主城带一支部队入场（人口 ≤ 3000，每人一次） */
export async function handleEnterBattlefield(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const accountId = conn.accountId as string;
  const troops = readTroops(data?.troops);
  if (!troops) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const population = battlefieldEntryPopulation(troops);
  if (population > BATTLEFIELD_ENTRY_POPULATION) {
    respondError(ctx.registry, conn, op, seq, 'BATTLEFIELD_POPULATION_LIMIT', {
      limit: BATTLEFIELD_ENTRY_POPULATION,
      current: population,
    });
    return;
  }
  const client = await ctx.pool.connect();
  let camp: 'yuan' | 'cao' = 'yuan';
  try {
    await client.query('BEGIN');
    const eventRes = await client.query(`SELECT * FROM battlefield_events ORDER BY signup_start DESC LIMIT 1`);
    const event = eventRes.rows[0] as { id: string; status: string; start_at: Date } | undefined;
    if (!event || event.status !== 'signup' || Date.now() >= event.start_at.getTime()) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'BATTLEFIELD_ENTRY_CLOSED');
      return;
    }
    const partRes = await client.query(
      `SELECT * FROM battlefield_participants WHERE event_id = $1 AND account_id = $2 FOR UPDATE`,
      [event.id, accountId],
    );
    const participant = partRes.rows[0] as
      | { camp: string; main_city_id: string; entered_at: Date | null }
      | undefined;
    if (!participant) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'BATTLEFIELD_NOT_JOINED');
      return;
    }
    if (participant.entered_at) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'BATTLEFIELD_ALREADY_ENTERED');
      return;
    }
    camp = participant.camp === 'cao' ? 'cao' : 'yuan';
    // 与迁城串行，确保检查出征锁后至扣减驻军前，出发城不会被迁走。
    await client.query(`SELECT id FROM cities WHERE id = $1 FOR UPDATE`, [participant.main_city_id]);
    // v86（AISLG-211）：中了十面埋伏的城不能带部队进剧本战场（与出征 / 商队同一道拦截）
    const ambushNowRes = await client.query(`SELECT now() AS now`);
    const ambushLeft = await cityDispatchBlockedSeconds(client, participant.main_city_id, ambushNowRes.rows[0].now as Date);
    if (ambushLeft !== null) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'CITY_AMBUSHED', { retryAfterSeconds: ambushLeft });
      return;
    }
    // v91（AISLG-220）：指定坐标迁城后 12 小时内，主城不能派兵入场（入场即出征打据点）
    const moveLock = await loadMoveAttackLock(client, participant.main_city_id, ambushNowRes.rows[0].now as Date);
    if (moveLock) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'MOVE_CITY_ATTACK_LOCK', moveLock);
      return;
    }
    // 锁城内驻军并校验兵够不够
    const armyRes = await client.query(`SELECT troop, count FROM city_army WHERE city_id = $1 FOR UPDATE`, [
      participant.main_city_id,
    ]);
    const available = new Map<string, number>();
    for (const row of armyRes.rows as Array<{ troop: string; count: number }>) {
      available.set(row.troop, Number(row.count));
    }
    for (const kind of TROOP_KINDS) {
      const want = troops[kind] ?? 0;
      if (want > (available.get(kind) ?? 0)) {
        await client.query('ROLLBACK');
        respondError(ctx.registry, conn, op, seq, 'INSUFFICIENT_TROOPS', { troop: kind, need: want, have: available.get(kind) ?? 0 });
        return;
      }
    }
    for (const kind of TROOP_KINDS) {
      const want = troops[kind] ?? 0;
      if (want <= 0) {
        continue;
      }
      await client.query(`UPDATE city_army SET count = count - $3, updated_at = now() WHERE city_id = $1 AND troop = $2`, [
        participant.main_city_id,
        kind,
        want,
      ]);
      await client.query(`DELETE FROM city_army WHERE city_id = $1 AND troop = $2 AND count <= 0`, [
        participant.main_city_id,
        kind,
      ]);
    }
    // 出生点在自己大营旁边（大营格留给据点守军）
    const spawn = camp === 'yuan' ? { x: 3, y: 15 } : { x: 26, y: 15 };
    const squad = await client.query(
      `INSERT INTO battlefield_squads
         (event_id, account_id, camp, x, y, origin_x, origin_y, troops, status)
       VALUES ($1, $2, $3, $4, $5, $4, $5, $6::jsonb, 'idle') RETURNING id`,
      [event.id, accountId, camp, spawn.x, spawn.y, JSON.stringify(troops)],
    );
    await client.query(`UPDATE battlefield_participants SET entered_at = now() WHERE event_id = $1 AND account_id = $2`, [
      event.id,
      accountId,
    ]);
    await insertEvent(client, {
      accountId,
      cityId: participant.main_city_id,
      type: EventType.BATTLEFIELD_ENTERED,
      initiator: conn.role,
      detail: { eventId: event.id, camp, troops, population, squadId: squad.rows[0].id },
    });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  await broadcastState(ctx, accountId, 'signup');
  await respondState(ctx, conn, op, seq, accountId);
}
