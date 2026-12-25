// 联盟资源求助捐助处理（v168，AISLG-350）：从 handlers-alliance-help.ts 拆出以保持单文件 ≤ 500 行。
// 事务内锁求助行防超捐，扣捐助城资源、算 5% 损耗、派出真实商队（marches.purpose = 'caravan'），
// 每北京日首捐奖励主城 2,000 金币，写捐助记录、双方个人事件与联盟动态系统消息。

import type pg from 'pg';
import { EventType, type InitiatorRole } from '../../common/src/protocol';
import {
  HELP_FIRST_DONATE_REWARD_GOLD,
  type HelpPushReason,
  type HelpStatus,
} from '../../common/src/protocol-alliance-help';
import {
  checkDonateEligibility,
  helpDonationAfterFee,
} from '../../common/src/alliance-help';
import {
  createHelpCaravan,
  getMainCityGovernment,
  hasDonatedTodayBeijing,
  loadHelpViewById,
  type HelpRequestRow,
} from '../../common/src/alliance-help-db';
import { recordAllianceEvent } from '../../common/src/alliance-db';
import { insertEvent } from '../../common/src/events';
import { isUuid } from './chat-validate';
import type { ConnInfo } from './connections';
import { respondError } from './frames';
import type { HandlerContext } from './handlers';
import { cityDispatchBlockedSeconds } from './stratagem-target';
import { allianceMemberIds, fail, pushCityRefresh, pushHelp, runTx } from './handlers-alliance-help';

interface CityRow {
  id: string;
  name: string;
  gold: string | number;
  food: string | number;
  wood: string | number;
  stone: string | number;
  iron: string | number;
}

async function lockOwnCity(client: pg.PoolClient, accountId: string, cityId?: string): Promise<CityRow | null> {
  const res = await client.query(
    `SELECT id, name, gold, food, wood, stone, iron FROM cities
     WHERE account_id = $1 AND ($2::uuid IS NULL OR id = $2::uuid)
     ORDER BY created_at LIMIT 1 FOR UPDATE`,
    [accountId, cityId ?? null],
  );
  return (res.rows[0] as CityRow | undefined) ?? null;
}

export async function handleAllianceHelpDonate(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const me = conn.accountId as string;
  const role = conn.role as InitiatorRole;
  const requestId = data?.requestId;
  const donateAll = data?.donateAll === true;
  const rawAmount = data?.amount;
  const cityIdArg =
    data?.cityId === undefined || data?.cityId === null
      ? undefined
      : isUuid(data.cityId)
        ? (data.cityId as string)
        : null;
  if (!isUuid(requestId) || cityIdArg === null) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  if (!donateAll && (typeof rawAmount !== 'number' || !Number.isInteger(rawAmount) || rawAmount < 1)) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }

  await runTx(ctx, conn, op, seq, async (client) => {
    const reqRes = await client.query(
      `SELECT * FROM alliance_help_requests WHERE id = $1 FOR UPDATE`,
      [requestId],
    );
    const req = reqRes.rows[0] as HelpRequestRow | undefined;
    if (!req) {
      return fail('HELP_NOT_FOUND');
    }
    const memberRes = await client.query(
      `SELECT alliance_id, joined_at FROM alliance_members WHERE account_id = $1`,
      [me],
    );
    if (!memberRes.rowCount) {
      return fail('ALLIANCE_NOT_IN');
    }
    const donorMember = memberRes.rows[0] as { alliance_id: string; joined_at: Date };
    if (donorMember.alliance_id !== req.alliance_id) {
      return fail('HELP_NOT_FOUND');
    }
    if (req.requester_id === me) {
      return fail('HELP_SELF_DONATE');
    }
    const dbNow = (await client.query(`SELECT now() AS now`)).rows[0].now as Date;

    if (req.status === 'open' && req.expires_at.getTime() <= dbNow.getTime()) {
      return fail('HELP_EXPIRED');
    }
    if (req.status !== 'open') {
      return fail('HELP_INVALID_STATUS', { status: req.status });
    }

    const donorMain = await getMainCityGovernment(client, me);
    const elig = checkDonateEligibility(donorMain.level, donorMember.joined_at, dbNow);
    if (!elig.eligible) {
      if (elig.reason === 'government') {
        return fail('HELP_GOVERNMENT_TOO_LOW', { required: 6, current: donorMain.level });
      }
      return fail('HELP_JOIN_TIME_TOO_SHORT', {
        requiredHours: 24,
        eligibleAt: elig.joinEligibleAt?.toISOString() ?? null,
        retryAfterSeconds: elig.retryAfterSeconds,
      });
    }

    const totalAmount = Number(req.amount);
    const prevReceived = Number(req.received_amount);
    const remaining = Math.max(0, totalAmount - prevReceived);
    if (remaining <= 0) {
      return fail('HELP_INVALID_STATUS', { status: 'completed' });
    }
    const donateAmount = donateAll ? remaining : (rawAmount as number);
    if (donateAmount > remaining) {
      return fail('HELP_AMOUNT_EXCEEDS_REMAINING', { remaining });
    }

    const donorCity = await lockOwnCity(client, me, cityIdArg);
    if (!donorCity) {
      return fail('INVALID_PARAMS');
    }
    const ambushLeft = await cityDispatchBlockedSeconds(client, donorCity.id, dbNow);
    if (ambushLeft !== null) {
      return fail('CITY_AMBUSHED', { retryAfterSeconds: ambushLeft });
    }
    const resource = req.resource as 'food' | 'wood' | 'stone' | 'iron';
    const currentRes = Number(donorCity[resource] ?? 0);
    if (currentRes < donateAmount) {
      return fail('INSUFFICIENT_RESOURCES', { shortfall: { [resource]: donateAmount - currentRes } });
    }

    await client.query(`UPDATE cities SET ${resource} = ${resource} - $2 WHERE id = $1`, [
      donorCity.id,
      donateAmount,
    ]);
    const { delivered, fee } = helpDonationAfterFee(donateAmount);
    const marchId = await createHelpCaravan(
      client,
      me,
      donorCity.id,
      req.target_city_id,
      { [resource]: delivered },
      role,
    );

    const alreadyDonatedToday = await hasDonatedTodayBeijing(client, me);
    const firstDonateRewardGold = alreadyDonatedToday ? 0 : HELP_FIRST_DONATE_REWARD_GOLD;
    if (firstDonateRewardGold > 0 && donorMain.cityId) {
      await client.query(`UPDATE cities SET gold = gold + $2 WHERE id = $1`, [
        donorMain.cityId,
        firstDonateRewardGold,
      ]);
    }

    const newReceived = prevReceived + donateAmount;
    const completed = newReceived >= totalAmount;
    const nextStatus: HelpStatus = completed ? 'completed' : 'open';
    await client.query(
      `UPDATE alliance_help_requests
       SET received_amount = $2,
           status = $3,
           close_reason = CASE WHEN $3 = 'completed' THEN 'completed' ELSE close_reason END,
           closed_at = CASE WHEN $3 = 'completed' THEN $4 ELSE closed_at END
       WHERE id = $1`,
      [requestId, newReceived, nextStatus, dbNow],
    );

    const donIns = await client.query(
      `INSERT INTO alliance_help_donations
         (request_id, alliance_id, donor_id, donor_city_id, recipient_id, target_city_id,
          resource, amount, delivered, fee, march_id, reward_gold, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING id, created_at`,
      [
        requestId,
        req.alliance_id,
        me,
        donorCity.id,
        req.requester_id,
        req.target_city_id,
        resource,
        donateAmount,
        delivered,
        fee,
        marchId,
        firstDonateRewardGold,
        dbNow,
      ],
    );
    const donationId = (donIns.rows[0] as { id: string }).id;
    const donationCreatedAt = (donIns.rows[0] as { created_at: Date }).created_at;

    const namesRes = await client.query(
      `SELECT id, username FROM accounts WHERE id = ANY($1::uuid[])`,
      [[me, req.requester_id]],
    );
    const nameMap = new Map(
      (namesRes.rows as Array<{ id: string; username: string }>).map((r) => [r.id, r.username]),
    );
    const donorUsername = nameMap.get(me) ?? '';
    const recipientUsername = nameMap.get(req.requester_id) ?? '';

    const eventDetail = {
      requestId,
      donationId,
      donor: { accountId: me, username: donorUsername },
      recipient: { accountId: req.requester_id, username: recipientUsername },
      resource,
      amount: donateAmount,
      delivered,
      fee,
      marchId,
      rewardGold: firstDonateRewardGold,
      completed,
    };
    await insertEvent(client, {
      accountId: me,
      cityId: donorCity.id,
      type: EventType.ALLIANCE_HELP_DONATED,
      initiator: role,
      detail: { ...eventDetail, role: 'donate' },
    });
    await insertEvent(client, {
      accountId: req.requester_id,
      cityId: req.target_city_id,
      type: EventType.ALLIANCE_HELP_DONATED,
      initiator: role,
      detail: { ...eventDetail, role: 'receive' },
    });
    await recordAllianceEvent(client, req.alliance_id, 'help_donated', {
      from: me,
      to: req.requester_id,
      resource,
      amount: donateAmount,
      delivered,
    });

    const updatedRequest = await loadHelpViewById(client, requestId);
    const members = await allianceMemberIds(client, req.alliance_id);
    const pushReason: HelpPushReason = completed ? 'completed' : 'donated';

    return {
      ok: true,
      data: {
        request: updatedRequest,
        donation: {
          id: donationId,
          requestId,
          donorId: me,
          donorUsername,
          recipientId: req.requester_id,
          recipientUsername,
          resource,
          amount: donateAmount,
          delivered,
          fee,
          marchId,
          rewardGold: firstDonateRewardGold,
          createdAt: donationCreatedAt.toISOString(),
        },
        firstDonateRewardGold,
        delivered,
        fee,
        marchId,
      },
      after: () => {
        pushHelp(ctx, members, { reason: pushReason, allianceId: req.alliance_id, requestId, status: nextStatus });
        pushCityRefresh(ctx, [me], 'alliance_help_donated');
      },
    };
  });
}
