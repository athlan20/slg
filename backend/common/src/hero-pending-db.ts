// 全服唯一名将的当季待领取资格（v172，AISLG-365）：满 3 名发不下时由奖励事务生成，
// 绑定账号 / 名将 / 来源 / 获奖时间 / 赛季；待领取期间独占保留全服唯一资格，不占已持有数量，
// 换季清空（season-tables RESET）。锁序统一为：账号咨询锁 → 名将咨询锁 → 待领取行。
import type pg from 'pg';
import { famousSourceLabel, famousHeroDefByName } from './hero';
import { uniqueSkillViewOf } from './hero-unique-skill';
import type { FamousPendingClaimView } from './protocol-hero';

type Queryable = pg.Pool | pg.PoolClient;

export interface HeroPendingGrantRow {
  id: string;
  account_id: string;
  hero_name: string;
  source: string;
  source_detail: Record<string, unknown>;
  season_id: number;
  awarded_at: Date;
  created_at: Date;
}

/** 账号级名将授予 / 领取咨询锁（同一账号的持有计数、直接授予、待领预留与领取串行） */
export async function lockHeroAccount(client: pg.PoolClient, accountId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`hero_account:${accountId}`]);
}

/** 全服唯一名将维度的咨询锁（同一名将的归属 / 预留 / 领取串行；必须在账号锁之后获取） */
export async function lockHeroName(client: pg.PoolClient, heroName: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`hero_famous_name:${heroName}`]);
}

export async function loadPendingGrantByName(
  q: Queryable,
  heroName: string,
  forUpdate = false,
): Promise<HeroPendingGrantRow | null> {
  const res = await q.query(
    `SELECT * FROM hero_pending_grants WHERE hero_name = $1${forUpdate ? ' FOR UPDATE' : ''}`,
    [heroName],
  );
  return res.rowCount ? (res.rows[0] as HeroPendingGrantRow) : null;
}

export async function loadPendingGrantForAccount(
  q: Queryable,
  accountId: string,
  heroName: string,
  forUpdate = false,
): Promise<HeroPendingGrantRow | null> {
  const res = await q.query(
    `SELECT * FROM hero_pending_grants WHERE account_id = $1 AND hero_name = $2${forUpdate ? ' FOR UPDATE' : ''}`,
    [accountId, heroName],
  );
  return res.rowCount ? (res.rows[0] as HeroPendingGrantRow) : null;
}

/** 生成待领取资格（调用方已在同一事务内持有账号锁 → 名将锁并确认满员/未占有/未预留）；冲突返回 null */
export async function reservePendingHeroGrant(
  client: pg.PoolClient,
  args: {
    accountId: string;
    heroName: string;
    source: string;
    seasonId: number;
    sourceDetail?: Record<string, unknown>;
    awardedAt?: Date;
  },
): Promise<HeroPendingGrantRow | null> {
  const res = await client.query(
    `INSERT INTO hero_pending_grants (account_id, hero_name, source, source_detail, season_id, awarded_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, COALESCE($6, now()))
     ON CONFLICT DO NOTHING
     RETURNING *`,
    [
      args.accountId,
      args.heroName,
      args.source,
      JSON.stringify(args.sourceDetail ?? {}),
      args.seasonId,
      args.awardedAt ?? null,
    ],
  );
  return res.rowCount ? (res.rows[0] as HeroPendingGrantRow) : null;
}

/** 核销资格（领取事务内，发将成功后；返回是否确实删除了一行） */
export async function deletePendingGrant(client: pg.PoolClient, id: string): Promise<boolean> {
  const res = await client.query(`DELETE FROM hero_pending_grants WHERE id = $1`, [id]);
  return (res.rowCount ?? 0) > 0;
}

function pendingGrantView(
  row: HeroPendingGrantRow & { end_at: Date },
  canClaim: boolean,
): FamousPendingClaimView | null {
  const def = famousHeroDefByName(row.hero_name);
  if (!def || def.source.kind === 'wild') {
    return null;
  }
  return {
    id: row.id,
    heroName: row.hero_name,
    source: row.source,
    sourceLabel: famousSourceLabel(def.source),
    awardedAt: row.awarded_at.toISOString(),
    expiresAt: row.end_at.toISOString(),
    seasonId: Number(row.season_id),
    uniqueSkill: uniqueSkillViewOf(def.name),
    canClaim,
  };
}

/** 账号当前赛季的待领取资格（按获奖时间升序，玩家自选领取顺序）；过期 / 非本季不返回 */
export async function loadPendingClaimViews(
  q: Queryable,
  accountId: string,
  canClaim: boolean,
): Promise<FamousPendingClaimView[]> {
  const res = await q.query(
    `SELECT p.*, s.end_at
     FROM hero_pending_grants p
     JOIN seasons s ON s.id = p.season_id
      AND s.status = 'active'
      AND s.id = (SELECT id FROM seasons WHERE status = 'active' ORDER BY id DESC LIMIT 1)
     WHERE p.account_id = $1
     ORDER BY p.awarded_at, p.hero_name`,
    [accountId],
  );
  const views: FamousPendingClaimView[] = [];
  for (const row of res.rows as Array<HeroPendingGrantRow & { end_at: Date }>) {
    const view = pendingGrantView(row, canClaim);
    if (view) {
      views.push(view);
    }
  }
  return views;
}
