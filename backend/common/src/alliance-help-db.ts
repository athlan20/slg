// 联盟资源求助与捐助（v168，AISLG-350）的数据库访问层：查询、过期清理、商队派发、退盟/易主关闭与跨进程推送。
// 所有涉及“北京日 0 点重置”的查询统一使用 SQL:
//   date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai'

import type pg from 'pg';
import type { Resources } from './protocol';
import { NOTIFY_CHANNEL } from './db';
import { loadBuildingLevels, effectiveLevelSql } from './production';
import { loadTechLevels } from './tech-db';
import { stationPercent } from './building-effects';
import { marchingPercent } from './tech';
import { marchTravelSeconds } from './world';
import {
  HELP_COOLDOWN_MS,
  HELP_DONATE_MIN_GOVERNMENT,
  HELP_DONATE_MIN_JOIN_MS,
  HELP_FEE_PERCENT,
  HELP_FIRST_DONATE_REWARD_GOLD,
  HELP_RECENT_DONATIONS_LIMIT,
  HELP_TTL_MS,
  type AllianceHelpDonateEligibilityView,
  type AllianceHelpDonationView,
  type AllianceHelpQuotaView,
  type AllianceHelpRequestView,
  type AllianceHelpStatsView,
  type GetAllianceHelpsResponseData,
  type HelpCloseReason,
  type HelpPushReason,
  type HelpResource,
  type HelpStatus,
} from './protocol-alliance-help';
import {
  checkDonateEligibility,
  helpCooldownUntil,
  helpLimitsForGovernment,
  nextBeijingDayStartUtc,
} from './alliance-help';

type Q = pg.Pool | pg.PoolClient;

export const BEIJING_DAY_START_SQL = `(date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai')`;

export interface HelpRequestRow {
  id: string;
  alliance_id: string;
  requester_id: string;
  target_city_id: string;
  resource: string;
  amount: string | number;
  received_amount: string | number;
  status: string;
  close_reason: string | null;
  created_at: Date;
  expires_at: Date;
  closed_at: Date | null;
  requester_username?: string;
  requester_government?: number;
  target_city_name?: string;
  target_x?: number | null;
  target_y?: number | null;
}

interface HelpDonationRow {
  id: string;
  request_id: string;
  donor_id: string;
  donor_username: string;
  recipient_id: string;
  recipient_username: string;
  resource: string;
  amount: string | number;
  delivered: string | number;
  fee: string | number;
  march_id: string | null;
  reward_gold: number;
  created_at: Date;
}

const REQUEST_SELECT = `
  SELECT r.*,
         a.username AS requester_username,
         COALESCE((
           SELECT ${effectiveLevelSql('g.level', "'government'", 'mc.famous_name')}::int
           FROM cities mc
           LEFT JOIN city_buildings g ON g.city_id = mc.id AND g.kind = 'government'
           WHERE mc.account_id = r.requester_id
           ORDER BY mc.created_at LIMIT 1
         ), 0)::int AS requester_government,
         c.name AS target_city_name,
         c.x AS target_x,
         c.y AS target_y
  FROM alliance_help_requests r
  JOIN accounts a ON a.id = r.requester_id
  JOIN cities c ON c.id = r.target_city_id`;

export function helpRequestView(row: HelpRequestRow): AllianceHelpRequestView {
  const amount = Number(row.amount);
  const receivedAmount = Number(row.received_amount);
  return {
    id: row.id,
    allianceId: row.alliance_id,
    requesterId: row.requester_id,
    requesterUsername: row.requester_username ?? '',
    requesterGovernment: Number(row.requester_government ?? 0),
    targetCityId: row.target_city_id,
    targetCityName: row.target_city_name ?? '',
    targetX: Number(row.target_x ?? 0),
    targetY: Number(row.target_y ?? 0),
    resource: row.resource as HelpResource,
    amount,
    receivedAmount,
    remainingAmount: Math.max(0, amount - receivedAmount),
    status: row.status as HelpStatus,
    closeReason: (row.close_reason as HelpCloseReason | null) ?? null,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    closedAt: row.closed_at ? row.closed_at.toISOString() : null,
  };
}

function helpDonationView(row: HelpDonationRow): AllianceHelpDonationView {
  return {
    id: row.id,
    requestId: row.request_id,
    donorId: row.donor_id,
    donorUsername: row.donor_username,
    recipientId: row.recipient_id,
    recipientUsername: row.recipient_username,
    resource: row.resource as HelpResource,
    amount: Number(row.amount),
    delivered: Number(row.delivered),
    fee: Number(row.fee),
    marchId: row.march_id ?? null,
    rewardGold: Number(row.reward_gold ?? 0),
    createdAt: row.created_at.toISOString(),
  };
}

/** 事务内发出 pg_notify，通知 API 将 PUSH_ALLIANCE_HELP 广播给本联盟所有在线成员 */
export async function notifyAllianceHelp(
  q: Q,
  allianceId: string,
  requestId: string,
  reason: HelpPushReason,
  status: HelpStatus,
): Promise<void> {
  await q.query(`SELECT pg_notify($1, $2)`, [
    NOTIFY_CHANNEL,
    JSON.stringify({
      reason: 'alliance_help',
      allianceId,
      data: { reason, allianceId, requestId, status },
    }),
  ]);
}

/** 过期未募满的求助懒结算 / 定时清理（已捐部分正常送达） */
export async function expireDueHelps(
  q: Q,
  allianceId?: string,
  limit = 50,
): Promise<Array<{ id: string; allianceId: string }>> {
  const res = allianceId
    ? await q.query(
        `UPDATE alliance_help_requests
         SET status = 'expired', close_reason = 'expired', closed_at = now()
         WHERE status = 'open' AND alliance_id = $1 AND expires_at <= now()
         RETURNING id, alliance_id`,
        [allianceId],
      )
    : await q.query(
        `UPDATE alliance_help_requests
         SET status = 'expired', close_reason = 'expired', closed_at = now()
         WHERE id IN (
           SELECT id FROM alliance_help_requests
           WHERE status = 'open' AND expires_at <= now()
           ORDER BY expires_at LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING id, alliance_id`,
        [limit],
      );
  return (res.rows as Array<{ id: string; alliance_id: string }>).map((r) => ({
    id: r.id,
    allianceId: r.alliance_id,
  }));
}

/** 按指定原因取消某账号未募满的求助（退盟 / 被踢） */
export async function cancelOpenHelpsForAccount(
  client: pg.PoolClient,
  accountId: string,
  reason: 'member_left' | 'member_kicked',
): Promise<Array<{ id: string; allianceId: string }>> {
  const res = await client.query(
    `UPDATE alliance_help_requests
     SET status = 'cancelled', close_reason = $2, closed_at = now()
     WHERE requester_id = $1 AND status = 'open'
     RETURNING id, alliance_id`,
    [accountId, reason],
  );
  return (res.rows as Array<{ id: string; alliance_id: string }>).map((r) => ({
    id: r.id,
    allianceId: r.alliance_id,
  }));
}

/** 联盟解散时取消全盟未募满的求助 */
export async function cancelOpenHelpsForAlliance(
  client: pg.PoolClient,
  allianceId: string,
): Promise<Array<{ id: string; allianceId: string }>> {
  const res = await client.query(
    `UPDATE alliance_help_requests
     SET status = 'cancelled', close_reason = 'alliance_disbanded', closed_at = now()
     WHERE alliance_id = $1 AND status = 'open'
     RETURNING id, alliance_id`,
    [allianceId],
  );
  return (res.rows as Array<{ id: string; alliance_id: string }>).map((r) => ({
    id: r.id,
    allianceId: r.alliance_id,
  }));
}

/** 受助城池易主 / 放弃时取消指向该城的未募满求助（并经 pg_notify 通知联盟） */
export async function cancelOpenHelpsForCity(
  client: pg.PoolClient,
  cityId: string,
  reason: 'city_lost' | 'city_discarded',
): Promise<Array<{ id: string; allianceId: string }>> {
  const res = await client.query(
    `UPDATE alliance_help_requests
     SET status = 'cancelled', close_reason = $2, closed_at = now()
     WHERE target_city_id = $1 AND status = 'open'
     RETURNING id, alliance_id`,
    [cityId, reason],
  );
  const cancelled = (res.rows as Array<{ id: string; alliance_id: string }>).map((r) => ({
    id: r.id,
    allianceId: r.alliance_id,
  }));
  for (const item of cancelled) {
    await notifyAllianceHelp(client, item.allianceId, item.id, 'cancelled', 'cancelled');
  }
  return cancelled;
}

/** 当前账号北京日已受助总额（按捐助原额口径） */
export async function getHelpDailyReceived(q: Q, accountId: string): Promise<number> {
  const res = await q.query(
    `SELECT COALESCE(SUM(amount), 0)::bigint AS received
     FROM alliance_help_donations
     WHERE recipient_id = $1 AND created_at >= ${BEIJING_DAY_START_SQL}`,
    [accountId],
  );
  return Number((res.rows[0] as { received: string | number }).received);
}

/** 当前账号最近一次发起求助时间（用于 4 小时冷却） */
export async function getLastHelpCreatedAt(q: Q, accountId: string): Promise<Date | null> {
  const res = await q.query(
    `SELECT created_at FROM alliance_help_requests
     WHERE requester_id = $1
     ORDER BY created_at DESC LIMIT 1`,
    [accountId],
  );
  return (res.rows[0] as { created_at: Date } | undefined)?.created_at ?? null;
}

/** 当前账号北京日是否已捐助过（用于每北京日首次捐助 2,000 金币奖励） */
export async function hasDonatedTodayBeijing(q: Q, accountId: string): Promise<boolean> {
  const res = await q.query(
    `SELECT 1 FROM alliance_help_donations
     WHERE donor_id = $1 AND created_at >= ${BEIJING_DAY_START_SQL}
     LIMIT 1`,
    [accountId],
  );
  return Boolean(res.rowCount);
}

/** 读取主城官府等级 */
export async function getMainCityGovernment(q: Q, accountId: string): Promise<{ cityId: string | null; level: number }> {
  const res = await q.query(
    `SELECT c.id, COALESCE(${effectiveLevelSql('g.level', "'government'", 'c.famous_name')}, 0)::int AS level
     FROM cities c
     LEFT JOIN city_buildings g ON g.city_id = c.id AND g.kind = 'government'
     WHERE c.account_id = $1
     ORDER BY c.created_at LIMIT 1`,
    [accountId],
  );
  if (!res.rowCount) return { cityId: null, level: 0 };
  const row = res.rows[0] as { id: string; level: number };
  return { cityId: row.id, level: Number(row.level) };
}

/** 读取账号互助捐助统计（累计 & 北京日今日） */
export async function getMyHelpStats(q: Q, accountId: string): Promise<AllianceHelpStatsView> {
  const res = await q.query(
    `SELECT COUNT(*)::int AS total_count,
            COALESCE(SUM(amount), 0)::bigint AS total_amount,
            COUNT(*) FILTER (WHERE created_at >= ${BEIJING_DAY_START_SQL})::int AS today_count,
            COALESCE(SUM(amount) FILTER (WHERE created_at >= ${BEIJING_DAY_START_SQL}), 0)::bigint AS today_amount
     FROM alliance_help_donations
     WHERE donor_id = $1`,
    [accountId],
  );
  const row = res.rows[0] as {
    total_count: number;
    total_amount: string | number;
    today_count: number;
    today_amount: string | number;
  };
  return {
    totalDonateCount: Number(row.total_count),
    totalDonateAmount: Number(row.total_amount),
    todayDonateCount: Number(row.today_count),
    todayDonateAmount: Number(row.today_amount),
  };
}

/** 按 ID 加载单条求助视图 */
export async function loadHelpViewById(q: Q, requestId: string): Promise<AllianceHelpRequestView | null> {
  const res = await q.query(`${REQUEST_SELECT} WHERE r.id = $1`, [requestId]);
  return res.rowCount ? helpRequestView(res.rows[0] as HelpRequestRow) : null;
}

/**
 * 派出一支捐助商队（复用交易所 marches.purpose = 'caravan' 机制）：
 * 不占校场名额、不可被截击、受出发城驿站与行军科技加速，到达后自动入账受助城池。
 */
export async function createHelpCaravan(
  client: pg.PoolClient,
  donorAccountId: string,
  fromCityId: string,
  toCityId: string,
  cargo: Partial<Resources>,
  initiator: string,
): Promise<string> {
  const cities = await client.query(
    `SELECT id, x, y FROM cities WHERE id = ANY($1::uuid[])`,
    [[fromCityId, toCityId]],
  );
  const byId = new Map((cities.rows as Array<{ id: string; x: number | null; y: number | null }>).map((r) => [r.id, r]));
  const from = byId.get(fromCityId);
  const to = byId.get(toCityId);
  const fromX = from?.x ?? 0;
  const fromY = from?.y ?? 0;
  const toX = to?.x ?? 0;
  const toY = to?.y ?? 0;
  const levels = await loadBuildingLevels(client, fromCityId);
  const techs = await loadTechLevels(client, donorAccountId);
  const seconds = marchTravelSeconds(
    fromX,
    fromY,
    toX,
    toY,
    undefined,
    marchingPercent(techs) + stationPercent(levels.post_station),
  );
  const inserted = await client.query(
    `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at, cargo, to_city_id)
     VALUES ($1, $2, $3, $4, '{}'::jsonb, 'caravan', 'marching', $5, $6, $7::jsonb, $8)
     RETURNING id`,
    [donorAccountId, fromCityId, toX, toY, initiator, new Date(Date.now() + seconds * 1000), JSON.stringify(cargo), toCityId],
  );
  return inserted.rows[0].id as string;
}

/** 构造 GET_ALLIANCE_HELPS 完整视图（查询时顺带懒结算已到期求助） */
export async function buildAllianceHelpsView(
  q: Q,
  accountId: string,
  now: Date = new Date(),
): Promise<GetAllianceHelpsResponseData> {
  const memberRes = await q.query(
    `SELECT alliance_id, joined_at FROM alliance_members WHERE account_id = $1`,
    [accountId],
  );
  const member = memberRes.rows[0] as { alliance_id: string; joined_at: Date } | undefined;
  const [mainCity, dailyReceived, lastCreatedAt, stats, donatedToday] = await Promise.all([
    getMainCityGovernment(q, accountId),
    getHelpDailyReceived(q, accountId),
    getLastHelpCreatedAt(q, accountId),
    getMyHelpStats(q, accountId),
    hasDonatedTodayBeijing(q, accountId),
  ]);
  const { singleLimit, dailyLimit } = helpLimitsForGovernment(mainCity.level);
  const dailyRemaining = Math.max(0, dailyLimit - dailyReceived);
  const cdUntil = helpCooldownUntil(lastCreatedAt, now);
  const cdSeconds = cdUntil ? Math.max(1, Math.ceil((cdUntil.getTime() - now.getTime()) / 1000)) : 0;
  const eligibility = checkDonateEligibility(mainCity.level, member?.joined_at ?? null, now);

  const donateEligibility: AllianceHelpDonateEligibilityView = {
    eligible: Boolean(member) && eligibility.eligible,
    reason: member ? eligibility.reason : 'join_time',
    government: mainCity.level,
    minGovernment: HELP_DONATE_MIN_GOVERNMENT,
    joinedAt: member ? member.joined_at.toISOString() : null,
    joinEligibleAt: eligibility.joinEligibleAt ? eligibility.joinEligibleAt.toISOString() : null,
    requiredJoinHours: Math.round(HELP_DONATE_MIN_JOIN_MS / 3600_000),
    retryAfterSeconds: eligibility.retryAfterSeconds,
    firstDonateRewardAvailable: !donatedToday,
    firstDonateRewardGold: HELP_FIRST_DONATE_REWARD_GOLD,
  };

  if (!member) {
    const quota: AllianceHelpQuotaView = {
      government: mainCity.level,
      singleLimit,
      dailyLimit,
      dailyReceived,
      dailyRemaining,
      dayResetAt: nextBeijingDayStartUtc(now).toISOString(),
      cooldownUntil: cdUntil ? cdUntil.toISOString() : null,
      cooldownRemainingSeconds: cdSeconds,
      hasOpenRequest: false,
    };
    return {
      allianceId: null,
      feePercent: HELP_FEE_PERCENT,
      cooldownHours: Math.round(HELP_COOLDOWN_MS / 3600_000),
      ttlHours: Math.round(HELP_TTL_MS / 3600_000),
      myRequest: null,
      requests: [],
      recentDonations: [],
      quota,
      donateEligibility,
      myStats: stats,
    };
  }

  // 查询时懒结算本联盟已过期的求助
  const expired = await expireDueHelps(q, member.alliance_id);
  for (const item of expired) {
    await notifyAllianceHelp(q, item.allianceId, item.id, 'expired', 'expired').catch(() => undefined);
  }

  const [reqRes, donRes] = await Promise.all([
    q.query(
      `${REQUEST_SELECT}
       WHERE r.alliance_id = $1 AND r.status = 'open'
       ORDER BY r.created_at DESC`,
      [member.alliance_id],
    ),
    q.query(
      `SELECT d.id, d.request_id, d.donor_id, da.username AS donor_username,
              d.recipient_id, ra.username AS recipient_username,
              d.resource, d.amount, d.delivered, d.fee, d.march_id, d.reward_gold, d.created_at
       FROM alliance_help_donations d
       JOIN accounts da ON da.id = d.donor_id
       JOIN accounts ra ON ra.id = d.recipient_id
       WHERE d.alliance_id = $1
       ORDER BY d.created_at DESC
       LIMIT $2`,
      [member.alliance_id, HELP_RECENT_DONATIONS_LIMIT],
    ),
  ]);

  const requests = (reqRes.rows as HelpRequestRow[]).map(helpRequestView);
  const myRequest = requests.find((r) => r.requesterId === accountId) ?? null;
  const quota: AllianceHelpQuotaView = {
    government: mainCity.level,
    singleLimit,
    dailyLimit,
    dailyReceived,
    dailyRemaining,
    dayResetAt: nextBeijingDayStartUtc(now).toISOString(),
    cooldownUntil: cdUntil ? cdUntil.toISOString() : null,
    cooldownRemainingSeconds: cdSeconds,
    hasOpenRequest: myRequest !== null,
  };

  return {
    allianceId: member.alliance_id,
    feePercent: HELP_FEE_PERCENT,
    cooldownHours: Math.round(HELP_COOLDOWN_MS / 3600_000),
    ttlHours: Math.round(HELP_TTL_MS / 3600_000),
    myRequest,
    requests,
    recentDonations: (donRes.rows as HelpDonationRow[]).map(helpDonationView),
    quota,
    donateEligibility,
    myStats: stats,
  };
}
