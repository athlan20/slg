// 名将授予（v36，AISLG-115；v158 原名城 8 名合入在野；v172 AISLG-365 满员保留待领取资格）：
// 只从 PvE 获得——黄巾老巢首杀 / 贡献榜前二 / 势力老巢攻破。有空位且名将可授予时照常直接发放；
// 仅因本账号名将满 3 名发不下时，在奖励事务中生成当季待领取资格（不占已持有数量、不发全服播报）；
// 已被占有 / 已被预留 / 无进行中赛季等异常不误发待领。真正发放时才写 hero_granted 事件与全服播报。
import pg from 'pg';
import { EventType } from '../../common/src/protocol';
import { insertEvent } from '../../common/src/events';
import { insertServerBroadcast, type ServerBroadcastCreated } from '../../common/src/server-broadcast';
import { famousSourceKey, famousSourceLabel, isUniqueFamousHero, type FamousHeroDef } from '../../common/src/hero';
import { attemptGrantFamousHero, type AccountHeroRow } from '../../common/src/hero-db';
import { reservePendingHeroGrant, type HeroPendingGrantRow } from '../../common/src/hero-pending-db';
import { getCurrentSeason } from '../../common/src/season-db';
import type { TileNotify } from './tick-shared';

/** 授予结果：待领也是合法结果；已被占有 / 已预留 / 结算异常不产生待领 */
export interface GrantOutcome {
  status: 'granted' | 'pending' | 'unavailable';
  /** unavailable 的原因（事件 / 提示据此区分「已被他人获得」与异常） */
  reason?: 'cap_full' | 'taken' | 'reserved' | 'no_season';
  hero: AccountHeroRow | null;
  pending: HeroPendingGrantRow | null;
  broadcast: ServerBroadcastCreated | null;
  username: string | null;
}

/**
 * 授予一名名将（调用方事务内；notifies 收集 hero_state 推送、broadcasts 收集全服播报，
 * 提交后由调用方发 pg_notify）。
 * - 有空位：直接发将 + hero_granted 事件 + 全服 hero_granted 播报 + hero_state granted；
 * - 仅因满员：生成当季待领取资格 + hero_grant_pending 事件 + hero_state grant_pending（无播报）；
 * - 已被占有 / 已被预留 / 无进行中赛季：静默跳过（unavailable），不发待领。
 */
export async function grantFamousHeroWithBroadcast(
  client: pg.PoolClient,
  accountId: string,
  def: FamousHeroDef,
  notifies: TileNotify[],
  broadcasts: ServerBroadcastCreated[],
  options: { awardedAt?: Date; sourceDetail?: Record<string, unknown> } = {},
): Promise<GrantOutcome> {
  const attempt = await attemptGrantFamousHero(client, accountId, def);
  if (attempt.status === 'granted') {
    const hero = attempt.hero;
    const userRes = await client.query(`SELECT username FROM accounts WHERE id = $1`, [accountId]);
    const username = userRes.rowCount ? (userRes.rows[0] as { username: string }).username : null;
    await insertEvent(client, {
      accountId,
      buildId: hero.id,
      type: EventType.HERO_GRANTED,
      initiator: null,
      detail: {
        heroId: hero.id,
        heroName: def.name,
        source: famousSourceLabel(def.source),
        key: famousSourceKey(def.source),
      },
    });
    const broadcast = await insertServerBroadcast(
      client,
      'hero_granted',
      { username, heroName: def.name, source: famousSourceLabel(def.source) },
      { force: true },
    );
    if (broadcast) {
      broadcasts.push(broadcast);
    }
    notifies.push({ reason: 'hero_state', accountId, data: { reason: 'granted', heroId: hero.id } as Record<string, unknown> });
    return { status: 'granted', hero, pending: null, broadcast, username };
  }
  if (attempt.status === 'cap_full' && isUniqueFamousHero(def)) {
    const season = await getCurrentSeason(client);
    if (!season) {
      return { status: 'unavailable', reason: 'no_season', hero: null, pending: null, broadcast: null, username: null };
    }
    const pending = await reservePendingHeroGrant(client, {
      accountId,
      heroName: def.name,
      source: famousSourceKey(def.source),
      seasonId: season.id,
      sourceDetail: options.sourceDetail ?? {},
      awardedAt: options.awardedAt,
    });
    if (!pending) {
      return { status: 'unavailable', reason: 'reserved', hero: null, pending: null, broadcast: null, username: null };
    }
    await insertEvent(client, {
      accountId,
      type: EventType.HERO_GRANT_PENDING,
      initiator: null,
      detail: {
        pendingId: pending.id,
        heroName: def.name,
        source: famousSourceLabel(def.source),
        key: famousSourceKey(def.source),
        seasonId: season.id,
        awardedAt: pending.awarded_at.toISOString(),
        expiresAt: season.endAt.toISOString(),
      },
    });
    notifies.push({
      reason: 'hero_state',
      accountId,
      data: { reason: 'grant_pending', heroName: def.name, pendingId: pending.id } as Record<string, unknown>,
    });
    return { status: 'pending', hero: null, pending, broadcast: null, username: null };
  }
  const reason = attempt.status === 'taken' ? 'taken' : attempt.status === 'reserved' ? 'reserved' : 'cap_full';
  return { status: 'unavailable', reason, hero: null, pending: null, broadcast: null, username: null };
}
