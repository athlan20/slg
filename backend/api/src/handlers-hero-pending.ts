// 领取当季待领取名将（v172，AISLG-365）：玩家与 Agent 通用。服务端领取时复核本季 / 账号 / 资格 /
// 名额 / 全服唯一归属，原子发将并核销资格；失败回滚且保留资格。真正发将时才写 hero_granted 事件与全服播报。
import pg from 'pg';
import { Op, EventType, type InitiatorRole } from '../../common/src/protocol';
import { insertEvent } from '../../common/src/events';
import { insertServerBroadcast } from '../../common/src/server-broadcast';
import { famousSourceKey, famousSourceLabel, uniqueFamousHeroDefByName } from '../../common/src/hero';
import { heroCounts, heroView } from '../../common/src/hero-db';
import { claimPendingFamousHero } from '../../common/src/hero-pending-claim';
import { loadPendingClaimViews } from '../../common/src/hero-pending-db';
import type { ClaimPendingHeroResponseData } from '../../common/src/protocol-hero';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';

export async function handleClaimPendingHero(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const heroName = data?.heroName;
  if (typeof heroName !== 'string' || heroName.trim() === '') {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const def = uniqueFamousHeroDefByName(heroName);
  if (!def) {
    respondError(ctx.registry, conn, op, seq, 'HERO_CLAIM_NOT_FOUND');
    return;
  }
  const accountId = conn.accountId as string;
  const role = conn.role as InitiatorRole;
  const client = await ctx.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await claimPendingFamousHero(client, accountId, def.name);
    if (result.status !== 'claimed') {
      await client.query('ROLLBACK');
      if (result.status === 'cap_full') {
        respondError(ctx.registry, conn, op, seq, 'FAMOUS_HERO_CAP_REACHED', {
          famousCap: result.famousCap,
          famousCount: result.famousCount,
        });
      } else if (result.status === 'expired') {
        respondError(ctx.registry, conn, op, seq, 'HERO_CLAIM_EXPIRED', {
          seasonEndAt: result.seasonEndAt ? result.seasonEndAt.toISOString() : null,
        });
      } else if (result.status === 'reserved') {
        respondError(ctx.registry, conn, op, seq, 'FAMOUS_HERO_RESERVED');
      } else if (result.status === 'already_owned') {
        respondError(ctx.registry, conn, op, seq, 'FAMOUS_CLAIMED');
      } else {
        respondError(ctx.registry, conn, op, seq, 'HERO_CLAIM_NOT_FOUND');
      }
      return;
    }
    const { hero, pending } = result;
    const sourceLabel = famousSourceLabel(def.source);
    const who = await client.query(`SELECT username FROM accounts WHERE id = $1`, [accountId]);
    const username = who.rowCount ? (who.rows[0] as { username: string }).username : null;
    await insertEvent(client, {
      accountId,
      buildId: hero.id,
      type: EventType.HERO_GRANTED,
      initiator: role,
      detail: {
        heroId: hero.id,
        heroName: def.name,
        source: sourceLabel,
        key: famousSourceKey(def.source),
        fromPending: true,
        pendingId: pending.id,
        awardedAt: pending.awarded_at.toISOString(),
        seasonId: result.season.id,
      },
    });
    const broadcast = await insertServerBroadcast(
      client,
      'hero_granted',
      { username, heroName: def.name, source: sourceLabel },
      { force: true },
    );
    const afterCounts = await heroCounts(client, accountId);
    const remaining = await loadPendingClaimViews(client, accountId, afterCounts.famousCount < afterCounts.famousCap);
    await client.query('COMMIT');

    const body: ClaimPendingHeroResponseData = { hero: heroView(hero, null, null), pendingCount: remaining.length };
    respondOk(ctx.registry, conn, op, seq, { ...body });
    ctx.registry.broadcast(
      accountId,
      {
        op: Op.PUSH_HERO_STATE,
        push: true,
        data: { reason: 'granted', heroId: hero.id, fromPending: true, initiator: role },
      },
      conn,
    );
    if (broadcast) {
      ctx.registry.broadcastAll({ op: Op.PUSH_SERVER_BROADCAST, push: true, data: { broadcast } });
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
