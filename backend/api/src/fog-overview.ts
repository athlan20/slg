// 小地图总览的迷雾裁剪（AISLG-224 第四步）：只在 fog_enabled 开启时调用，关闭时 map-overview.ts 原样输出。
// 显示规则（需求第四节）：
// - 实时视野内的城（含自己、盟友）按现有归属着色；
// - 战力榜前 20 名的主城始终显示一个点（分城不公开）；
// - 已探索的城按上次看到的归属显示（NPC 城照给）；未探索的城不显示；
// - 8 座名城未探索时在锚点上显示 famous_rumor（锚点不是真实坐标），探索后显示真实位置与归属。
import { FAMOUS_CITY_NAMES, famousAnchors } from '../../common/src/famous-city';
import { WORLD_SIZE } from '../../common/src/world';
import type { MapOverviewSide } from '../../common/src/protocol';
import { createVisionIndex, exploredPercentOf, isCellExplored, FOG_POWER_TOP_N, type VisionIndex } from '../../common/src/fog';
import { loadSeenCities } from '../../common/src/fog-db';
import type { FogRequest } from './fog-view';
import { isFriendlyRelation, relationsOf } from './fog-view';

/** 小地图查询的一行（map-overview.ts 的 SQL 输出） */
export interface OverviewRow {
  x: number;
  y: number;
  kind: string;
  famous: boolean;
  owner_city_id: string | null;
  owner_account_id: string | null;
  owner_is_ally: boolean;
  owner_relation: string | null;
}

export interface FogOverview {
  cities: Array<[number, number, MapOverviewSide]>;
  exploredChunks: string;
  exploredPercent: number;
}

export interface FogOverviewOptions {
  /** 合并遗迹 / 名将处所后再排序时可设为 false，避免对万级数组重复排序 */
  sort?: boolean;
  /** 可选复用已构建的视野空间索引 */
  vision?: VisionIndex;
  /** 是否返回普通 NPC 城点位（side=npc，v174 AISLG-384）；缺省 true，false 仅在最终输出时省略 */
  includeNpc?: boolean;
}

/** 战力榜前 N 名的主城（最新一份榜单快照；分城不算） */
async function powerTopCityIds(req: FogRequest): Promise<Set<string>> {
  const res = await req.client.query(
    `SELECT c.id FROM leaderboard_snapshots s
     JOIN cities c ON c.account_id = s.account_id
     WHERE s.kind = 'power' AND s.rank <= $1
       AND s.computed_at = (SELECT max(computed_at) FROM leaderboard_snapshots WHERE kind = 'power')
       AND c.created_at = (SELECT min(c2.created_at) FROM cities c2 WHERE c2.account_id = c.account_id)`,
    [FOG_POWER_TOP_N],
  );
  return new Set((res.rows as Array<{ id: string }>).map((row) => row.id));
}

/** 实时 / 公开归属的 side（与未开迷雾时 overviewSide 同口径） */
function liveSide(row: OverviewRow, accountId: string): MapOverviewSide | null {
  if (row.kind === 'city') {
    if (!row.owner_account_id) {
      return null;
    }
    if (row.owner_account_id === accountId) {
      return 'own';
    }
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

const RELATION_SIDE: Record<string, MapOverviewSide> = {
  self: 'own',
  ally: 'ally',
  friendly: 'friendly',
  hostile: 'hostile',
  neutral: 'enemy',
};

export async function fogOverview(
  req: FogRequest,
  rows: readonly OverviewRow[],
  opts: FogOverviewOptions = {},
): Promise<FogOverview> {
  const includeNpc = opts.includeNpc !== false;
  const seen = await loadSeenCities(req.client, req.accountId, includeNpc);
  const seenOwners: string[] = [];
  for (const row of seen.values()) {
    if (row.kind === 'city' && row.ownerAccountId !== null) {
      seenOwners.push(row.ownerAccountId);
    }
  }
  const relations = await relationsOf(req.client, req.accountId, seenOwners);
  const hqCityIds = await powerTopCityIds(req);
  // 名城登记只查一次，兼用于快照分类与未探索锚点
  const famousRows = (await req.client.query(`SELECT name, x, y FROM famous_cities`)).rows as Array<{
    name: string;
    x: number;
    y: number;
  }>;
  const famousRegistered = new Set<string>(famousRows.map((famous) => `${famous.x},${famous.y}`));
  const famousRowAt = new Map<string, OverviewRow>();
  const vision = opts.vision ?? req.vision ?? createVisionIndex(req.sources);
  // 友盟 / 同盟的城池格实时可见（只这一格，口径同 fog-view 的 isLiveTile）
  const live = (x: number, y: number, row?: OverviewRow): boolean =>
    vision.has(x, y) || (row !== undefined && row.kind === 'city' && isFriendlyRelation(row.owner_relation));
  const points: Array<[number, number, MapOverviewSide]> = [];
  const emitted = new Set<string>();
  // 1. 实时视野内的城、战力榜前 20 的主城：按当前状态（它们始终可见）
  for (const row of rows) {
    const key = famousRegistered.size > 0 ? `${row.x},${row.y}` : '';
    if (key && famousRegistered.has(key)) {
      famousRowAt.set(key, row);
    }
    if (live(row.x, row.y, row) || (row.owner_city_id !== null && hqCityIds.has(row.owner_city_id))) {
      const side = liveSide(row, req.accountId);
      if (side) {
        if (includeNpc || side !== 'npc') {
          points.push([row.x, row.y, side]);
        }
        // 即使普通 NPC 城被裁剪也要登记已实时看到，避免同格历史快照（如玩家城变 NPC 前的旧归属）漏出来
        emitted.add(key || `${row.x},${row.y}`);
      }
    }
  }
  // 2. 其余已探索的城：以上次看到的快照为准（迁走、易主、变成城池都不外露，直到再次进入视野）
  for (const snapshot of seen.values()) {
    const key = `${snapshot.x},${snapshot.y}`;
    if (emitted.has(key) || live(snapshot.x, snapshot.y)) {
      continue;
    }
    // 快照只在“看到过”时写入；地图格子按区块探索位图显示，这里同口径：区块未探索的城不显示
    // （友盟 / 同盟的城池格实时可见期间写入的快照，关系结束后不应继续出现在小地图上）
    if (!isCellExplored(req.bits, snapshot.x, snapshot.y)) {
      continue;
    }
    if (snapshot.kind === 'npc_city') {
      const side = famousRegistered.has(key) ? 'famous' : 'npc';
      if (includeNpc || side !== 'npc') {
        points.push([snapshot.x, snapshot.y, side]);
      }
    } else if (snapshot.kind === 'city' && snapshot.ownerAccountId) {
      const rel = relations.get(snapshot.ownerAccountId);
      points.push([snapshot.x, snapshot.y, RELATION_SIDE[rel?.relation ?? 'neutral'] ?? 'enemy']);
    }
  }
  // 3. 名城锚点：未探索（真实位置不知道）时显示大致方位；探索后由第 2 步的快照显示真实位置
  const anchors = famousAnchors(WORLD_SIZE);
  for (const famous of famousRows) {
    const index = (FAMOUS_CITY_NAMES as readonly string[]).indexOf(famous.name);
    const anchor = index >= 0 ? anchors[index] : undefined;
    if (!anchor) {
      continue;
    }
    // 名城格若是友盟 / 同盟的城池，实时可见，不再在锚点上画大致方位
    if (
      !isCellExplored(req.bits, famous.x, famous.y) &&
      !live(famous.x, famous.y, famousRowAt.get(`${famous.x},${famous.y}`))
    ) {
      points.push([anchor.x, anchor.y, 'famous_rumor']);
    }
  }
  if (opts.sort !== false) {
    points.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  }
  return {
    cities: points,
    exploredChunks: Buffer.from(req.bits).toString('base64'),
    exploredPercent: exploredPercentOf(req.bits),
  };
}
