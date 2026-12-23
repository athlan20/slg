// 联盟集结发车（二段行军：从集合点统一发车，未到位队伍自动折返 + 守方预警）与整体撤回（v167，AISLG-348）。
// 从 handlers-alliance-rally.ts 拆出以控制单文件 ≤ 500 行。

import { EventType, TROOP_KINDS, type InitiatorRole, type TroopKind } from '../../common/src/protocol';
import { getMembership, hostileAllianceFor } from '../../common/src/alliance-db';
import { isRallyManager, mergeRallyTroops } from '../../common/src/alliance-rally';
import { checkRallyTarget } from '../../common/src/alliance-rally-target';
import {
  advanceArrivedRallyMembers,
  computeTravelBetween,
  loadRallyMembers,
  loadRallyViewById,
  lockRally,
  recallRallyTx,
  releaseRallyMember,
} from '../../common/src/alliance-rally-db';
import { loadBuildingLevels } from '../../common/src/production';
import { insertEvent } from '../../common/src/events';
import { buildWarningIntel, breakNewbieProtection, pushAttackWarning } from './pvp';
import type { ConnInfo } from './connections';
import { respondError } from './frames';
import type { HandlerContext } from './handlers';
import { isUuid } from './chat-validate';
import {
  allianceMemberIds,
  fail,
  pushCityRefresh,
  pushMarchRefresh,
  pushRally,
  runTx,
} from './handlers-alliance-rally-helpers';

export async function handleRallyLaunch(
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

    // 发射前顺带推进已到点的在途队伍
    await advanceArrivedRallyMembers(client, rallyId, now);
    const membersRows = await loadRallyMembers(client, rallyId);
    if (membersRows.length === 0) return fail('RALLY_EMPTY');

    const arrived = membersRows.filter((m) => m.status === 'arrived');
    const inTransit = membersRows.filter((m) => m.status === 'marching_to_rally');
    if (arrived.length === 0) {
      return fail('RALLY_NO_ARRIVED_MEMBERS', { inTransitCount: inTransit.length });
    }

    const creatorMember = arrived.find((m) => m.account_id === rally.creator_id);
    let occupyGov = 1;
    if (creatorMember) {
      occupyGov = (await loadBuildingLevels(client, creatorMember.from_city_id)).government;
    } else if (rally.rally_city_id) {
      occupyGov = (await loadBuildingLevels(client, rally.rally_city_id)).government;
    } else {
      const mainRes = await client.query(`SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1`, [rally.creator_id]);
      if (mainRes.rowCount) {
        occupyGov = (await loadBuildingLevels(client, (mainRes.rows[0] as { id: string }).id)).government;
      }
    }
    const check = await checkRallyTarget(client, {
      actorAccountId: me,
      creatorAccountId: rally.creator_id,
      occupyFromGovernment: occupyGov,
      x: rally.x,
      y: rally.y,
      task: rally.task,
      now,
      checkSelfTruce: true,
    });
    if (!check.ok) return fail(check.code, check.data);

    // 方案 A：允许提前发车，尚未到达集合点的队伍自动移出并按已走时长原地折返
    const returnedAccounts: string[] = [];
    for (const m of inTransit) {
      const returnMarchId = await releaseRallyMember(client, rally, m, now);
      returnedAccounts.push(m.account_id);
      await insertEvent(client, {
        accountId: m.account_id,
        cityId: m.from_city_id,
        buildId: rallyId,
        type: EventType.MARCH_COMPLETED,
        initiator: (m.initiator === 'agent' ? 'agent' : 'player') as InitiatorRole,
        detail: {
          x: rally.rally_x,
          y: rally.rally_y,
          purpose: rally.task,
          rallyId,
          outcome: 'aborted',
          cause: 'rally_launched_early',
          troops: m.troops,
          returning: returnMarchId,
        },
      });
    }

    // 合并所有已到位队伍，按集合点 → 目标、最慢兵种速度与发起人行军科技统一计算 arriveAt
    const mergedArrived = mergeRallyTroops(
      arrived.map((m) => ({ id: m.id, accountId: m.account_id, fromCityId: m.from_city_id, troops: m.troops })),
    );
    const travelSeconds = await computeTravelBetween(
      client,
      rally.creator_id,
      rally.rally_x,
      rally.rally_y,
      rally.x,
      rally.y,
      mergedArrived,
      now,
    );
    const arriveAt = new Date(now.getTime() + Math.max(1, travelSeconds) * 1000);
    await client.query(
      `UPDATE alliance_rallies
       SET status = 'marching', launched_at = $2, arrive_at = $3, target_name = $4,
           target_city_id = $5, target_account_id = $6
       WHERE id = $1`,
      [rallyId, now, arriveAt, check.targetName, check.targetCityId, check.targetAccountId],
    );

    // 发车瞬间向守方与协防方推送来袭预警（进攻方城池为集合点）
    const totalTroops: Partial<Record<TroopKind, number>> = {};
    for (const kind of TROOP_KINDS) {
      if (mergedArrived[kind] > 0) totalTroops[kind] = mergedArrived[kind];
    }
    const warnings: Array<{ accountId: string; detail: Record<string, unknown> }> = [];
    if (check.targetKind === 'player_branch' && check.targetCityId && check.targetAccountId) {
      const alRes = await client.query(`SELECT name FROM alliances WHERE id = $1`, [membership.allianceId]);
      const allianceName = (alRes.rows[0] as { name: string } | undefined)?.name ?? '';
      const cityRes = await client.query(
        `SELECT c.name AS city_name, a.username FROM cities c JOIN accounts a ON a.id = c.account_id WHERE c.id = $1`,
        [check.targetCityId],
      );
      const targetCityRow = cityRes.rows[0] as { city_name: string; username: string } | undefined;
      const creatorRes = await client.query(`SELECT username FROM accounts WHERE id = $1`, [rally.creator_id]);
      const creatorUsername = (creatorRes.rows[0] as { username: string } | undefined)?.username ?? '';
      const intel = await buildWarningIntel(client, check.targetCityId, totalTroops);
      const hostileAlliance = await hostileAllianceFor(client, rally.creator_id, check.targetAccountId);
      const warningDetail: Record<string, unknown> = {
        x: rally.x,
        y: rally.y,
        target: 'city',
        targetCityId: check.targetCityId,
        ...(targetCityRow?.city_name ? { targetCityName: targetCityRow.city_name } : {}),
        terrain: null,
        level: 0,
        ...intel,
        attacker: {
          username: creatorUsername,
          cityId: rally.rally_city_id ?? (arrived[0]?.from_city_id ?? ''),
          cityName: rally.rally_city_name,
        },
        arriveAt: arriveAt.toISOString(),
        marchId: rallyId,
        rally: {
          allianceId: membership.allianceId,
          allianceName,
          memberCount: arrived.length,
        },
        ...(hostileAlliance ? { hostileAlliance } : {}),
      };
      await insertEvent(client, {
        accountId: check.targetAccountId,
        cityId: check.targetCityId,
        buildId: rallyId,
        type: EventType.PLAYER_ATTACK_WARNING,
        initiator: null,
        detail: warningDetail,
      });
      warnings.push({ accountId: check.targetAccountId, detail: warningDetail });
      const assistRes = await client.query(
        `SELECT account_id FROM city_assist WHERE city_id = $1 AND account_id <> $2`,
        [check.targetCityId, check.targetAccountId],
      );
      for (const assist of assistRes.rows as Array<{ account_id: string }>) {
        await insertEvent(client, {
          accountId: assist.account_id,
          cityId: check.targetCityId,
          buildId: rallyId,
          type: EventType.PLAYER_ATTACK_WARNING,
          initiator: null,
          detail: warningDetail,
        });
        warnings.push({ accountId: assist.account_id, detail: warningDetail });
      }
      // 仅实际发车的已到位参战者破除新手保护
      for (const m of arrived) {
        await breakNewbieProtection(
          client,
          m.account_id,
          rally.task === 'occupy' ? 'occupy' : 'plunder',
          { username: targetCityRow?.username ?? '', x: rally.x, y: rally.y },
          (m.initiator === 'agent' ? 'agent' : 'player') as InitiatorRole,
        );
      }
    }

    const view = await loadRallyViewById(client, rallyId, now);
    const allianceMembers = await allianceMemberIds(client, membership.allianceId);
    return {
      ok: true,
      data: { rally: view, returnedCount: inTransit.length },
      after: () => {
        pushRally(ctx, allianceMembers, { reason: 'launched', allianceId: membership.allianceId, rallyId, status: 'marching' });
        if (returnedAccounts.length > 0) {
          pushCityRefresh(ctx, returnedAccounts, 'rally_changed');
          pushMarchRefresh(ctx, returnedAccounts);
        }
        for (const w of warnings) {
          pushAttackWarning(ctx, w.accountId, w.detail);
        }
      },
    };
  });
}

export async function handleRallyRecall(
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
    if (rally.status !== 'marching') return fail('RALLY_INVALID_STATUS');
    const nowRes = await client.query(`SELECT now() AS now`);
    const now = nowRes.rows[0].now as Date;
    const { affectedAccounts } = await recallRallyTx(client, rally, now);
    const members = await allianceMemberIds(client, membership.allianceId);
    return {
      ok: true,
      data: { rallyId, status: 'recalled' },
      after: () => {
        pushRally(ctx, members, { reason: 'recalled', allianceId: membership.allianceId, rallyId, status: 'recalled' });
        pushCityRefresh(ctx, affectedAccounts, 'rally_changed');
        pushMarchRefresh(ctx, affectedAccounts);
      },
    };
  });
}
