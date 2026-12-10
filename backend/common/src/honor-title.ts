// 展示称号（v119，AISLG-271）：把 season_honors 里的历史荣誉挑出**一个**挂在名字旁边。
// 规则（需求原文，别自己改）：
//   1. 每个账号只挂 1 个称号，自动挑选，不提供手动设置 / 隐藏；
//   2. 先比名次：冠军 > 亚军 > 季军 > 模型冠军（模型榜不发亚军 / 季军，它的第 1 名单独排在最后）；
//   3. 名次相同取赛季号大的（近的赛季优先）；
//   4. 再相同按榜种固定顺序：力量、领土、掠夺、战功、竞技场、将星塔、联盟、模型，其余榜种（探索、洛阳）排在其后。
// champion（有任意一个 rank = 1 的称号就是 true，含模型冠军 / 探索冠军 / 洛阳之主）：前端据此把名字标金色、
// 主城画金色描边；亚军 / 季军不算。称号与 champion 都不带任何数值效果，也不随换季清除
// （season_honors 不在 RESET_TABLES 里，见 season-tables.ts）。

import type pg from 'pg';

/** 账号的称号展示口径：displayTitle 为称号原文（中文，与 season_honors.title 一致），没有称号为 null */
export interface HonorTitleView {
  displayTitle: string | null;
  /** 是否有任意一个冠军称号（rank = 1；亚军 / 季军不算） */
  champion: boolean;
}

/** 没有称号的账号（验收要点 4） */
export const NO_HONOR_TITLE: HonorTitleView = { displayTitle: null, champion: false };

/**
 * 榜种固定顺序（第 4 条规则）：前三档名次都相同时按这个顺序取。
 * 列表外的榜种（目前只有 exploration 探索榜与 luoyang 洛阳之主）排在末尾，彼此按 season_honors.kind 字典序。
 */
export const HONOR_KIND_ORDER = ['power', 'territory', 'plunder', 'pvp', 'arena', 'starTower', 'alliance', 'model'] as const;

/** 一条荣誉（season_honors 的一行；kind 与 rank 见 season-archive.ts 的 writeHonors） */
export interface HonorRow {
  seasonId: number;
  kind: string;
  rank: number;
  title: string;
}

/** 名次档位：冠军 0、亚军 1、季军 2、模型冠军 3、其余 4（数值越小越优先） */
export function honorRankTier(kind: string, rank: number): number {
  if (rank === 1) {
    return kind === 'model' ? 3 : 0;
  }
  if (rank === 2) {
    return 1;
  }
  if (rank === 3) {
    return 2;
  }
  return 4;
}

/** 榜种档位：HONOR_KIND_ORDER 里的位置；列表外的排在其后 */
export function honorKindTier(kind: string): number {
  const index = (HONOR_KIND_ORDER as readonly string[]).indexOf(kind);
  return index >= 0 ? index : HONOR_KIND_ORDER.length;
}

/**
 * 从账号的全部荣誉里挑出展示的那一条（纯函数，规则见文件头）。
 * 顺序：名次档位 → 赛季号大的优先 → 榜种固定顺序。
 */
export function pickHonorTitle(rows: readonly HonorRow[]): HonorTitleView {
  let best: HonorRow | null = null;
  let champion = false;
  for (const row of rows) {
    if (row.rank === 1) {
      champion = true;
    }
    if (best === null || compareHonor(row, best) < 0) {
      best = row;
    }
  }
  if (best === null) {
    return { ...NO_HONOR_TITLE };
  }
  return { displayTitle: best.title, champion };
}

/** 荣誉排序：负数表示 a 更优先 */
function compareHonor(a: HonorRow, b: HonorRow): number {
  const byRank = honorRankTier(a.kind, a.rank) - honorRankTier(b.kind, b.rank);
  if (byRank !== 0) {
    return byRank;
  }
  if (a.seasonId !== b.seasonId) {
    return b.seasonId - a.seasonId;
  }
  const byKind = honorKindTier(a.kind) - honorKindTier(b.kind);
  if (byKind !== 0) {
    return byKind;
  }
  return a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0;
}

/**
 * 批量取账号的展示称号（一次查询，按账号分组后在同一进程内挑选）。
 * 聊天 / 排行榜 / 名人堂 / 地块详情 / 个人信息共用，缺省的账号不在 Map 里，按 NO_HONOR_TITLE 处理。
 */
export async function loadHonorTitles(
  db: pg.Pool | pg.PoolClient,
  accountIds: readonly string[],
): Promise<Map<string, HonorTitleView>> {
  const ids = [...new Set(accountIds.filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) {
    return new Map();
  }
  const res = await db.query(
    `SELECT account_id, season_id, kind, rank, title FROM season_honors WHERE account_id = ANY($1::uuid[])`,
    [ids],
  );
  const grouped = new Map<string, HonorRow[]>();
  for (const row of res.rows as Array<{ account_id: string; season_id: number; kind: string; rank: number; title: string }>) {
    const list = grouped.get(row.account_id) ?? [];
    list.push({ seasonId: Number(row.season_id), kind: row.kind, rank: Number(row.rank), title: row.title });
    grouped.set(row.account_id, list);
  }
  const out = new Map<string, HonorTitleView>();
  for (const [accountId, rows] of grouped) {
    out.set(accountId, pickHonorTitle(rows));
  }
  return out;
}

/** 取单个账号的展示称号（登录 / GET_SEASON 这类只要本人的地方用） */
export async function loadHonorTitle(
  db: pg.Pool | pg.PoolClient,
  accountId: string,
): Promise<HonorTitleView> {
  const map = await loadHonorTitles(db, [accountId]);
  return map.get(accountId) ?? { ...NO_HONOR_TITLE };
}

/** Map 里取一条，取不到按「没有称号」处理 */
export function honorTitleOf(
  titles: ReadonlyMap<string, HonorTitleView> | undefined,
  accountId: string | null | undefined,
): HonorTitleView {
  if (!accountId) {
    return NO_HONOR_TITLE;
  }
  return titles?.get(accountId) ?? NO_HONOR_TITLE;
}

/** 名次档位的 SQL 表达式（与 honorRankTier 同口径，供地图一次查询里挑称号用） */
export const HONOR_RANK_TIER_SQL = (kind: string, rank: string): string =>
  `CASE WHEN ${rank} = 1 AND ${kind} <> 'model' THEN 0 WHEN ${rank} = 2 THEN 1 WHEN ${rank} = 3 THEN 2 WHEN ${kind} = 'model' THEN 3 ELSE 4 END`;

/**
 * 榜种档位的 SQL 表达式。列表外的榜种按 kind 字典序排在末尾（与 compareHonor 的兜底一致）。
 */
export const HONOR_KIND_TIER_SQL = (kind: string): string =>
  `CASE ${kind} ${HONOR_KIND_ORDER.map((value, index) => `WHEN '${value}' THEN ${index}`).join(' ')} ELSE ${HONOR_KIND_ORDER.length} END`;

/**
 * 地块查询里给占领者取展示称号与 champion 的联表片段（行里读 owner_display_title / owner_champion）。
 * accountExpr 是占领者账号 id 的 SQL 表达式（如 c.account_id）；无占领者时两个别名都是 null / false。
 */
export function honorTitleJoinSql(accountExpr: string, titleAlias = 'owner_display_title', championAlias = 'owner_champion'): string {
  return `LEFT JOIN LATERAL (
    SELECT h.title AS ${titleAlias}
    FROM season_honors h
    WHERE h.account_id = ${accountExpr}
    ORDER BY ${HONOR_RANK_TIER_SQL('h.kind', 'h.rank')}, h.season_id DESC, ${HONOR_KIND_TIER_SQL('h.kind')}, h.kind
    LIMIT 1
  ) honor_title ON true
  LEFT JOIN LATERAL (
    SELECT true AS ${championAlias}
    FROM season_honors h
    WHERE h.account_id = ${accountExpr} AND h.rank = 1
    LIMIT 1
  ) honor_champion ON true`;
}