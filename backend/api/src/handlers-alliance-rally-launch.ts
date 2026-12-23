// 联盟集结发车（总攻同步对齐 arriveAt + 守方预警）与整体撤回（v167，AISLG-348）。
// 从 handlers-alliance-rally.ts 拆出以控制单文件 ≤ 500 行。

import { EventType, Op, TROOP_KINDS, type InitiatorRole, type TroopKind } from '../../common/src/protocol';
import { getMembership, hostileAllianceFor } from '../../common/src/alliance-db';
import { isRallyManager, slowestTravelSeconds } from '../../common/src/alliance-rally';
import { checkRallyTarget } from '../../common/src/alliance-rally-target';
import {
  computeMemberTravelSeconds,
  loadRallyMembers,
  loadRallyViewById,
  lockRally,
  recallRallyTx,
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
  pushRally,
  runTx,
} from './handlers-alliance-rally';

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
    const membersRows = await loadRallyMembers(client, rallyId);
    if (membersRows.length === 0) return fail('RALLY_EMPTY');

    const creatorMember = membersRows.find((m) => m.account_id === rally.creator_id);
    let occupyGov = 1;
    if (creatorMember) {
      occupyGov = (await loadBuildingLevels(client, creatorMember.from_city_id)).government;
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

    // 按所有参战队伍最慢一队的行军时长对齐同一个 arriveAt
    const travels: number[] = [];
    const totalTroops: Partial<Record<TroopKind, number>> = {};
    for (const m of membersRows) {
      travels.push(await computeMemberTravelSeconds(client, m, rally.x, rally.y, now));
      for (const kind of TROOP_KINDS) {
        const count = Math.floor(m.troops?.[kind] ?? 0);
        if (count > 0) totalTroops[kind] = (totalTroops[kind] ?? 0) + count;
      }
    }
    const travelSeconds = slowestTravelSeconds(travels) ?? 1;
    const arriveAt = new Date(now.getTime() + travelSeconds * 1000);
    await client.query(
      `UPDATE alliance_rallies
       SET status = 'marching', launched_at = $2, arrive_at = $3, target_name = $4,
           target_city_id = $5, target_account_id = $6
       WHERE id = $1`,
      [rallyId, now, arriveAt, check.targetName, check.targetCityId, check.targetAccountId],
    );

    // 发车瞬间向守方与协防方推送来袭预警（带 rally 标记）
    const warnings: Array<{ accountId: string; detail: Record<string, unknown> }> = [];
    if (check.targetKind === 'player_branch' && check.targetCityId && check.targetAccountId) {
      const alRes = await client.query(`SELECT name FROM alliances WHERE id = $1`, [membership.allianceId]);
      const allianceName = (alRes.rows[0] as { name: string } | undefined)?.name ?? '';
      const cityRes = await client.query(
        `SELECT c.name AS city_name, a.username FROM cities c JOIN accounts a ON a.id = c.account_id WHERE c.id = $1`,
        [check.targetCityId],
      );
      const targetCityRow = cityRes.rows[0] as { city_name: string; username: string } | undefined;
      const lead = creatorMember ?? membersRows[0];
      const leadRes = await client.query(
        `SELECT a.username, c.name AS city_name FROM cities c JOIN accounts a ON a.id = c.account_id WHERE c.id = $1`,
        [lead.from_city_id],
      );
      const leadRow = leadRes.rows[0] as { username: string; city_name: string } | undefined;
      const intel = await buildWarningIntel(client, check.targetCityId, totalTroops);
      const hostileAlliance = await hostileAllianceFor(client, lead.account_id, check.targetAccountId);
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
          username: leadRow?.username ?? '',
          cityId: lead.from_city_id,
          cityName: leadRow?.city_name ?? '',
        },
        arriveAt: arriveAt.toISOString(),
        marchId: rallyId,
        rally: {
          allianceId: membership.allianceId,
          allianceName,
          memberCount: membersRows.length,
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
      // 参战者主动出击他人分城，破除新手保护
      for (const m of membersRows) {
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
      data: { rally: view },
      after: () => {
        pushRally(ctx, allianceMembers, { reason: 'launched', allianceId: membership.allianceId, rallyId, status: 'marching' });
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
        for (const id of new Set(affectedAccounts)) {
          ctx.registry.broadcast(id, { op: Op.PUSH_MARCH_STATE, push: true, data: { reason: 'march_recalled' } });
        }
      },
    };
  });
}
