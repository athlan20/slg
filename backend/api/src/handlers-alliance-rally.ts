// 联盟集结协议处理（v167，AISLG-348）：玩家与 Agent 通用，权限按联盟职位（leader / vice）与状态校验。
// op 167 GET_ALLIANCE_RALLIES / 168 CREATE / 169 JOIN / 170 LEAVE / 171 KICK / 172 DISBAND / 173 LAUNCH / 174 RECALL。

import type pg from 'pg';
import { Op, TROOP_KINDS, type ErrorCode, type InitiatorRole, type TroopKind } from '../../common/src/protocol';
import {
  RALLY_MAX_ACTIVE_PER_ALLIANCE,
  RALLY_MAX_MEMBERS,
  type RallyTask,
} from '../../common/src/protocol-alliance-rally';
import { getMembership, lockAlliance } from '../../common/src/alliance-db';
import { isRallyManager, rallyExpiresAt } from '../../common/src/alliance-rally';
import { checkRallyTarget } from '../../common/src/alliance-rally-target';
import {
  buildMyRalliesView,
  countActiveRallies,
  disbandRallyTx,
  loadRallyViewById,
  lockRally,
  refundRallyMember,
} from '../../common/src/alliance-rally-db';
import { isEmptyArmy } from '../../common/src/battle';
import { cityDispatchBlockedSeconds } from './stratagem-target';
import { canDeployMore } from '../../common/src/building-effects';
import { loadBuildingLevels } from '../../common/src/production';
import { lockCityForMarch } from './march-city-lock';
import { checkHeroMarchable } from './handlers-hero';
import type { ConnInfo } from './connections';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import { isUuid } from './chat-validate';
import { handleRallyLaunch, handleRallyRecall } from './handlers-alliance-rally-launch';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ALLIANCE_RALLY_OPS: ReadonlySet<number> = new Set<number>([
  Op.GET_ALLIANCE_RALLIES,
  Op.ALLIANCE_RALLY_CREATE,
  Op.ALLIANCE_RALLY_JOIN,
  Op.ALLIANCE_RALLY_LEAVE,
  Op.ALLIANCE_RALLY_KICK,
  Op.ALLIANCE_RALLY_DISBAND,
  Op.ALLIANCE_RALLY_LAUNCH,
  Op.ALLIANCE_RALLY_RECALL,
]);

type Outcome =
  | { ok: true; data: Record<string, unknown>; after?: () => void }
  | { ok: false; code: ErrorCode; data?: Record<string, unknown> };

export const fail = (code: ErrorCode, data?: Record<string, unknown>): Outcome => ({ ok: false, code, data });

function parseTroops(raw: unknown): Partial<Record<TroopKind, number>> | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Partial<Record<TroopKind, number>> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(TROOP_KINDS as readonly string[]).includes(key)) return null;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
    out[key as TroopKind] = value;
  }
  return isEmptyArmy(out) ? null : out;
}

function parseHeroId(raw: unknown): string | null | false {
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

export async function handleAllianceRallyOp(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  switch (op) {
    case Op.GET_ALLIANCE_RALLIES: {
      const me = conn.accountId as string;
      const view = await buildMyRalliesView(ctx.pool, me, new Date());
      respondOk(ctx.registry, conn, op, seq, { ...view });
      return;
    }
    case Op.ALLIANCE_RALLY_CREATE:
      await handleCreate(ctx, conn, op, seq, data);
      return;
    case Op.ALLIANCE_RALLY_JOIN:
      await handleJoin(ctx, conn, op, seq, data);
      return;
    case Op.ALLIANCE_RALLY_LEAVE:
      await handleLeave(ctx, conn, op, seq, data);
      return;
    case Op.ALLIANCE_RALLY_KICK:
      await handleKick(ctx, conn, op, seq, data);
      return;
    case Op.ALLIANCE_RALLY_DISBAND:
      await handleDisband(ctx, conn, op, seq, data);
      return;
    case Op.ALLIANCE_RALLY_LAUNCH:
      await handleRallyLaunch(ctx, conn, op, seq, data);
      return;
    case Op.ALLIANCE_RALLY_RECALL:
      await handleRallyRecall(ctx, conn, op, seq, data);
      return;
    default:
      respondError(ctx.registry, conn, op, seq, 'UNKNOWN_OP');
  }
}

async function lockAndDeductMemberTroops(
  client: pg.PoolClient,
  accountId: string,
  cityId: string | undefined,
  troops: Partial<Record<TroopKind, number>>,
  heroId: string | null,
  dbNow: Date,
): Promise<
  | { ok: true; fromCityId: string; fromX: number; fromY: string | number; heroId: string | null }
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

async function handleCreate(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const me = conn.accountId as string;
  const role = conn.role as InitiatorRole;
  const x = data?.x;
  const y = data?.y;
  const task = data?.task;
  if (!Number.isInteger(x) || !Number.isInteger(y) || (task !== 'plunder' && task !== 'occupy')) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const hasTroopsArg = data?.troops !== undefined && data?.troops !== null;
  const troops = hasTroopsArg ? parseTroops(data?.troops) : null;
  if (hasTroopsArg && !troops) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const cityId = data?.cityId === undefined || data?.cityId === null ? undefined : (isUuid(data.cityId) ? data.cityId : null);
  if (cityId === null) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const heroId = parseHeroId(data?.heroId);
  if (heroId === false || (!troops && heroId !== null)) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }

  await runTx(ctx, conn, op, seq, async (client) => {
    const membership = await getMembership(client, me);
    if (!membership) return fail('ALLIANCE_NOT_IN');
    if (!isRallyManager(membership.role)) return fail('RALLY_FORBIDDEN');
    await lockAlliance(client, membership.allianceId);
    const active = await countActiveRallies(client, membership.allianceId);
    if (active >= RALLY_MAX_ACTIVE_PER_ALLIANCE) {
      return fail('RALLY_LIMIT', { limit: RALLY_MAX_ACTIVE_PER_ALLIANCE, current: active });
    }
    const nowRes = await client.query(`SELECT now() AS now`);
    const now = nowRes.rows[0].now as Date;

    let occupyGov = 1;
    if (cityId) {
      occupyGov = (await loadBuildingLevels(client, cityId)).government;
    } else {
      const mainRes = await client.query(`SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1`, [me]);
      if (mainRes.rowCount) {
        occupyGov = (await loadBuildingLevels(client, (mainRes.rows[0] as { id: string }).id)).government;
      }
    }
    const check = await checkRallyTarget(client, {
      actorAccountId: me,
      creatorAccountId: me,
      occupyFromGovernment: occupyGov,
      x: x as number,
      y: y as number,
      task: task as RallyTask,
      now,
      checkSelfTruce: true,
    });
    if (!check.ok) return fail(check.code, check.data);

    const expiresAt = rallyExpiresAt(now);
    const ins = await client.query(
      `INSERT INTO alliance_rallies
        (alliance_id, creator_id, x, y, target_kind, target_city_id, target_account_id, target_name, task, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'gathering', $10)
       RETURNING id`,
      [
        membership.allianceId, me, x, y, check.targetKind,
        check.targetCityId, check.targetAccountId, check.targetName, task, expiresAt,
      ],
    );
    const rallyId = (ins.rows[0] as { id: string }).id;

    if (troops) {
      const deducted = await lockAndDeductMemberTroops(client, me, cityId, troops, heroId, now);
      if (!deducted.ok) return fail(deducted.code, deducted.data);
      await client.query(
        `INSERT INTO alliance_rally_members (rally_id, account_id, from_city_id, from_x, from_y, troops, hero_id, initiator)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
        [rallyId, me, deducted.fromCityId, deducted.fromX, deducted.fromY, JSON.stringify(troops), deducted.heroId, role],
      );
    }

    const rally = await loadRallyViewById(client, rallyId, now);
    const members = await allianceMemberIds(client, membership.allianceId);
    return {
      ok: true,
      data: { rally },
      after: () => {
        pushRally(ctx, members, { reason: 'created', allianceId: membership.allianceId, rallyId, status: 'gathering' });
        if (troops) pushCityRefresh(ctx, [me], 'rally_changed');
      },
    };
  });
}

async function handleJoin(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const me = conn.accountId as string;
  const role = conn.role as InitiatorRole;
  const rallyId = data?.rallyId;
  const troops = parseTroops(data?.troops);
  const cityId = data?.cityId === undefined || data?.cityId === null ? undefined : (isUuid(data.cityId) ? data.cityId : null);
  const heroId = parseHeroId(data?.heroId);
  if (!isUuid(rallyId) || !troops || cityId === null || heroId === false) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }

  await runTx(ctx, conn, op, seq, async (client) => {
    const membership = await getMembership(client, me);
    if (!membership) return fail('ALLIANCE_NOT_IN');
    const rally = await lockRally(client, rallyId);
    if (!rally || rally.alliance_id !== membership.allianceId) return fail('RALLY_NOT_FOUND');
    if (rally.status !== 'gathering') return fail('RALLY_INVALID_STATUS');
    const nowRes = await client.query(`SELECT now() AS now`);
    const now = nowRes.rows[0].now as Date;
    if (rally.expires_at <= now) return fail('RALLY_INVALID_STATUS');
    if (heroId && rally.creator_id !== me) {
      return fail('RALLY_FORBIDDEN');
    }
    const existing = await client.query(
      `SELECT 1 FROM alliance_rally_members WHERE rally_id = $1 AND account_id = $2`,
      [rallyId, me],
    );
    if (existing.rowCount) return fail('RALLY_ALREADY_JOINED');
    const cntRes = await client.query(`SELECT count(*)::int AS n FROM alliance_rally_members WHERE rally_id = $1`, [rallyId]);
    if (Number((cntRes.rows[0] as { n: number }).n) >= RALLY_MAX_MEMBERS) {
      return fail('RALLY_FULL', { limit: RALLY_MAX_MEMBERS });
    }
    const deducted = await lockAndDeductMemberTroops(client, me, cityId, troops, heroId, now);
    if (!deducted.ok) return fail(deducted.code, deducted.data);
    await client.query(
      `INSERT INTO alliance_rally_members (rally_id, account_id, from_city_id, from_x, from_y, troops, hero_id, initiator)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [rallyId, me, deducted.fromCityId, deducted.fromX, deducted.fromY, JSON.stringify(troops), deducted.heroId, role],
    );
    const view = await loadRallyViewById(client, rallyId, now);
    const members = await allianceMemberIds(client, membership.allianceId);
    return {
      ok: true,
      data: { rally: view },
      after: () => {
        pushRally(ctx, members, { reason: 'joined', allianceId: membership.allianceId, rallyId, status: 'gathering' });
        pushCityRefresh(ctx, [me], 'rally_changed');
      },
    };
  });
}

async function handleLeave(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const me = conn.accountId as string;
  const rallyId = data?.rallyId;
  if (!isUuid(rallyId)) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  await runTx(ctx, conn, op, seq, async (client) => {
    const membership = await getMembership(client, me);
    if (!membership) return fail('ALLIANCE_NOT_IN');
    const rally = await lockRally(client, rallyId);
    if (!rally || rally.alliance_id !== membership.allianceId) return fail('RALLY_NOT_FOUND');
    if (rally.status !== 'gathering') return fail('RALLY_INVALID_STATUS');
    const mRes = await client.query(
      `SELECT * FROM alliance_rally_members WHERE rally_id = $1 AND account_id = $2`,
      [rallyId, me],
    );
    if (!mRes.rowCount) return fail('RALLY_NOT_JOINED');
    await refundRallyMember(client, mRes.rows[0] as never);
    const members = await allianceMemberIds(client, membership.allianceId);
    return {
      ok: true,
      data: { rallyId },
      after: () => {
        pushRally(ctx, members, { reason: 'left', allianceId: membership.allianceId, rallyId, status: 'gathering' });
        pushCityRefresh(ctx, [me], 'rally_changed');
      },
    };
  });
}

async function handleKick(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const me = conn.accountId as string;
  const rallyId = data?.rallyId;
  const targetAccountId = data?.accountId;
  if (!isUuid(rallyId) || !isUuid(targetAccountId)) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  await runTx(ctx, conn, op, seq, async (client) => {
    const membership = await getMembership(client, me);
    if (!membership) return fail('ALLIANCE_NOT_IN');
    if (!isRallyManager(membership.role)) return fail('RALLY_FORBIDDEN');
    const rally = await lockRally(client, rallyId);
    if (!rally || rally.alliance_id !== membership.allianceId) return fail('RALLY_NOT_FOUND');
    if (rally.status !== 'gathering') return fail('RALLY_INVALID_STATUS');
    const mRes = await client.query(
      `SELECT * FROM alliance_rally_members WHERE rally_id = $1 AND account_id = $2`,
      [rallyId, targetAccountId],
    );
    if (!mRes.rowCount) return fail('RALLY_NOT_JOINED');
    await refundRallyMember(client, mRes.rows[0] as never);
    const members = await allianceMemberIds(client, membership.allianceId);
    return {
      ok: true,
      data: { rallyId, accountId: targetAccountId },
      after: () => {
        pushRally(ctx, members, { reason: 'kicked', allianceId: membership.allianceId, rallyId, status: 'gathering' });
        pushCityRefresh(ctx, [targetAccountId], 'rally_changed');
      },
    };
  });
}

async function handleDisband(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const me = conn.accountId as string;
  const rallyId = data?.rallyId;
  if (!isUuid(rallyId)) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  await runTx(ctx, conn, op, seq, async (client) => {
    const membership = await getMembership(client, me);
    if (!membership) return fail('ALLIANCE_NOT_IN');
    if (!isRallyManager(membership.role)) return fail('RALLY_FORBIDDEN');
    const rally = await lockRally(client, rallyId);
    if (!rally || rally.alliance_id !== membership.allianceId) return fail('RALLY_NOT_FOUND');
    if (rally.status !== 'gathering') return fail('RALLY_INVALID_STATUS');
    const affected = await disbandRallyTx(client, rally, 'disbanded');
    const members = await allianceMemberIds(client, membership.allianceId);
    return {
      ok: true,
      data: { rallyId, status: 'disbanded' },
      after: () => {
        pushRally(ctx, members, { reason: 'disbanded', allianceId: membership.allianceId, rallyId, status: 'disbanded' });
        pushCityRefresh(ctx, affected, 'rally_changed');
      },
    };
  });
}
