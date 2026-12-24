// 联盟集结数据库存取（v167，AISLG-348）：API 与 Worker 共用。
// 二段行军规则：
// - 第一段：非集合点本城出兵的成员真实行军赶往集合点（status='marching_to_rally' → 'arrived'）；
// - 退出 / 踢人 / 解散 / 超时 / 退盟被踢 / 联盟解散 / 集合点易主：
//   - 若处于待命期且出发城即集合点本城（且集合点未丢失）：直接入城退兵；
//   - 若第一段在途中：按已走时长原地折返生成 purpose='return' 返程行军（带武将）；
//   - 若已到位（非集合点本城）：从集合点坐标生成完整返程行军回各自出发城（带武将）；
//   - 若第二段已发车撤回：按已走进度折返回各自出发城（带武将）。

import type pg from 'pg';
import { NOTIFY_CHANNEL } from './db';
import type { TroopKind } from './protocol';
import type {
  AllianceRallyPushReason,
  RallyMemberStatus,
  RallyStatus,
  RallyTargetKind,
  RallyTask,
} from './protocol-alliance-rally';
import { fullArmy, hasTroops } from './city-assist';
import { interpolateRallyPosition, recallReturnSeconds } from './alliance-rally';
import { marchTravelSeconds } from './world';
import { marchingPercent } from './tech';
import { loadTechLevels } from './tech-db';
import { loadActiveDecree } from './luoyang-db';
import { decreeMarchSpeedPercent } from './luoyang';

type Q = pg.Pool | pg.PoolClient;

export interface RallyRow {
  id: string;
  alliance_id: string;
  creator_id: string;
  rally_city_id: string | null;
  rally_x: number;
  rally_y: number;
  rally_city_name: string;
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
  status: RallyMemberStatus;
  gather_started_at: Date | null;
  gather_arrive_at: Date | null;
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

/** 推进一条集结内已到达集合点的成员为 arrived（发射前与 Worker 定时任务复用） */
export async function advanceArrivedRallyMembers(
  client: pg.PoolClient,
  rallyId: string,
  now: Date,
): Promise<number> {
  const res = await client.query(
    `UPDATE alliance_rally_members
     SET status = 'arrived'
     WHERE rally_id = $1 AND status = 'marching_to_rally' AND gather_arrive_at <= $2`,
    [rallyId, now],
  );
  return res.rowCount ?? 0;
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

/** 计算两点之间的行军秒数（含指定账号行军科技与联盟政令加速） */
export async function computeTravelBetween(
  q: Q,
  accountId: string,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  troops: Partial<Record<TroopKind, number>>,
  now: Date,
): Promise<number> {
  const techs = await loadTechLevels(q, accountId);
  const decree = await loadActiveDecree(q, accountId);
  const decreeSpeed = decreeMarchSpeedPercent(decree?.kind ?? null, decree?.until ?? null, now);
  return marchTravelSeconds(fromX, fromY, toX, toY, troops, marchingPercent(techs) + decreeSpeed);
}

/** 计算单支队伍从指定起点（默认出发城）到目标的行军秒数 */
export async function computeMemberTravelSeconds(
  q: Q,
  member: Pick<RallyMemberRow, 'account_id' | 'from_x' | 'from_y' | 'troops'>,
  targetX: number,
  targetY: number,
  now: Date,
  origin?: { x: number; y: number },
): Promise<number> {
  return computeTravelBetween(
    q,
    member.account_id,
    origin?.x ?? member.from_x,
    origin?.y ?? member.from_y,
    targetX,
    targetY,
    member.troops,
    now,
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

/** 部队并入城内驻军（内联以避免与 city-detach 产生循环依赖） */
async function enterCityDirect(
  client: pg.PoolClient,
  cityId: string,
  troops: Partial<Record<TroopKind, number>>,
): Promise<void> {
  for (const [troop, count] of Object.entries(troops)) {
    const value = Math.floor(count ?? 0);
    if (value <= 0) continue;
    await client.query(
      `INSERT INTO city_army (city_id, troop, count) VALUES ($1, $2, $3)
       ON CONFLICT (city_id, troop)
       DO UPDATE SET count = city_army.count + EXCLUDED.count, updated_at = now()`,
      [cityId, troop, value],
    );
  }
}

/**
 * 释放单支待命/在途集结成员并删除成员行：
 * - 集合点本城且已到位（且集合点未被夺/毁）：直接入城退兵（returnMarchId = null）；
 * - 第一段赶往集合点途中：按已走时长原地折返生成 purpose='return' 返程行军（含武将）；
 * - 已到位（非集合点本城）：从集合点坐标生成完整返程行军回各自出发城（含武将）。
 */
export async function releaseRallyMember(
  client: pg.PoolClient,
  rally: Pick<RallyRow, 'rally_city_id' | 'rally_x' | 'rally_y' | 'x' | 'y' | 'status' | 'launched_at' | 'arrive_at'>,
  member: RallyMemberRow,
  now: Date,
  options?: { forceReturn?: boolean },
): Promise<string | null> {
  const sameCity = rally.rally_city_id !== null && member.from_city_id === rally.rally_city_id;
  const cityExists = await client.query(`SELECT x, y FROM cities WHERE id = $1`, [member.from_city_id]);
  let marchId: string | null = null;

  if (cityExists.rowCount && hasTroops(member.troops)) {
    if (sameCity && rally.status === 'gathering' && member.status === 'arrived' && !options?.forceReturn) {
      await enterCityDirect(client, member.from_city_id, member.troops);
    } else if (member.status === 'marching_to_rally' && rally.status === 'gathering') {
      const start = member.gather_started_at ?? member.joined_at;
      const arrive = member.gather_arrive_at ?? now;
      const travel = recallReturnSeconds(start, arrive, now);
      const pos = interpolateRallyPosition(member.from_x, member.from_y, rally.rally_x, rally.rally_y, start, arrive, now);
      const ins = await client.query(
        `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at, hero_id)
         VALUES ($1, $2, $3, $4, $5::jsonb, 'return', 'marching', $6, now() + make_interval(secs => $7), $8)
         RETURNING id`,
        [member.account_id, member.from_city_id, pos.x, pos.y, JSON.stringify(fullArmy(member.troops)), member.initiator, travel, member.hero_id],
      );
      marchId = ins.rows[0].id as string;
    } else {
      const travel =
        rally.status === 'marching' && rally.launched_at && rally.arrive_at
          ? recallReturnSeconds(rally.launched_at, rally.arrive_at, now)
          : await computeTravelBetween(client, member.account_id, rally.rally_x, rally.rally_y, member.from_x, member.from_y, member.troops, now);
      const originX = rally.status === 'marching' ? rally.x : rally.rally_x;
      const originY = rally.status === 'marching' ? rally.y : rally.rally_y;
      const ins = await client.query(
        `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at, hero_id)
         VALUES ($1, $2, $3, $4, $5::jsonb, 'return', 'marching', $6, now() + make_interval(secs => $7), $8)
         RETURNING id`,
        [member.account_id, member.from_city_id, originX, originY, JSON.stringify(fullArmy(member.troops)), member.initiator, travel, member.hero_id],
      );
      marchId = ins.rows[0].id as string;
    }
  }
  await client.query(`DELETE FROM alliance_rally_members WHERE id = $1`, [member.id]);
  return marchId;
}

/** 退还/遣返单支待命成员 */
export async function refundRallyMember(
  client: pg.PoolClient,
  rally: Pick<RallyRow, 'rally_city_id' | 'rally_x' | 'rally_y' | 'x' | 'y' | 'status' | 'launched_at' | 'arrive_at'>,
  member: RallyMemberRow,
  now: Date = new Date(),
): Promise<string | null> {
  return releaseRallyMember(client, rally, member, now);
}

/** 为一支行军中集结部队创建返程行军（落地战败 / 胜后回城 / 失效折返共用） */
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

/** 解散待命集结并释放全部成员（集合点本城直接入城，其余真实返程） */
export async function disbandRallyTx(
  client: pg.PoolClient,
  rally: RallyRow,
  nextStatus: 'disbanded' | 'expired',
  now: Date = new Date(),
  options?: { forceReturn?: boolean },
): Promise<string[]> {
  const members = await loadRallyMembers(client, rally.id);
  const affected: string[] = [];
  for (const m of members) {
    affected.push(m.account_id);
    await releaseRallyMember(client, rally, m, now, options);
  }
  await client.query(
    `UPDATE alliance_rallies SET status = $2, resolved_at = now() WHERE id = $1`,
    [rally.id, nextStatus],
  );
  return affected;
}

/** 整体撤回行军中集结（全员按已走进度折返回各自出发城） */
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
    const mid = await releaseRallyMember(client, rally, m, now, { forceReturn: true });
    if (mid) returnMarchIds.push(mid);
  }
  await client.query(
    `UPDATE alliance_rallies SET status = 'recalled', resolved_at = now() WHERE id = $1`,
    [rally.id],
  );
  return { affectedAccounts, returnMarchIds };
}

/** 成员退盟 / 被踢时：自动移出该联盟所有待命期集结（真实返程/本城退兵） */
export async function removeMemberFromGatheringRallies(
  client: pg.PoolClient,
  allianceId: string,
  accountId: string,
  now: Date = new Date(),
): Promise<Array<{ rallyId: string; status: RallyStatus }>> {
  const res = await client.query(
    `SELECT r.*, m.id AS m_id, m.account_id AS m_account_id, m.from_city_id AS m_from_city_id,
            m.from_x AS m_from_x, m.from_y AS m_from_y, m.troops AS m_troops, m.hero_id AS m_hero_id,
            m.initiator AS m_initiator, m.status AS m_status, m.gather_started_at AS m_gather_started_at,
            m.gather_arrive_at AS m_gather_arrive_at, m.joined_at AS m_joined_at
     FROM alliance_rally_members m
     JOIN alliance_rallies r ON r.id = m.rally_id
     WHERE r.alliance_id = $1 AND r.status = 'gathering' AND m.account_id = $2
     FOR UPDATE OF r`,
    [allianceId, accountId],
  );
  const changed: Array<{ rallyId: string; status: RallyStatus }> = [];
  for (const row of res.rows as Array<RallyRow & Record<string, unknown>>) {
    const member: RallyMemberRow = {
      id: row.m_id as string,
      rally_id: row.id,
      account_id: row.m_account_id as string,
      from_city_id: row.m_from_city_id as string,
      from_x: row.m_from_x as number,
      from_y: row.m_from_y as number,
      troops: row.m_troops as Partial<Record<TroopKind, number>>,
      hero_id: row.m_hero_id as string | null,
      initiator: row.m_initiator as string,
      status: (row.m_status === 'marching_to_rally' ? 'marching_to_rally' : 'arrived') as RallyMemberStatus,
      gather_started_at: row.m_gather_started_at as Date | null,
      gather_arrive_at: row.m_gather_arrive_at as Date | null,
      joined_at: row.m_joined_at as Date,
    };
    await releaseRallyMember(client, row, member, now);
    changed.push({ rallyId: row.id, status: row.status });
  }
  return changed;
}

/** 集合点分城易主 / 失去时：自动解散以该城为集合点的待命集结，全部成员返程回各自城池 */
export async function cleanupRalliesForLostRallyCity(
  client: pg.PoolClient,
  cityId: string,
  now: Date = new Date(),
): Promise<Array<{ allianceId: string; rallyId: string; affected: string[] }>> {
  const res = await client.query(
    `SELECT * FROM alliance_rallies WHERE rally_city_id = $1 AND status = 'gathering' FOR UPDATE`,
    [cityId],
  );
  const results: Array<{ allianceId: string; rallyId: string; affected: string[] }> = [];
  for (const rally of res.rows as RallyRow[]) {
    const affected = await disbandRallyTx(client, rally, 'disbanded', now, { forceReturn: true });
    await notifyAllianceRally(client, rally.alliance_id, rally.id, 'disbanded', 'disbanded');
    results.push({ allianceId: rally.alliance_id, rallyId: rally.id, affected });
  }
  return results;
}

/** 联盟解散前调用：解散全部待命集结并返程退兵；撤回全部行军中集结并生成返程行军 */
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
      for (const id of await disbandRallyTx(client, rally, 'disbanded', now)) affected.add(id);
    } else if (rally.status === 'marching') {
      const recalled = await recallRallyTx(client, rally, now);
      for (const id of recalled.affectedAccounts) affected.add(id);
    }
  }
  return [...affected];
}

/** 账号重置前清理其参战与创建的集结 */
export async function cleanupRalliesForAccountReset(client: pg.PoolClient, accountId: string): Promise<void> {
  const created = await client.query(
    `SELECT * FROM alliance_rallies WHERE creator_id = $1 AND status = 'gathering' FOR UPDATE`,
    [accountId],
  );
  for (const rally of created.rows as RallyRow[]) {
    await disbandRallyTx(client, rally, 'disbanded');
  }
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

export { loadAllianceRallyViews, loadRallyViewById, buildMyRalliesView } from './alliance-rally-view';
