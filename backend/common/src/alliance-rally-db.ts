// 联盟集结数据库存取（v167，AISLG-348）：API 与 Worker 共用。
// 事务约定：修改集结成员 / 状态的函数须在调用方事务内执行，先锁 alliance_rallies 行（FOR UPDATE）。
// 待命期退出 / 被踢 / 解散 / 超时直接将兵力退回出发城（troopsEnterCity）；
// 行军中整体撤回 / 联盟解散生成返程行军（marches.purpose='return'）。

import type pg from 'pg';
import { NOTIFY_CHANNEL } from './db';
import type { InitiatorRole, TroopKind } from './protocol';
import {
  RALLY_GATHER_TTL_MS,
  RALLY_MAX_ACTIVE_PER_ALLIANCE,
  RALLY_MAX_MEMBERS,
  type AllianceRallyMemberView,
  type AllianceRallyPushReason,
  type AllianceRallyView,
  type GetAllianceRalliesResponseData,
  type RallyStatus,
  type RallyTargetKind,
  type RallyTask,
} from './protocol-alliance-rally';
import { fullArmy, hasTroops } from './city-assist';
import { buildRallySummary, partyStats, recallReturnSeconds } from './alliance-rally';
import { troopsEnterCity } from './city-detach';
import { marchTravelSeconds } from './world';
import { marchingPercent } from './tech';
import { loadTechLevels } from './tech-db';
import { loadActiveDecree } from './luoyang-db';
import { decreeMarchSpeedPercent } from './luoyang';
import { settleDurability } from './protection';
import { repairPercent } from './tech';
import { isLuoyangName } from './luoyang';
import { getMembership } from './alliance-db';

type Q = pg.Pool | pg.PoolClient;

export interface RallyRow {
  id: string;
  alliance_id: string;
  creator_id: string;
  x: number;
  y: number;
  target_kind: RallyTargetKind;
  target_city_id: string | null;
  target_account_id: string | null;
  target_name: string;
  task: RallyTask;
  status: RallyStatus;
  created_at: Date;
  expires_at: Date;
  launched_at: Date | null;
  arrive_at: Date | null;
  resolved_at: Date | null;
}

export interface RallyMemberRow {
  id: string;
  rally_id: string;
  account_id: string;
  from_city_id: string;
  from_x: number;
  from_y: number;
  troops: Partial<Record<TroopKind, number>>;
  hero_id: string | null;
  initiator: string;
  joined_at: Date;
}

/** 锁定一条集结行 */
export async function lockRally(client: pg.PoolClient, rallyId: string): Promise<RallyRow | null> {
  const res = await client.query(`SELECT * FROM alliance_rallies WHERE id = $1 FOR UPDATE`, [rallyId]);
  return res.rowCount ? (res.rows[0] as RallyRow) : null;
}

/** 读取集结的成员行（按加入顺序，保证余数分摊稳定） */
export async function loadRallyMembers(q: Q, rallyId: string): Promise<RallyMemberRow[]> {
  const res = await q.query(
    `SELECT * FROM alliance_rally_members WHERE rally_id = $1 ORDER BY joined_at, id`,
    [rallyId],
  );
  return res.rows as RallyMemberRow[];
}

/** 联盟当前进行中（gathering + marching）的集结数量 */
export async function countActiveRallies(q: Q, allianceId: string): Promise<number> {
  const res = await q.query(
    `SELECT count(*)::int AS n FROM alliance_rallies
     WHERE alliance_id = $1 AND status IN ('gathering', 'marching')`,
    [allianceId],
  );
  return Number((res.rows[0] as { n: number }).n ?? 0);
}

/** 计算单支队伍当前从出发城到目标的行军秒数（含自身行军科技与联盟政令加速） */
export async function computeMemberTravelSeconds(
  q: Q,
  member: Pick<RallyMemberRow, 'account_id' | 'from_x' | 'from_y' | 'troops'>,
  targetX: number,
  targetY: number,
  now: Date,
): Promise<number> {
  const techs = await loadTechLevels(q, member.account_id);
  const decree = await loadActiveDecree(q, member.account_id);
  const decreeSpeed = decreeMarchSpeedPercent(decree?.kind ?? null, decree?.until ?? null, now);
  return marchTravelSeconds(
    member.from_x,
    member.from_y,
    targetX,
    targetY,
    member.troops,
    marchingPercent(techs) + decreeSpeed,
  );
}

/** 某座城正在待命或行军中的集结部队数量（校场名额占用） */
export async function countCityRallyDeployments(q: Q, cityId: string): Promise<number> {
  const res = await q.query(
    `SELECT count(*)::int AS n
     FROM alliance_rally_members m
     JOIN alliance_rallies r ON r.id = m.rally_id
     WHERE m.from_city_id = $1 AND r.status IN ('gathering', 'marching')`,
    [cityId],
  );
  return Number((res.rows[0] as { n: number }).n ?? 0);
}

/** 某账号是否正在活跃集结中使用指定武将 */
export async function heroBusyRallyMap(q: Q, accountId: string): Promise<Map<string, string>> {
  const res = await q.query(
    `SELECT m.rally_id, m.hero_id
     FROM alliance_rally_members m
     JOIN alliance_rallies r ON r.id = m.rally_id
     WHERE m.account_id = $1 AND m.hero_id IS NOT NULL AND r.status IN ('gathering', 'marching')`,
    [accountId],
  );
  const map = new Map<string, string>();
  for (const row of res.rows as Array<{ rally_id: string; hero_id: string }>) {
    map.set(row.hero_id, `rally:${row.rally_id}`);
  }
  return map;
}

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
  for (const m of mRes.rows as Array<RallyMemberRow & { username: string; from_city_name: string; hero_name: string | null }>) {
    const troops = fullArmy(m.troops);
    const stats = partyStats(troops);
    const travelSeconds = await computeMemberTravelSeconds(q, m, row.x, row.y, now);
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
      travelSeconds,
      initiator: (m.initiator === 'agent' ? 'agent' : 'player') as InitiatorRole,
      joinedAt: m.joined_at.toISOString(),
    });
  }
  const summary = buildRallySummary(members, targetDurability);
  return {
    id: row.id,
    allianceId: row.alliance_id,
    allianceName: row.alliance_name,
    creatorId: row.creator_id,
    creatorUsername: row.creator_username,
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

/** 待命期退还单支参战队伍兵力回出发城，并删除成员行 */
export async function refundRallyMember(client: pg.PoolClient, member: RallyMemberRow): Promise<void> {
  const cityExists = await client.query(`SELECT 1 FROM cities WHERE id = $1`, [member.from_city_id]);
  if (cityExists.rowCount && hasTroops(member.troops)) {
    await troopsEnterCity(client, member.from_city_id, member.troops);
  }
  await client.query(`DELETE FROM alliance_rally_members WHERE id = $1`, [member.id]);
}

/** 为一支行军中集结部队创建返程行军（撤回 / 解散时原地折返） */
export async function createRallyMemberReturnMarch(
  client: pg.PoolClient,
  rally: Pick<RallyRow, 'x' | 'y' | 'launched_at' | 'arrive_at'>,
  member: RallyMemberRow,
  now: Date,
  troops: Partial<Record<TroopKind, number>> = member.troops,
): Promise<string | null> {
  if (!hasTroops(troops)) return null;
  const cityExists = await client.query(`SELECT x, y FROM cities WHERE id = $1`, [member.from_city_id]);
  if (!cityExists.rowCount) return null;
  const travel =
    rally.launched_at && rally.arrive_at
      ? recallReturnSeconds(rally.launched_at, rally.arrive_at, now)
      : await computeMemberTravelSeconds(client, member, rally.x, rally.y, now);
  const ins = await client.query(
    `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at, hero_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, 'return', 'marching', $6, now() + make_interval(secs => $7), $8)
     RETURNING id`,
    [
      member.account_id,
      member.from_city_id,
      rally.x,
      rally.y,
      JSON.stringify(fullArmy(troops)),
      member.initiator,
      travel,
      member.hero_id,
    ],
  );
  return ins.rows[0].id as string;
}

/** 解散待命集结并退还全部成员兵力（disbanded / expired 共用） */
export async function disbandRallyTx(
  client: pg.PoolClient,
  rally: RallyRow,
  nextStatus: 'disbanded' | 'expired',
): Promise<string[]> {
  const members = await loadRallyMembers(client, rally.id);
  const affected: string[] = [];
  for (const m of members) {
    affected.push(m.account_id);
    await refundRallyMember(client, m);
  }
  await client.query(
    `UPDATE alliance_rallies SET status = $2, resolved_at = now() WHERE id = $1`,
    [rally.id, nextStatus],
  );
  return affected;
}

/** 整体撤回行军中集结（全员原地折返各自出发城，清空成员行以释放校场与武将占用） */
export async function recallRallyTx(
  client: pg.PoolClient,
  rally: RallyRow,
  now: Date,
): Promise<{ affectedAccounts: string[]; returnMarchIds: string[] }> {
  const members = await loadRallyMembers(client, rally.id);
  const affectedAccounts: string[] = [];
  const returnMarchIds: string[] = [];
  for (const m of members) {
    affectedAccounts.push(m.account_id);
    const mid = await createRallyMemberReturnMarch(client, rally, m, now);
    if (mid) returnMarchIds.push(mid);
    await client.query(`DELETE FROM alliance_rally_members WHERE id = $1`, [m.id]);
  }
  await client.query(
    `UPDATE alliance_rallies SET status = 'recalled', resolved_at = now() WHERE id = $1`,
    [rally.id],
  );
  return { affectedAccounts, returnMarchIds };
}

/** 成员退盟 / 被踢时：自动移出该联盟所有待命期集结并退兵退将 */
export async function removeMemberFromGatheringRallies(
  client: pg.PoolClient,
  allianceId: string,
  accountId: string,
): Promise<Array<{ rallyId: string; status: RallyStatus }>> {
  const res = await client.query(
    `SELECT m.*, r.id AS r_id, r.status AS r_status
     FROM alliance_rally_members m
     JOIN alliance_rallies r ON r.id = m.rally_id
     WHERE r.alliance_id = $1 AND r.status = 'gathering' AND m.account_id = $2
     FOR UPDATE OF r`,
    [allianceId, accountId],
  );
  const changed: Array<{ rallyId: string; status: RallyStatus }> = [];
  for (const row of res.rows as Array<RallyMemberRow & { r_id: string; r_status: RallyStatus }>) {
    await refundRallyMember(client, row);
    changed.push({ rallyId: row.r_id, status: row.r_status });
  }
  return changed;
}

/** 联盟解散前调用：解散全部待命集结并退兵；撤回全部行军中集结并生成返程行军（防级联删表吞兵） */
export async function cleanupRalliesForAllianceDisband(
  client: pg.PoolClient,
  allianceId: string,
  now: Date = new Date(),
): Promise<string[]> {
  const res = await client.query(
    `SELECT * FROM alliance_rallies WHERE alliance_id = $1 AND status IN ('gathering', 'marching') FOR UPDATE`,
    [allianceId],
  );
  const affected = new Set<string>();
  for (const rally of res.rows as RallyRow[]) {
    if (rally.status === 'gathering') {
      for (const id of await disbandRallyTx(client, rally, 'disbanded')) affected.add(id);
    } else if (rally.status === 'marching') {
      const recalled = await recallRallyTx(client, rally, now);
      for (const id of recalled.affectedAccounts) affected.add(id);
    }
  }
  return [...affected];
}

/** 账号重置前清理其参战与创建的集结（待命退回他方兵力，本账号自身兵力随重置消失） */
export async function cleanupRalliesForAccountReset(client: pg.PoolClient, accountId: string): Promise<void> {
  // 作为发起人创建的待命集结：解散并退还其他成员兵力
  const created = await client.query(
    `SELECT * FROM alliance_rallies WHERE creator_id = $1 AND status = 'gathering' FOR UPDATE`,
    [accountId],
  );
  for (const rally of created.rows as RallyRow[]) {
    await disbandRallyTx(client, rally, 'disbanded');
  }
  // 删除自身在所有集结里的参战记录（防止级联删表前留下脏引用）
  await client.query(`DELETE FROM alliance_rally_members WHERE account_id = $1`, [accountId]);
}

/** 事务内发出 pg_notify，通知 API 将 PUSH_ALLIANCE_RALLY 广播给本联盟所有在线成员 */
export async function notifyAllianceRally(
  q: Q,
  allianceId: string,
  rallyId: string,
  reason: AllianceRallyPushReason,
  status: RallyStatus,
): Promise<void> {
  await q.query(`SELECT pg_notify($1, $2)`, [
    NOTIFY_CHANNEL,
    JSON.stringify({
      reason: 'alliance_rally',
      allianceId,
      data: { reason, allianceId, rallyId, status },
    }),
  ]);
}
