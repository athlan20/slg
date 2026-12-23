// 联盟集结协议处理（v167，AISLG-348）：二段行军版，玩家与 Agent 通用。
// op 167 GET_ALLIANCE_RALLIES / 168 CREATE / 169 JOIN / 170 LEAVE / 171 KICK / 172 DISBAND / 173 LAUNCH / 174 RECALL。

import { Op, type InitiatorRole } from '../../common/src/protocol';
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
  releaseRallyMember,
  type RallyMemberRow,
} from '../../common/src/alliance-rally-db';
import { loadBuildingLevels } from '../../common/src/production';
import type { ConnInfo } from './connections';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import { isUuid } from './chat-validate';
import {
  allianceMemberIds,
  fail,
  insertRallyMember,
  lockAndDeductMemberTroops,
  parseHeroId,
  parseTroops,
  pushCityRefresh,
  pushMarchRefresh,
  pushRally,
  runTx,
} from './handlers-alliance-rally-helpers';
import { handleRallyLaunch, handleRallyRecall } from './handlers-alliance-rally-launch';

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
  const fromCityIdArg = data?.fromCityId === undefined || data?.fromCityId === null ? undefined : (isUuid(data.fromCityId) ? data.fromCityId : null);
  if (cityId === null || fromCityIdArg === null) {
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

    // 确定集合点城池（fromCityId 优先，其次 cityId，缺省主城；必须属于发起人本账号）
    const rallyCityPick = fromCityIdArg ?? cityId;
    const rcRes = rallyCityPick
      ? await client.query(`SELECT id, name, x, y FROM cities WHERE id = $1 AND account_id = $2`, [rallyCityPick, me])
      : await client.query(`SELECT id, name, x, y FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1`, [me]);
    if (!rcRes.rowCount) return fail('INVALID_PARAMS');
    const rallyCity = rcRes.rows[0] as { id: string; name: string; x: number | null; y: number | null };
    if (rallyCity.x === null || rallyCity.y === null) return fail('INVALID_PARAMS');

    const occupyGov = (await loadBuildingLevels(client, rallyCity.id)).government;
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
        (alliance_id, creator_id, rally_city_id, rally_x, rally_y, rally_city_name, x, y,
         target_kind, target_city_id, target_account_id, target_name, task, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'gathering', $14)
       RETURNING id`,
      [
        membership.allianceId, me, rallyCity.id, rallyCity.x, rallyCity.y, rallyCity.name,
        x, y, check.targetKind, check.targetCityId, check.targetAccountId, check.targetName, task, expiresAt,
      ],
    );
    const rallyId = (ins.rows[0] as { id: string }).id;

    if (troops) {
      const deducted = await lockAndDeductMemberTroops(client, me, cityId ?? rallyCity.id, troops, heroId, now);
      if (!deducted.ok) return fail(deducted.code, deducted.data);
      await insertRallyMember(client, {
        rallyId,
        rallyCityId: rallyCity.id,
        rallyX: rallyCity.x,
        rallyY: rallyCity.y,
        accountId: me,
        fromCityId: deducted.fromCityId,
        fromX: deducted.fromX,
        fromY: deducted.fromY,
        troops,
        heroId: deducted.heroId,
        role,
        now,
      });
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
    if (heroId && rally.creator_id !== me) return fail('RALLY_FORBIDDEN');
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
    await insertRallyMember(client, {
      rallyId,
      rallyCityId: rally.rally_city_id,
      rallyX: rally.rally_x,
      rallyY: rally.rally_y,
      accountId: me,
      fromCityId: deducted.fromCityId,
      fromX: deducted.fromX,
      fromY: deducted.fromY,
      troops,
      heroId: deducted.heroId,
      role,
      now,
    });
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
    const nowRes = await client.query(`SELECT now() AS now`);
    const now = nowRes.rows[0].now as Date;
    const mRes = await client.query(
      `SELECT * FROM alliance_rally_members WHERE rally_id = $1 AND account_id = $2`,
      [rallyId, me],
    );
    if (!mRes.rowCount) return fail('RALLY_NOT_JOINED');
    const returnMarchId = await releaseRallyMember(client, rally, mRes.rows[0] as RallyMemberRow, now);
    const members = await allianceMemberIds(client, membership.allianceId);
    return {
      ok: true,
      data: { rallyId, returning: returnMarchId },
      after: () => {
        pushRally(ctx, members, { reason: 'left', allianceId: membership.allianceId, rallyId, status: 'gathering' });
        pushCityRefresh(ctx, [me], 'rally_changed');
        if (returnMarchId) pushMarchRefresh(ctx, [me]);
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
    const nowRes = await client.query(`SELECT now() AS now`);
    const now = nowRes.rows[0].now as Date;
    const mRes = await client.query(
      `SELECT * FROM alliance_rally_members WHERE rally_id = $1 AND account_id = $2`,
      [rallyId, targetAccountId],
    );
    if (!mRes.rowCount) return fail('RALLY_NOT_JOINED');
    const returnMarchId = await releaseRallyMember(client, rally, mRes.rows[0] as RallyMemberRow, now);
    const members = await allianceMemberIds(client, membership.allianceId);
    return {
      ok: true,
      data: { rallyId, accountId: targetAccountId, returning: returnMarchId },
      after: () => {
        pushRally(ctx, members, { reason: 'kicked', allianceId: membership.allianceId, rallyId, status: 'gathering' });
        pushCityRefresh(ctx, [targetAccountId], 'rally_changed');
        if (returnMarchId) pushMarchRefresh(ctx, [targetAccountId]);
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
    const nowRes = await client.query(`SELECT now() AS now`);
    const now = nowRes.rows[0].now as Date;
    const affected = await disbandRallyTx(client, rally, 'disbanded', now);
    const members = await allianceMemberIds(client, membership.allianceId);
    return {
      ok: true,
      data: { rallyId, status: 'disbanded' },
      after: () => {
        pushRally(ctx, members, { reason: 'disbanded', allianceId: membership.allianceId, rallyId, status: 'disbanded' });
        pushCityRefresh(ctx, affected, 'rally_changed');
        pushMarchRefresh(ctx, affected);
      },
    };
  });
}
