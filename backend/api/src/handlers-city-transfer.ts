// 固定城联盟转让的协议处理（v162，AISLG-343）：
// GET_CITY_TRANSFERS（163）：玩家与 Agent 通用（查询前惰性过期）；
// CITY_TRANSFER_CREATE（164）/ CANCEL（165）/ RESPOND（166）：仅限玩家连接。

import { Op } from '../../common/src/protocol';
import {
  cancelCityTransferTx,
  createCityTransferTx,
  loadCityTransfersForAccount,
  respondCityTransferTx,
} from '../../common/src/city-transfer-db';
import type { PushCityTransferData } from '../../common/src/protocol-city-transfer';
import { NOTIFY_CHANNEL } from '../../common/src/db';
import { isUuid } from './chat-validate';
import type { ConnInfo } from './connections';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';

export const CITY_TRANSFER_OPS: ReadonlySet<number> = new Set<number>([
  Op.GET_CITY_TRANSFERS,
  Op.CITY_TRANSFER_CREATE,
  Op.CITY_TRANSFER_CANCEL,
  Op.CITY_TRANSFER_RESPOND,
]);

function pushTransfer(ctx: HandlerContext, accountIds: readonly string[], data: PushCityTransferData): void {
  for (const id of new Set(accountIds)) {
    ctx.registry.broadcast(id, { op: Op.PUSH_CITY_TRANSFER, push: true, data: { ...data } });
  }
}

export async function handleCityTransferOp(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  if (op === Op.GET_CITY_TRANSFERS) {
    await handleGetCityTransfers(ctx, conn, op, seq);
    return;
  }
  if (conn.role !== 'player') {
    respondError(ctx.registry, conn, op, seq, 'AGENT_FORBIDDEN');
    return;
  }
  switch (op) {
    case Op.CITY_TRANSFER_CREATE:
      await handleCityTransferCreate(ctx, conn, op, seq, data);
      return;
    case Op.CITY_TRANSFER_CANCEL:
      await handleCityTransferCancel(ctx, conn, op, seq, data);
      return;
    case Op.CITY_TRANSFER_RESPOND:
      await handleCityTransferRespond(ctx, conn, op, seq, data);
      return;
    default:
      respondError(ctx.registry, conn, op, seq, 'UNKNOWN_OP');
  }
}

async function handleGetCityTransfers(ctx: HandlerContext, conn: ConnInfo, op: number, seq: number | undefined): Promise<void> {
  const accountId = conn.accountId as string;
  const result = await loadCityTransfersForAccount(ctx.pool, accountId);
  respondOk(ctx.registry, conn, op, seq, result as unknown as Record<string, unknown>);
}

async function handleCityTransferCreate(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const accountId = conn.accountId as string;
  const cityId = data?.cityId;
  const toAccountId = data?.toAccountId;
  if (!isUuid(cityId) || !isUuid(toAccountId)) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const client = await ctx.pool.connect();
  try {
    await client.query('BEGIN');
    const out = await createCityTransferTx(client, accountId, cityId, toAccountId);
    if (!out.ok) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, out.denial.code, out.denial.data);
      return;
    }
    await client.query('COMMIT');
    respondOk(ctx.registry, conn, op, seq, { transfer: out.transfer });
    pushTransfer(ctx, [accountId, toAccountId], {
      reason: 'created',
      transferId: out.transfer.id,
      cityId: out.transfer.cityId,
      status: 'pending',
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    const pgErr = err as { code?: string; constraint?: string };
    if (pgErr.code === '23505' && pgErr.constraint === 'idx_city_transfers_pending_city') {
      respondError(ctx.registry, conn, op, seq, 'TRANSFER_EXISTS');
      return;
    }
    throw err;
  } finally {
    client.release();
  }
}

async function handleCityTransferCancel(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const accountId = conn.accountId as string;
  const transferId = data?.transferId;
  if (!isUuid(transferId)) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const client = await ctx.pool.connect();
  try {
    await client.query('BEGIN');
    const out = await cancelCityTransferTx(client, accountId, transferId);
    if (!out.ok) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, out.denial.code, out.denial.data);
      return;
    }
    await client.query('COMMIT');
    respondOk(ctx.registry, conn, op, seq, { transferId, status: 'cancelled' });
    pushTransfer(ctx, [out.transfer.from_account_id, out.transfer.to_account_id], {
      reason: 'cancelled',
      transferId,
      cityId: out.transfer.city_id,
      status: 'cancelled',
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function handleCityTransferRespond(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const accountId = conn.accountId as string;
  const transferId = data?.transferId;
  const accept = data?.accept;
  if (!isUuid(transferId) || typeof accept !== 'boolean') {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const client = await ctx.pool.connect();
  try {
    await client.query('BEGIN');
    const out = await respondCityTransferTx(client, accountId, transferId, accept);
    if (!out.ok) {
      // 过期状态需要提交持久化；其余业务拒绝回滚事务
      if (out.expiredNotify) {
        await client.query('COMMIT');
        respondError(ctx.registry, conn, op, seq, out.denial.code, out.denial.data);
        pushTransfer(ctx, [out.expiredNotify.fromAccountId, out.expiredNotify.toAccountId], {
          reason: 'expired',
          transferId: out.expiredNotify.transferId,
          cityId: out.expiredNotify.cityId,
          status: 'expired',
        });
      } else {
        await client.query('ROLLBACK');
        respondError(ctx.registry, conn, op, seq, out.denial.code, out.denial.data);
      }
      return;
    }
    await client.query('COMMIT');
    if (!out.accepted) {
      respondOk(ctx.registry, conn, op, seq, { transferId, status: 'rejected' });
      pushTransfer(ctx, [out.transfer.from_account_id, out.transfer.to_account_id], {
        reason: 'rejected',
        transferId,
        cityId: out.transfer.city_id,
        status: 'rejected',
      });
      return;
    }
    const { result } = out;
    respondOk(ctx.registry, conn, op, seq, {
      transferId,
      status: 'completed',
      cityId: result.cityId,
      cooldownUntil: result.cooldownUntil.toISOString(),
    });
    pushTransfer(ctx, [result.fromAccountId, result.toAccountId], {
      reason: 'completed',
      transferId,
      cityId: result.cityId,
      status: 'completed',
    });
    for (const accId of [result.fromAccountId, result.toAccountId]) {
      ctx.registry.broadcast(accId, {
        op: Op.PUSH_CITY_STATE,
        push: true,
        data: { reason: 'city_transferred', cityId: result.cityId },
      });
    }
    for (const provider of new Set(result.assistProviders)) {
      ctx.registry.broadcast(provider, {
        op: Op.PUSH_CITY_STATE,
        push: true,
        data: { reason: 'assist_changed', cityId: result.cityId },
      });
    }
    for (const notify of result.notifies) {
      await ctx.pool.query(`SELECT pg_notify($1, $2)`, [NOTIFY_CHANNEL, JSON.stringify(notify)]).catch(() => undefined);
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
