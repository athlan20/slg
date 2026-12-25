// 联盟资源求助与捐助协议处理（v168，AISLG-350），玩家与 Agent 通用。
// op 175 GET_ALLIANCE_HELPS / 176 ALLIANCE_HELP_REQUEST / 177 ALLIANCE_HELP_CANCEL / 178 ALLIANCE_HELP_DONATE。
// 捐助逻辑拆至 handlers-alliance-help-donate.ts 以保持单文件 ≤ 500 行。

import type pg from 'pg';
import { Op, type ErrorCode } from '../../common/src/protocol';
import type { HelpPushReason, HelpStatus } from '../../common/src/protocol-alliance-help';
import {
  helpCooldownUntil,
  helpExpiresAt,
  helpLimitsForGovernment,
  isHelpResource,
  nextBeijingDayStartUtc,
  validateHelpRequestAmount,
} from '../../common/src/alliance-help';
import {
  buildAllianceHelpsView,
  getHelpDailyReceived,
  getLastHelpCreatedAt,
  getMainCityGovernment,
  loadHelpViewById,
  type HelpRequestRow,
} from '../../common/src/alliance-help-db';
import { isUuid } from './chat-validate';
import type { ConnInfo } from './connections';
import { readString, respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import { handleAllianceHelpDonate } from './handlers-alliance-help-donate';

export const ALLIANCE_HELP_OPS: ReadonlySet<number> = new Set<number>([
  Op.GET_ALLIANCE_HELPS,
  Op.ALLIANCE_HELP_REQUEST,
  Op.ALLIANCE_HELP_CANCEL,
  Op.ALLIANCE_HELP_DONATE,
]);

export type Outcome =
  | { ok: true; data: Record<string, unknown>; after?: () => void }
  | { ok: false; code: ErrorCode; data?: Record<string, unknown> };

export const fail = (code: ErrorCode, data?: Record<string, unknown>): Outcome => ({ ok: false, code, data });

export async function allianceMemberIds(q: pg.Pool | pg.PoolClient, allianceId: string): Promise<string[]> {
  const res = await q.query(`SELECT account_id FROM alliance_members WHERE alliance_id = $1`, [allianceId]);
  return (res.rows as Array<{ account_id: string }>).map((r) => r.account_id);
}

export function pushHelp(
  ctx: HandlerContext,
  accountIds: readonly string[],
  data: { reason: HelpPushReason; allianceId: string; requestId: string; status: HelpStatus },
): void {
  for (const id of new Set(accountIds)) {
    ctx.registry.broadcast(id, { op: Op.PUSH_ALLIANCE_HELP, push: true, data: { ...data } });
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
    if (pgErr.code === '23505' && pgErr.constraint === 'idx_alliance_help_requests_one_open') {
      outcome = fail('HELP_REQUEST_EXISTS');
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

export async function handleAllianceHelpOp(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  switch (op) {
    case Op.GET_ALLIANCE_HELPS: {
      const me = conn.accountId as string;
      const view = await buildAllianceHelpsView(ctx.pool, me, new Date());
      respondOk(ctx.registry, conn, op, seq, { ...view });
      return;
    }
    case Op.ALLIANCE_HELP_REQUEST:
      await handleRequest(ctx, conn, op, seq, data);
      return;
    case Op.ALLIANCE_HELP_CANCEL:
      await handleCancel(ctx, conn, op, seq, data);
      return;
    case Op.ALLIANCE_HELP_DONATE:
      await handleAllianceHelpDonate(ctx, conn, op, seq, data);
      return;
    default:
      respondError(ctx.registry, conn, op, seq, 'UNKNOWN_OP');
  }
}

async function handleRequest(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const me = conn.accountId as string;
  const resource = readString(data, 'resource');
  if (!isHelpResource(resource)) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const cityIdArg =
    data?.cityId === undefined || data?.cityId === null
      ? undefined
      : isUuid(data.cityId)
        ? (data.cityId as string)
        : null;
  if (cityIdArg === null) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const rawAmount = data?.amount;

  await runTx(ctx, conn, op, seq, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1 || ':alliance_help'))`, [me]);
    const memberRes = await client.query(
      `SELECT alliance_id FROM alliance_members WHERE account_id = $1`,
      [me],
    );
    if (!memberRes.rowCount) {
      return fail('ALLIANCE_NOT_IN');
    }
    const allianceId = (memberRes.rows[0] as { alliance_id: string }).alliance_id;
    const dbNow = (await client.query(`SELECT now() AS now`)).rows[0].now as Date;

    await client.query(
      `UPDATE alliance_help_requests
       SET status = 'expired', close_reason = 'expired', closed_at = $2
       WHERE requester_id = $1 AND status = 'open' AND expires_at <= $2`,
      [me, dbNow],
    );

    const openRes = await client.query(
      `SELECT id FROM alliance_help_requests WHERE requester_id = $1 AND status = 'open' LIMIT 1`,
      [me],
    );
    if (openRes.rowCount) {
      return fail('HELP_REQUEST_EXISTS');
    }

    const lastCreatedAt = await getLastHelpCreatedAt(client, me);
    const cdUntil = helpCooldownUntil(lastCreatedAt, dbNow);
    if (cdUntil) {
      return fail('HELP_COOLDOWN', {
        until: cdUntil.toISOString(),
        retryAfterSeconds: Math.max(1, Math.ceil((cdUntil.getTime() - dbNow.getTime()) / 1000)),
      });
    }

    const mainCity = await getMainCityGovernment(client, me);
    const { singleLimit, dailyLimit } = helpLimitsForGovernment(mainCity.level);
    const dailyReceived = await getHelpDailyReceived(client, me);
    const dailyRemaining = Math.max(0, dailyLimit - dailyReceived);
    const checked = validateHelpRequestAmount(rawAmount, singleLimit, dailyRemaining);
    if (!checked.ok) {
      return fail(checked.code, checked.limit !== undefined ? { limit: checked.limit } : undefined);
    }

    const targetCityRes = await client.query(
      `SELECT id FROM cities WHERE account_id = $1 AND ($2::uuid IS NULL OR id = $2::uuid) ORDER BY created_at LIMIT 1`,
      [me, cityIdArg ?? null],
    );
    if (!targetCityRes.rowCount) {
      return fail('INVALID_PARAMS');
    }
    const targetCityId = (targetCityRes.rows[0] as { id: string }).id;
    const expiresAt = helpExpiresAt(dbNow);
    const ins = await client.query(
      `INSERT INTO alliance_help_requests (alliance_id, requester_id, target_city_id, resource, amount, status, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'open', $6, $7)
       RETURNING id`,
      [allianceId, me, targetCityId, resource, checked.amount, dbNow, expiresAt],
    );
    const requestId = (ins.rows[0] as { id: string }).id;
    const request = await loadHelpViewById(client, requestId);
    const members = await allianceMemberIds(client, allianceId);
    const newCd = helpCooldownUntil(dbNow, dbNow);
    return {
      ok: true,
      data: {
        request,
        quota: {
          government: mainCity.level,
          singleLimit,
          dailyLimit,
          dailyReceived,
          dailyRemaining,
          dayResetAt: nextBeijingDayStartUtc(dbNow).toISOString(),
          cooldownUntil: newCd ? newCd.toISOString() : null,
          cooldownRemainingSeconds: newCd ? Math.max(1, Math.ceil((newCd.getTime() - dbNow.getTime()) / 1000)) : 0,
          hasOpenRequest: true,
        },
      },
      after: () => pushHelp(ctx, members, { reason: 'requested', allianceId, requestId, status: 'open' }),
    };
  });
}

async function handleCancel(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const me = conn.accountId as string;
  const requestId = data?.requestId;
  if (!isUuid(requestId)) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  await runTx(ctx, conn, op, seq, async (client) => {
    const res = await client.query(
      `SELECT * FROM alliance_help_requests WHERE id = $1 FOR UPDATE`,
      [requestId],
    );
    const row = res.rows[0] as HelpRequestRow | undefined;
    if (!row || row.requester_id !== me) {
      return fail('HELP_NOT_FOUND');
    }
    if (row.status !== 'open') {
      return fail('HELP_INVALID_STATUS', { status: row.status });
    }
    await client.query(
      `UPDATE alliance_help_requests
       SET status = 'cancelled', close_reason = 'cancelled_by_user', closed_at = now()
       WHERE id = $1`,
      [requestId],
    );
    const members = await allianceMemberIds(client, row.alliance_id);
    return {
      ok: true,
      data: { requestId, status: 'cancelled' },
      after: () =>
        pushHelp(ctx, members, {
          reason: 'cancelled',
          allianceId: row.alliance_id,
          requestId,
          status: 'cancelled',
        }),
    };
  });
}
