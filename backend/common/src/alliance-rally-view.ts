// 联盟集结视图组装（v167，AISLG-348）：从 alliance-rally-db.ts 拆出以控制单文件 ≤ 500 行。

import type pg from 'pg';
import type { InitiatorRole } from './protocol';
import {
  RALLY_GATHER_TTL_MS,
  RALLY_MAX_ACTIVE_PER_ALLIANCE,
  RALLY_MAX_MEMBERS,
  type AllianceRallyMemberView,
  type AllianceRallyView,
  type GetAllianceRalliesResponseData,
  type RallyMemberStatus,
} from './protocol-alliance-rally';
import { fullArmy } from './city-assist';
import { buildRallySummary, mergeRallyTroops, partyStats } from './alliance-rally';
import { loadTechLevels } from './tech-db';
import { repairPercent } from './tech';
import { settleDurability } from './protection';
import { isLuoyangName } from './luoyang';
import { getMembership } from './alliance-db';
import {
  computeMemberTravelSeconds,
  computeTravelBetween,
  type RallyMemberRow,
  type RallyRow,
} from './alliance-rally-db';

type Q = pg.Pool | pg.PoolClient;

/** 加载某联盟进行中的集结完整视图 */
export async function loadAllianceRallyViews(
  q: Q,
  allianceId: string,
  now: Date = new Date(),
): Promise<AllianceRallyView[]> {
  const rRes = await q.query(
    `SELECT r.*, al.name AS alliance_name, ca.username AS creator_username
     FROM alliance_rallies r
     JOIN alliances al ON al.id = r.alliance_id
     JOIN accounts ca ON ca.id = r.creator_id
     WHERE r.alliance_id = $1 AND r.status IN ('gathering', 'marching')
     ORDER BY r.created_at, r.id`,
    [allianceId],
  );
  if (!rRes.rowCount) return [];

  const views: AllianceRallyView[] = [];
  for (const row of rRes.rows as Array<RallyRow & { alliance_name: string; creator_username: string }>) {
    views.push(await buildSingleRallyView(q, row, now));
  }
  return views;
}

/** 加载单个集结的完整视图（供创建/加入/发车响应与详情复用） */
export async function loadRallyViewById(
  q: Q,
  rallyId: string,
  now: Date = new Date(),
): Promise<AllianceRallyView | null> {
  const res = await q.query(
    `SELECT r.*, al.name AS alliance_name, ca.username AS creator_username
     FROM alliance_rallies r
     JOIN alliances al ON al.id = r.alliance_id
     JOIN accounts ca ON ca.id = r.creator_id
     WHERE r.id = $1`,
    [rallyId],
  );
  if (!res.rowCount) return null;
  return buildSingleRallyView(q, res.rows[0] as RallyRow & { alliance_name: string; creator_username: string }, now);
}

async function buildSingleRallyView(
  q: Q,
  row: RallyRow & { alliance_name: string; creator_username: string },
  now: Date,
): Promise<AllianceRallyView> {
  let targetDurability: number | null = null;
  if (row.target_kind === 'player_branch' && row.target_city_id) {
    const dRes = await q.query(
      `SELECT account_id, durability, durability_settled_at, truce_until, famous_name FROM cities WHERE id = $1`,
      [row.target_city_id],
    );
    if (dRes.rowCount) {
      const d = dRes.rows[0] as {
        account_id: string; durability: number | null; durability_settled_at: Date | null;
        truce_until: Date | null; famous_name: string | null;
      };
      if (isLuoyangName(d.famous_name)) {
        targetDurability = Math.max(0, Math.min(100, Number(d.durability ?? 100)));
      } else {
        const techs = await loadTechLevels(q, d.account_id);
        targetDurability = settleDurability(d.durability, d.durability_settled_at, d.truce_until, now, repairPercent(techs));
      }
    }
  }

  const mRes = await q.query(
    `SELECT m.*, a.username, fc.name AS from_city_name, h.name AS hero_name
     FROM alliance_rally_members m
     JOIN accounts a ON a.id = m.account_id
     JOIN cities fc ON fc.id = m.from_city_id
     LEFT JOIN account_heroes h ON h.id = m.hero_id
     WHERE m.rally_id = $1
     ORDER BY m.joined_at, m.id`,
    [row.id],
  );

  const members: AllianceRallyMemberView[] = [];
  const arrivedForMerge: Array<{ id: string; accountId: string; fromCityId: string; troops: ReturnType<typeof fullArmy> }> = [];
  for (const m of mRes.rows as Array<RallyMemberRow & { username: string; from_city_name: string; hero_name: string | null }>) {
    const troops = fullArmy(m.troops);
    const stats = partyStats(troops);
    const status: RallyMemberStatus = m.status === 'marching_to_rally' ? 'marching_to_rally' : 'arrived';
    const sameCity = row.rally_city_id !== null && m.from_city_id === row.rally_city_id;
    const gatherTravelSeconds = sameCity
      ? 0
      : m.gather_started_at && m.gather_arrive_at
        ? Math.max(1, Math.ceil((m.gather_arrive_at.getTime() - m.gather_started_at.getTime()) / 1000))
        : await computeTravelBetween(q, m.account_id, m.from_x, m.from_y, row.rally_x, row.rally_y, troops, now);
    const travelSeconds = await computeMemberTravelSeconds(q, m, row.x, row.y, now, { x: row.rally_x, y: row.rally_y });
    if (status === 'arrived') {
      arrivedForMerge.push({ id: m.id, accountId: m.account_id, fromCityId: m.from_city_id, troops });
    }
    members.push({
      id: m.id,
      accountId: m.account_id,
      username: m.username,
      fromCityId: m.from_city_id,
      fromCityName: m.from_city_name,
      fromX: m.from_x,
      fromY: m.from_y,
      troops,
      units: stats.units,
      population: stats.population,
      ramCount: stats.ramCount,
      ramPop: stats.ramPop,
      heroId: m.hero_id,
      heroName: m.hero_name,
      status,
      gatherStartedAt: m.gather_started_at ? m.gather_started_at.toISOString() : null,
      gatherArriveAt: m.gather_arrive_at ? m.gather_arrive_at.toISOString() : null,
      gatherTravelSeconds,
      travelSeconds,
      initiator: (m.initiator === 'agent' ? 'agent' : 'player') as InitiatorRole,
      joinedAt: m.joined_at.toISOString(),
    });
  }

  let marchFromRallySeconds: number | null = null;
  if (arrivedForMerge.length > 0) {
    const mergedArrived = mergeRallyTroops(arrivedForMerge);
    marchFromRallySeconds = await computeTravelBetween(
      q, row.creator_id, row.rally_x, row.rally_y, row.x, row.y, mergedArrived, now,
    );
  }
  const summary = buildRallySummary(members, targetDurability, marchFromRallySeconds);
  return {
    id: row.id,
    allianceId: row.alliance_id,
    allianceName: row.alliance_name,
    creatorId: row.creator_id,
    creatorUsername: row.creator_username,
    rallyCityId: row.rally_city_id,
    rallyCityName: row.rally_city_name,
    rallyX: row.rally_x,
    rallyY: row.rally_y,
    x: row.x,
    y: row.y,
    targetKind: row.target_kind,
    targetCityId: row.target_city_id,
    targetAccountId: row.target_account_id,
    targetName: row.target_name,
    targetDurability,
    task: row.task,
    status: row.status,
    maxMembers: RALLY_MAX_MEMBERS,
    members,
    summary,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    launchedAt: row.launched_at ? row.launched_at.toISOString() : null,
    arriveAt: row.arrive_at ? row.arrive_at.toISOString() : null,
    resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
  };
}

/** 构造 GET_ALLIANCE_RALLIES 响应 */
export async function buildMyRalliesView(
  q: Q,
  accountId: string,
  now: Date = new Date(),
): Promise<GetAllianceRalliesResponseData> {
  const membership = await getMembership(q, accountId);
  const limits = {
    maxActivePerAlliance: RALLY_MAX_ACTIVE_PER_ALLIANCE,
    maxMembersPerRally: RALLY_MAX_MEMBERS,
    gatherTtlMs: RALLY_GATHER_TTL_MS,
  };
  if (!membership) {
    return { allianceId: null, myRole: null, rallies: [], limits };
  }
  const rallies = await loadAllianceRallyViews(q, membership.allianceId, now);
  return {
    allianceId: membership.allianceId,
    myRole: membership.role,
    rallies,
    limits,
  };
}
