// 联盟集结协议处理公共工具：参数校验、事务包装、推送通知、锁兵与入队（v167，AISLG-348）。
// 从 handlers-alliance-rally.ts 拆出以控制单文件 ≤ 500 行。

import type pg from 'pg';
import { Op, TROOP_KINDS, type ErrorCode, type InitiatorRole, type TroopKind } from '../../common/src/protocol';
import { computeTravelBetween } from '../../common/src/alliance-rally-db';
import { isEmptyArmy } from '../../common/src/battle';
import { cityDispatchBlockedSeconds } from './stratagem-target';
import { canDeployMore } from '../../common/src/building-effects';
import { lockCityForMarch } from './march-city-lock';
import { checkHeroMarchable } from './handlers-hero';
import type { ConnInfo } from './connections';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Outcome =
  | { ok: true; data: Record<string, unknown>; after?: () => void }
  | { ok: false; code: ErrorCode; data?: Record<string, unknown> };

export const fail = (code: ErrorCode, data?: Record<string, unknown>): Outcome => ({ ok: false, code, data });

export function parseTroops(raw: unknown): Partial<Record<TroopKind, number>> | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Partial<Record<TroopKind, number>> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(TROOP_KINDS as readonly string[]).includes(key)) return null;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
    out[key as TroopKind] = value;
  }
  return isEmptyArmy(out) ? null : out;
}

export function parseHeroId(raw: unknown): string | null | false {
  if (raw === undefined || raw === null) return null;
  return typeof raw === 'string' && UUID_RE.test(raw) ? raw : false;
}

export async function allianceMemberIds(q: pg.Pool | pg.PoolClient, allianceId: string): Promise<string[]> {
  const res = await q.query(`SELECT account_id FROM alliance_members WHERE alliance_id = $1`, [allianceId]);
  return (res.rows as Array<{ account_id: string }>).map((r) => r.account_id);
}

export function pushRally(
  ctx: HandlerContext,
  accountIds: readonly string[],
  data: { reason: string; allianceId: string; rallyId: string; status: string },
): void {
  for (const id of new Set(accountIds)) {
    ctx.registry.broadcast(id, { op: Op.PUSH_ALLIANCE_RALLY, push: true, data: { ...data } });
  }
}

export function pushCityRefresh(ctx: HandlerContext, accountIds: readonly string[], reason: string): void {
  for (const id of new Set(accountIds)) {
    ctx.registry.broadcast(id, { op: Op.PUSH_CITY_STATE, push: true, data: { reason } });
  }
}

export function pushMarchRefresh(ctx: HandlerContext, accountIds: readonly string[], reason = 'march_recalled'): void {
  for (const id of new Set(accountIds)) {
    ctx.registry.broadcast(id, { op: Op.PUSH_MARCH_STATE, push: true, data: { reason } });
  }
}

export async function runTx(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  fn: (client: pg.PoolClient) => Promise<Outcome>,
): Promise<void> {
  const client = await ctx.pool.connect();
  let outcome: Outcome;
  try {
    await client.query('BEGIN');
    outcome = await fn(client);
    await client.query(outcome.ok ? 'COMMIT' : 'ROLLBACK');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    const pgErr = err as { code?: string; constraint?: string };
    if (pgErr.code === '23505' && pgErr.constraint === 'alliance_rally_members_rally_id_account_id_key') {
      outcome = fail('RALLY_ALREADY_JOINED');
    } else {
      throw err;
    }
  } finally {
    client.release();
  }
  if (!outcome.ok) {
    respondError(ctx.registry, conn, op, seq, outcome.code, outcome.data);
    return;
  }
  respondOk(ctx.registry, conn, op, seq, outcome.data);
  outcome.after?.();
}

export async function lockAndDeductMemberTroops(
  client: pg.PoolClient,
  accountId: string,
  cityId: string | undefined,
  troops: Partial<Record<TroopKind, number>>,
  heroId: string | null,
  dbNow: Date,
): Promise<
  | { ok: true; fromCityId: string; fromX: number; fromY: number; heroId: string | null }
  | { ok: false; code: ErrorCode; data?: Record<string, unknown> }
> {
  const snap = await lockCityForMarch(client, accountId, cityId);
  if (!snap || snap.x === null || snap.y === null) {
    return { ok: false, code: 'INVALID_PARAMS' };
  }
  const ambushLeft = await cityDispatchBlockedSeconds(client, snap.cityId, dbNow);
  if (ambushLeft !== null) {
    return { ok: false, code: 'CITY_AMBUSHED', data: { retryAfterSeconds: ambushLeft } };
  }
  if (!canDeployMore(snap.deployCount, snap.levels.parade_ground, snap.levels.government)) {
    return { ok: false, code: 'DEPLOY_LIMIT' };
  }
  if (heroId) {
    const verdict = await checkHeroMarchable(client, accountId, heroId);
    if (!verdict.ok) {
      return { ok: false, code: verdict.code };
    }
  }
  for (const kind of TROOP_KINDS) {
    const want = troops[kind] ?? 0;
    if (want > (snap.army[kind] ?? 0)) {
      return { ok: false, code: 'INSUFFICIENT_TROOPS' };
    }
  }
  for (const [kind, count] of Object.entries(troops)) {
    if ((count ?? 0) > 0) {
      await client.query(
        `UPDATE city_army SET count = count - $3, updated_at = now() WHERE city_id = $1 AND troop = $2`,
        [snap.cityId, kind, count],
      );
      await client.query(`DELETE FROM city_army WHERE city_id = $1 AND troop = $2 AND count <= 0`, [snap.cityId, kind]);
    }
  }
  return { ok: true, fromCityId: snap.cityId, fromX: snap.x, fromY: snap.y, heroId };
}

/** 计算并写入成员第一段状态（集合点本城立即 arrived，否则 marching_to_rally） */
export async function insertRallyMember(
  client: pg.PoolClient,
  args: {
    rallyId: string;
    rallyCityId: string | null;
    rallyX: number;
    rallyY: number;
    accountId: string;
    fromCityId: string;
    fromX: number;
    fromY: number;
    troops: Partial<Record<TroopKind, number>>;
    heroId: string | null;
    role: InitiatorRole;
    now: Date;
  },
): Promise<{ status: 'arrived' | 'marching_to_rally'; gatherArriveAt: Date }> {
  const sameCity = args.rallyCityId !== null && args.fromCityId === args.rallyCityId;
  let status: 'arrived' | 'marching_to_rally' = 'arrived';
  let gatherArriveAt = args.now;
  if (!sameCity) {
    const travel = await computeTravelBetween(
      client,
      args.accountId,
      args.fromX,
      args.fromY,
      args.rallyX,
      args.rallyY,
      args.troops,
      args.now,
    );
    status = 'marching_to_rally';
    gatherArriveAt = new Date(args.now.getTime() + Math.max(1, travel) * 1000);
  }
  await client.query(
    `INSERT INTO alliance_rally_members
       (rally_id, account_id, from_city_id, from_x, from_y, troops, hero_id, initiator, status, gather_started_at, gather_arrive_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11)`,
    [
      args.rallyId, args.accountId, args.fromCityId, args.fromX, args.fromY,
      JSON.stringify(args.troops), args.heroId, args.role, status, args.now, gatherArriveAt,
    ],
  );
  return { status, gatherArriveAt };
}
