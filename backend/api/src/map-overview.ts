// 世界小地图总览（v58，AISLG-160）：GET_MAP_OVERVIEW 返回全图城池点位 [x, y, side]，不含野地。
// 城池约万级（NPC 城为主），一次全量返回；归属按请求账号区分本方 / 他方。地图数据本就全服公开，
// 不做侦察门控；名城只标「未被占领」的那几座（被占领后归属按玩家城池口径）。

import type pg from 'pg';
import type { MapOverviewSide } from '../../common/src/protocol';
import { getFogEnabled } from '../../common/src/fog-config';
import { withFogRequest } from './fog-view';
import { type OverviewRow } from './fog-overview';
import { fogOverviewWithSites } from './fog-site-overview';
import { WORLD_SIZE } from '../../common/src/world';
import { respondError, respondOk } from './frames';
import { readPoolOf } from './pool-config';
import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';
import { parseMapOverviewRequest } from './map-overview-request';

/** 全图城池基础底表进程内缓存有效期（毫秒）：允许 5–10 秒内归属最终一致，换季时立即清空 */
export const MAP_OVERVIEW_CACHE_TTL_MS = 8_000;

/** 与请求者无关的全图城池底表行（仅含非野地） */
export interface BaseOverviewRow {
  x: number;
  y: number;
  kind: string;
  famous: boolean;
  owner_city_id: string | null;
  owner_account_id: string | null;
  owner_alliance_id: string | null;
}

type AllianceRelationSide = 'friendly' | 'hostile';

interface RequesterAllianceState {
  myAllianceId: string | null;
  relations: Map<string, AllianceRelationSide>;
}

let cacheGen = 0;
let cachedBase: { rows: BaseOverviewRow[]; expiresAt: number } | null = null;
let inflightBase: { gen: number; promise: Promise<BaseOverviewRow[]> } | null = null;

/** 清空全图城池基础底表缓存（换季 reset、单测隔离时调用；通过 generation 防止旧回源覆盖新缓存） */
export function resetMapOverviewCache(): void {
  cacheGen += 1;
  cachedBase = null;
  inflightBase = null;
}

/** 读取与请求者无关的全图城池基础底表（带短 TTL 缓存与 singleflight 并发回源合并） */
export async function loadMapOverviewBase(pool: pg.Pool, nowMs = Date.now()): Promise<BaseOverviewRow[]> {
  if (cachedBase && nowMs < cachedBase.expiresAt) {
    return cachedBase.rows;
  }
  if (inflightBase && inflightBase.gen === cacheGen) {
    return inflightBase.promise;
  }
  const gen = cacheGen;
  // 条件与 world_tiles 的局部索引（idx_world_tiles_city_kind）保持一致，避免扫描百万野地格
  const promise = pool
    .query(
      `SELECT wt.x, wt.y, wt.kind, (wt.npc -> 'famous') IS NOT NULL AS famous,
              wt.owner_city_id, c.account_id AS owner_account_id, am_o.alliance_id AS owner_alliance_id
       FROM world_tiles wt
       LEFT JOIN cities c ON c.id = wt.owner_city_id
       LEFT JOIN alliance_members am_o ON am_o.account_id = c.account_id
       WHERE wt.kind <> 'wilderness'
       ORDER BY wt.y, wt.x`,
    )
    .then((res) => {
      const rows = res.rows as BaseOverviewRow[];
      if (gen === cacheGen) {
        cachedBase = { rows, expiresAt: nowMs + MAP_OVERVIEW_CACHE_TTL_MS };
      }
      return rows;
    })
    .finally(() => {
      if (inflightBase?.promise === promise) {
        inflightBase = null;
      }
    });
  inflightBase = { gen, promise };
  return promise;
}

/** 轻量查询请求账号自身的联盟与外交关系（与原 SQL 同口径，含解除友好 24 小时冷却） */
async function loadRequesterAlliances(pool: pg.Pool, accountId: string | null): Promise<RequesterAllianceState> {
  const relations = new Map<string, AllianceRelationSide>();
  if (accountId === null) {
    return { myAllianceId: null, relations };
  }
  const res = await pool.query(
    `SELECT am_me.alliance_id AS my_alliance_id,
            CASE WHEN r.a_id = am_me.alliance_id THEN r.b_id ELSE r.a_id END AS other_alliance_id,
            CASE
              WHEN r.relation = 'friendly' THEN 'friendly'
              WHEN r.relation = 'hostile' THEN 'hostile'
              WHEN r.relation = 'neutral' AND r.no_attack_until > now() THEN 'friendly'
              ELSE NULL
            END AS relation
     FROM alliance_members am_me
     LEFT JOIN alliance_relations r ON r.a_id = am_me.alliance_id OR r.b_id = am_me.alliance_id
     WHERE am_me.account_id = $1`,
    [accountId],
  );
  let myAllianceId: string | null = null;
  for (const row of res.rows as Array<{
    my_alliance_id: string | null;
    other_alliance_id: string | null;
    relation: AllianceRelationSide | null;
  }>) {
    myAllianceId = row.my_alliance_id;
    if (row.other_alliance_id && row.relation) {
      relations.set(row.other_alliance_id, row.relation);
    }
  }
  return { myAllianceId, relations };
}

function isOrdinaryNpcRow(row: BaseOverviewRow): boolean {
  return row.kind === 'npc_city' && !row.famous;
}

/** 将底表行按请求账号的联盟关系拼装为 OverviewRow（保持与原 SQL 的 owner_is_ally / owner_relation 口径一致） */
function materializeOverviewRows(
  base: readonly BaseOverviewRow[],
  accountId: string | null,
  alliance: RequesterAllianceState,
  skipOrdinaryNpc = false,
): OverviewRow[] {
  const { myAllianceId, relations } = alliance;
  const rows: OverviewRow[] = [];
  for (let i = 0; i < base.length; i += 1) {
    const b = base[i];
    // 未开迷雾且要求省略普通 NPC 城时，在拼装归属关系前直接跳过（不改共享底表缓存）
    if (skipOrdinaryNpc && isOrdinaryNpcRow(b)) {
      continue;
    }
    const ownerAccount = b.owner_account_id;
    const isOwn = accountId !== null && ownerAccount === accountId;
    const sameAlliance = myAllianceId !== null && b.owner_alliance_id !== null && myAllianceId === b.owner_alliance_id;
    const ownerIsAlly = accountId !== null && ownerAccount !== null && !isOwn && sameAlliance;
    let ownerRelation: string;
    if (isOwn) {
      ownerRelation = 'own';
    } else if (sameAlliance) {
      ownerRelation = 'ally';
    } else if (myAllianceId !== null && b.owner_alliance_id !== null) {
      ownerRelation = relations.get(b.owner_alliance_id) ?? 'enemy';
    } else {
      ownerRelation = 'enemy';
    }
    rows.push({
      x: b.x,
      y: b.y,
      kind: b.kind,
      famous: b.famous,
      owner_city_id: b.owner_city_id,
      owner_account_id: ownerAccount,
      owner_is_ally: ownerIsAlly,
      owner_relation: ownerRelation,
    });
  }
  return rows;
}

export async function handleGetMapOverview(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data?: Record<string, unknown>,
): Promise<void> {
  const parsed = parseMapOverviewRequest(data);
  if (!parsed.ok) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const { includeNpc } = parsed;
  const accountId = (conn.accountId as string | null) ?? null;
  const pool = readPoolOf(ctx);
  const [base, alliance] = await Promise.all([
    loadMapOverviewBase(pool),
    loadRequesterAlliances(pool, accountId),
  ]);
  const fogPath = accountId !== null && getFogEnabled();
  // 迷雾开启时必须保留普通 NPC 行参与实时视野判定，避免漏出同格的历史玩家城快照；
  // 未开迷雾且 includeNpc=false 时可在拼装前直接跳过普通 NPC 行。
  const rows = materializeOverviewRows(base, accountId, alliance, !fogPath && !includeNpc);
  // v92（AISLG-224）：开启战争迷雾时按探索状态裁剪（同时维护探索位图）；关闭时与原来完全一致
  if (fogPath) {
    const fog = await withFogRequest(pool, accountId as string, (req) =>
      req.enabled ? fogOverviewWithSites(req, rows, { includeNpc }) : Promise.resolve(null),
    );
    if (fog) {
      respondOk(ctx.registry, conn, op, seq, {
        size: WORLD_SIZE,
        at: new Date().toISOString(),
        cities: fog.cities,
        exploredChunks: fog.exploredChunks,
        exploredPercent: fog.exploredPercent,
      });
      return;
    }
  }
  const cities: Array<[number, number, MapOverviewSide]> = [];
  for (const row of rows) {
    const side = overviewSide(row, accountId);
    if (side && (includeNpc || side !== 'npc')) {
      cities.push([row.x, row.y, side]);
    }
  }
  respondOk(ctx.registry, conn, op, seq, { size: WORLD_SIZE, at: new Date().toISOString(), cities });
}

/** 点位归属：玩家城池按城主区分本方 / 他方；NPC 城池区分普通与未被占领的名城 */
function overviewSide(row: OverviewRow, accountId: string | null): MapOverviewSide | null {
  if (row.kind === 'city') {
    if (!row.owner_account_id) {
      return null;
    }
    if (row.owner_account_id === accountId) {
      return 'own';
    }
    // v67（AISLG-182）：盟友（同一联盟）城池单独一类；v77（AISLG-195）再加友盟 / 敌对
    if (row.owner_relation === 'ally' || row.owner_relation === 'friendly' || row.owner_relation === 'hostile') {
      return row.owner_relation;
    }
    return row.owner_is_ally ? 'ally' : 'enemy';
  }
  if (row.kind === 'npc_city') {
    return row.famous ? 'famous' : 'npc';
  }
  return null;
}
