// 武将的数据库存取（v36，AISLG-114/115/116；v54 AISLG-144 加点 / 历练 / 赏赐 / 洗点）；API（查询 /
// 招募 / 解雇 / 城守 / 出征校验）与 Worker（俸禄 / 战斗加成与经验 / 名将授予 / 历练结算）共用。
// 酒馆候选按 refreshed_at 惰性刷新（读取时过期才重摇，无后台任务）；v104（AISLG-245）名将唯一性：
// 37 名在野名将只到「同一账号不能有两个」（famous_heroes 主键 (name, owner_account_id) + ON CONFLICT），
// 黄巾 / 势力首领 8 名仍全服唯一（部分唯一索引 + 授予前先查）。培养相关的每日计数在 hero-growth-db.ts。
// v120（AISLG-272）：行 → 视图的纯组装（heroView / buildFamousClaims 与属性读取）拆到 hero-view.ts。

import pg from 'pg';
import { scaledMs } from './time-scale';
import {
  applyHeroExp,
  heroPointsPerLevel,
  famousSourceKey,
  famousSourceLabel,
  heroBattleBonus,
  normalHeroCap,
  recruitCost,
  rollFamousAttrs,
  rollNormalHero,
  rollUniqueFamousAttrs,
  TAVERN_CANDIDATE_COUNT,
  TAVERN_REFRESH_HOURS,
  FAMOUS_HERO_CAP,
  isUniqueFamousHero,
  type FamousHeroDef,
  type HeroAttrs,
  type HeroBattleBonus,
} from './hero';
import { initialLoyalty } from './hero-loyalty';
import { rollHeroSpecialty, type HeroSpecialty } from './hero-specialty';
// v120（AISLG-272）：唯一名将专属特技——常驻部分 / 条件部分与战报的触发快照
import { uniqueSkillConditionMet, uniqueSkillOf, uniqueSkillViewOf, type UniqueSkillFoe } from './hero-unique-skill';
// v120（AISLG-272）：行 → 视图的纯组装拆到 hero-view.ts（本文件已接近 500 行上限），
// 这里原名再导出，现有 import 与单测不用改。
import { buildFamousClaims, heroAttrs, type FamousClaimRow, type WildTileRow } from './hero-view';
import { loadPendingGrantByName, lockHeroAccount, lockHeroName } from './hero-pending-db';

export { buildFamousClaims, heroAttrs, heroBaseAttrs, heroView, usedToday } from './hero-view';
export type { FamousClaimRow, WildTileRow } from './hero-view';
import type { FamousClaimView, HeroCandidateView } from './protocol-hero';

type Queryable = pg.Pool | pg.PoolClient;
type Writer = pg.PoolClient;

/** account_heroes 行（v54：base_* 为初始属性，洗点还原到它；free_points 为未分配点数；train_* 为历练中） */
export interface AccountHeroRow {
  specialty?: HeroSpecialty | null;
  id: string;
  account_id: string;
  name: string;
  famous: boolean;
  lead: number;
  force: number;
  wit: number;
  base_lead: number;
  base_force: number;
  base_wit: number;
  free_points: number;
  level: number;
  exp: number;
  arrears: boolean;
  salary_at: Date;
  wounded_until: Date | null;
  train_until: Date | null;
  train_tier: number | null;
  train_exp: number | null;
  gift_day: string | null;
  gift_count: number;
  reset_day: string | null;
  reset_count: number;
  /** v86（AISLG-211）：施计冷却截止（施计后 1 小时基准随缩放）；从未施计为 null */
  stratagem_cooldown_until?: Date | null;
  /** v94（AISLG-228）：忠诚度（只有在野名将非 null）；loyalty_at 为自然下降的结算锚点 */
  loyalty: number | null;
  loyalty_at: Date | null;
  loyalty_warned: boolean;
  /** 欠饷每小时 −1 的上次扣减锚点（欠饷开始时起算） */
  loyalty_arrears_at: Date | null;
  /** 被俘：胜方账号 id 与囚禁截止（均非 null 才是被俘中） */
  captured_by: string | null;
  captured_until: Date | null;
  created_at: Date;
}

/** 带忠诚度的武将（在野名将）是否处于被俘囚禁中（captured_by 与截止时刻都在） */
export function isCaptive(row: Pick<AccountHeroRow, 'captured_by' | 'captured_until'>): boolean {
  return row.captured_by !== null && row.captured_until !== null;
}

/** 账号全部武将（按获得先后） */
export async function loadHeroes(q: Queryable, accountId: string): Promise<AccountHeroRow[]> {
  const res = await q.query(`SELECT * FROM account_heroes WHERE account_id = $1 ORDER BY created_at, id`, [accountId]);
  return res.rows as AccountHeroRow[];
}

export async function loadHero(q: Queryable, heroId: string, forUpdate = false): Promise<AccountHeroRow | null> {
  const res = await q.query(`SELECT * FROM account_heroes WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [heroId]);
  return res.rowCount ? (res.rows[0] as AccountHeroRow) : null;
}

/** 必须在锁住武将行后独立执行，让等待锁的请求看到上一笔事务刚提交的行军。 */
export async function loadMarchHeroUsage(q: Queryable, accountId: string, heroId: string) {
  const res = await q.query<{ now: Date; busy: boolean; guarding: boolean }>(
    `SELECT now() AS now,
       (EXISTS (SELECT 1 FROM marches WHERE account_id = $1 AND hero_id = $2 AND status = 'marching')
        OR EXISTS (SELECT 1 FROM alliance_rally_members m JOIN alliance_rallies r ON r.id = m.rally_id
                   WHERE m.account_id = $1 AND m.hero_id = $2 AND r.status IN ('gathering', 'marching'))) AS busy,
       EXISTS (SELECT 1 FROM cities WHERE account_id = $1 AND guard_hero_id = $2) AS guarding`,
    [accountId, heroId],
  );
  return res.rows[0];
}

/** 随行占用：hero_id → 行军 id（status='marching'，含返程；v167 起亦含待命/行军中的集结） */
export async function heroBusyMarchMap(q: Queryable, accountId: string): Promise<Map<string, string>> {
  const res = await q.query(
    `SELECT id, hero_id FROM marches WHERE account_id = $1 AND status = 'marching' AND hero_id IS NOT NULL`,
    [accountId],
  );
  const map = new Map<string, string>();
  for (const row of res.rows as Array<{ id: string; hero_id: string }>) {
    map.set(row.hero_id, row.id);
  }
  const rallyRes = await q.query(
    `SELECT m.rally_id, m.hero_id
     FROM alliance_rally_members m
     JOIN alliance_rallies r ON r.id = m.rally_id
     WHERE m.account_id = $1 AND m.hero_id IS NOT NULL AND r.status IN ('gathering', 'marching')`,
    [accountId],
  );
  for (const row of rallyRes.rows as Array<{ rally_id: string; hero_id: string }>) {
    map.set(row.hero_id, `rally:${row.rally_id}`);
  }
  return map;
}

/** 城守占用：hero_id → 城名 id 与 城名 id → hero_id 双向视图 */
export async function heroGuardMaps(
  q: Queryable,
  accountId: string,
): Promise<{ heroToCity: Map<string, string>; cityToHero: Map<string, string> }> {
  const res = await q.query(`SELECT id, guard_hero_id FROM cities WHERE account_id = $1 AND guard_hero_id IS NOT NULL`, [
    accountId,
  ]);
  const heroToCity = new Map<string, string>();
  const cityToHero = new Map<string, string>();
  for (const row of res.rows as Array<{ id: string; guard_hero_id: string }>) {
    heroToCity.set(row.guard_hero_id, row.id);
    cityToHero.set(row.id, row.guard_hero_id);
  }
  return { heroToCity, cityToHero };
}

/** 酒馆候选刷新周期（毫秒，已按时间缩放折算） */
export function tavernRefreshMs(): number {
  return scaledMs(TAVERN_REFRESH_HOURS * 3_600_000);
}

/**
 * 酒馆候选（惰性刷新；v87 AISLG-217：账号只有一份，cityId 固定为主城 id）：候选不存在或已过期
 * （refreshed_at + 4 小时基准 ≤ now）时重摇一批（3 名），同一事务内 DELETE + INSERT。
 * 主城酒馆未建（tavernLevel ≤ 0）时返回空数组（不落库）。
 */
export async function loadTavernCandidates(
  client: Writer,
  cityId: string,
  tavernLevel: number,
): Promise<HeroCandidateView[]> {
  if (tavernLevel <= 0) {
    return [];
  }
  const refreshMs = tavernRefreshMs();
  const res = await client.query(
    `SELECT * FROM tavern_candidates WHERE city_id = $1 AND refreshed_at > now() - make_interval(secs => $2) ORDER BY id`,
    [cityId, refreshMs / 1000],
  );
  if (res.rowCount === TAVERN_CANDIDATE_COUNT) {
    return (res.rows as TavernCandidateRow[]).map((row) => candidateView(row));
  }
  // 过期或缺失：重摇一批（招募中的旧候选随批失效——招募按 id 原子扣减，不会重复买到）
  await client.query(`DELETE FROM tavern_candidates WHERE city_id = $1`, [cityId]);
  const batch = Array.from({ length: TAVERN_CANDIDATE_COUNT }, () => rollNormalHero(Math.random));
  const ins = await client.query(
    `INSERT INTO tavern_candidates (city_id, name, lead, force, wit)
     SELECT $1, n, l, f, w FROM unnest($2::text[], $3::int[], $4::int[], $5::int[]) AS t(n, l, f, w)
     RETURNING id, name, lead, force, wit, refreshed_at`,
    [cityId, batch.map((h) => h.name), batch.map((h) => h.lead), batch.map((h) => h.force), batch.map((h) => h.wit)],
  );
  // 与读取分支同序（ORDER BY id），首次刷新与后续读取返回顺序一致
  return (ins.rows as TavernCandidateRow[]).sort((a, b) => (a.id < b.id ? -1 : 1)).map((row) => candidateView(row));
}

interface TavernCandidateRow {
  id: string;
  city_id: string;
  name: string;
  lead: number;
  force: number;
  wit: number;
  refreshed_at: Date;
}

function candidateView(row: TavernCandidateRow): HeroCandidateView {
  return {
    id: row.id,
    name: row.name,
    lead: row.lead,
    force: row.force,
    wit: row.wit,
    cost: recruitCost({ lead: row.lead, force: row.force, wit: row.wit }),
    refreshedAt: row.refreshed_at.toISOString(),
  };
}

/** 新建武将（招募 / 名将授予共用）：初始属性同时记为洗点基准 */
export async function insertHero(
  client: Writer,
  accountId: string,
  hero: { name: string; famous: boolean; lead: number; force: number; wit: number; loyalty?: number | null },
  rng: () => number = Math.random,
): Promise<AccountHeroRow> {
  // v94（AISLG-228）：忠诚度非 null 时锚点为入队时刻（招揽即起算）
  const ins = await client.query(
    `INSERT INTO account_heroes (account_id, name, famous, lead, force, wit, base_lead, base_force, base_wit, specialty, loyalty, loyalty_at)
     VALUES ($1, $2, $3, $4, $5, $6, $4, $5, $6, $7, $8, CASE WHEN $8::int IS NULL THEN NULL ELSE now() END) RETURNING *`,
    [
      accountId, hero.name, hero.famous, hero.lead, hero.force, hero.wit,
      hero.famous ? null : rollHeroSpecialty(rng),
      hero.loyalty ?? null,
    ],
  );
  return ins.rows[0] as AccountHeroRow;
}

/** 解雇：直接删除（名将的 famous_heroes 归属行随外键级联删除 → 该账号可重新获得） */
export async function deleteHero(client: Writer, heroId: string): Promise<void> {
  await client.query(`DELETE FROM account_heroes WHERE id = $1`, [heroId]);
}

/** 名将授予尝试结果（待领取逻辑据此区分满员与其他原因；v172，AISLG-365） */
export type FamousGrantAttempt =
  | { status: 'granted'; hero: AccountHeroRow }
  | { status: 'cap_full' }
  | { status: 'taken' }
  | { status: 'reserved' };

/**
 * 尝试授予名将（核心实现；调用方事务内）：
 * - 锁序：账号咨询锁 → 全服唯一名将咨询锁（在野名将只取账号锁）；
 * - 在野名将：唯一性只到「同一账号不能有两个」——famous_heroes 主键 + ON CONFLICT；
 * - 黄巾 3 / 势力首领 5：先查同名归属与待领取预留（待领取期间独占保留全服唯一资格），
 *   再查本账号名将上限 3，最后插入并由 uq_famous_heroes_sole_owner 兜底；
 * - 唯一性检查在满员检查之前，确保「已被占有 / 已被预留」不会被误判为满员待领；
 * - opts.allowPendingId：领取流程核销自己已锁定的待领资格时放行该行（仍校验归属）。
 */
export async function attemptGrantFamousHero(
  client: Writer,
  accountId: string,
  def: FamousHeroDef,
  attrs?: HeroAttrs,
  opts?: { allowPendingId?: string },
): Promise<FamousGrantAttempt> {
  const unique = isUniqueFamousHero(def);
  await lockHeroAccount(client, accountId);
  if (unique) {
    await lockHeroName(client, def.name);
    const taken = await client.query(`SELECT 1 FROM famous_heroes WHERE name = $1`, [def.name]);
    if (taken.rowCount) {
      return { status: 'taken' };
    }
    const pending = await loadPendingGrantByName(client, def.name);
    if (pending) {
      if (pending.id !== opts?.allowPendingId || pending.account_id !== accountId) {
        return { status: 'reserved' };
      }
    } else if (opts?.allowPendingId) {
      return { status: 'reserved' };
    }
  }
  const count = await client.query(
    `SELECT count(*)::int AS n FROM account_heroes WHERE account_id = $1 AND famous`,
    [accountId],
  );
  if ((count.rows[0] as { n: number }).n >= FAMOUS_HERO_CAP) {
    return { status: 'cap_full' };
  }
  // v120（AISLG-272；v158）：8 名唯一名将的统率随机 60–75（武力 / 智力仍 45–65）；37 名在野名将三项仍 45–65
  const rolled = attrs
    ?? (uniqueSkillOf(def.name) ? rollUniqueFamousAttrs(Math.random) : rollFamousAttrs(Math.random));
  // v94（AISLG-228；v158）：在野名将带忠诚度 100，黄巾 / 势力首领名将为 null
  const hero = await insertHero(client, accountId, { name: def.name, famous: true, ...rolled, loyalty: initialLoyalty(def.name) });
  // 不带冲突目标：主键 (name, owner_account_id)（本账号已有）与部分唯一索引（非在野名将已有）都覆盖
  const claim = await client.query(
    `INSERT INTO famous_heroes (name, source, hero_id, owner_account_id)
     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING name`,
    [def.name, famousSourceKey(def.source), hero.id, accountId],
  );
  if (!claim.rowCount) {
    await deleteHero(client, hero.id);
    return { status: 'taken' };
  }
  return { status: 'granted', hero };
}

/**
 * 授予名将（兼容旧调用方；只返回新武将或 null）。需要区分满员 / 已占有 / 已预留时用 attemptGrantFamousHero。
 */
export async function grantFamousHero(
  client: Writer,
  accountId: string,
  def: FamousHeroDef,
  attrs?: HeroAttrs,
): Promise<AccountHeroRow | null> {
  const outcome = await attemptGrantFamousHero(client, accountId, def, attrs);
  return outcome.status === 'granted' ? outcome.hero : null;
}

/**
 * 全部名将的归属视图（未被获得的也列出）：按名将聚合——owner_count 为全服拥有人数，granted_at 取最早一次，
 * username 仅供非在野名将使用（在野名将的展示口径是人数，见 buildFamousClaims）。
 */
export async function loadFamousClaims(q: Queryable): Promise<FamousClaimView[]> {
  const res = await q.query(
    `SELECT f.name,
            count(*)::int AS owner_count,
            min(f.granted_at) AS granted_at,
            (array_agg(a.username ORDER BY f.granted_at, f.owner_account_id))[1] AS username
     FROM famous_heroes f JOIN accounts a ON a.id = f.owner_account_id
     GROUP BY f.name`,
  );
  const wild = await q.query(`SELECT wild_hero, x, y, level FROM world_tiles WHERE wild_hero IS NOT NULL`);
  return buildFamousClaims(res.rows as FamousClaimRow[], wild.rows as WildTileRow[]);
}

/** 某座城的城守（未任命返回 null） */
export async function loadCityGuard(q: Queryable, cityId: string): Promise<AccountHeroRow | null> {
  const res = await q.query(
    `SELECT h.* FROM cities c JOIN account_heroes h ON h.id = c.guard_hero_id WHERE c.id = $1`,
    [cityId],
  );
  return res.rowCount ? (res.rows[0] as AccountHeroRow) : null;
}

/** 任命 / 撤换城守：先清该武将原有的城守（一名武将至多守一城），heroId=null 撤任 */
export async function assignCityGuard(client: Writer, cityId: string, heroId: string | null): Promise<void> {
  if (heroId) {
    await client.query(`UPDATE cities SET guard_hero_id = NULL WHERE guard_hero_id = $1`, [heroId]);
  }
  await client.query(`UPDATE cities SET guard_hero_id = $2 WHERE id = $1`, [cityId, heroId]);
}

/**
 * 战斗加成（Worker 结算用）：武将行 + 部队规模 → 引擎可用的加成；无武将为 null。
 * v120（AISLG-272）：唯一名将带专属特技——常驻部分总是生效，条件部分只在战斗对象是势力老巢 /
 * 势力城 / 这家势力的围城军 / 黄巾（营地或老巢）时触发（foe 由各战斗出口给出；竞技场与将星塔
 * 不传，不触发）。特技跟着武将走：被俘 / 转手后只看行里的 name，不另存状态。
 */
export function battleBonusOf(
  row: AccountHeroRow | null,
  troopCount: number,
  foe?: UniqueSkillFoe | null,
): HeroBattleBonus | null {
  if (!row) {
    return null;
  }
  const bonus = heroBattleBonus(heroAttrs(row), troopCount);
  const uniqueSkill = row.famous ? uniqueSkillOf(row.name) : null;
  return {
    ...bonus,
    specialty: row.famous ? null : row.specialty ?? null,
    specialtyScale: bonus.scale,
    uniqueSkill: uniqueSkill ? uniqueSkillViewOf(row.name) : null,
    uniqueSkillScale: bonus.scale,
    uniqueSkillTriggered: uniqueSkillConditionMet(uniqueSkill, foe),
  };
}

/** 战后经验与成长（v36，AISLG-116）：升级时三项属性自动成长（普通将 +1 / 名将 +2 每级） */
export async function grantHeroExp(
  client: Writer,
  heroId: string,
  gained: number,
): Promise<{ level: number; leveledTo: number | null; levelsGained: number } | null> {
  const res = await client.query(`UPDATE account_heroes SET exp = exp + $2 WHERE id = $1 RETURNING *`, [
    heroId,
    Math.max(0, Math.floor(gained)),
  ]);
  if (!res.rowCount) {
    return null;
  }
  const row = res.rows[0] as AccountHeroRow;
  const result = applyHeroExp(row.level, row.exp, 0, row.famous);
  if (result.leveledTo === null) {
    return { level: row.level, leveledTo: null, levelsGained: 0 };
  }
  const points = result.levelsGained * heroPointsPerLevel(row.famous);
  await client.query(`UPDATE account_heroes SET level = $2, exp = $3, free_points = free_points + $4 WHERE id = $1`, [
    heroId,
    result.level,
    result.exp,
    points,
  ]);
  return { level: result.level, leveledTo: result.leveledTo, levelsGained: result.levelsGained };
}

/** 带队战败 → 重伤至 until（v36，AISLG-114；不会死亡） */
export async function woundHero(client: Writer, heroId: string, until: Date): Promise<void> {
  await client.query(`UPDATE account_heroes SET wounded_until = $2 WHERE id = $1`, [heroId, until]);
}

/** 普通将上限相关：主城酒馆等级（v87，AISLG-217：只读主城——酒馆只在主城建造，不再取所有城的最高值） */
export async function maxTavernLevel(q: Queryable, accountId: string): Promise<number> {
  const res = await q.query(
    `SELECT coalesce(b.level, 0)::int AS lv
     FROM cities c
     LEFT JOIN city_buildings b ON b.city_id = c.id AND b.kind = 'tavern'
     WHERE c.account_id = $1
     ORDER BY c.created_at, c.id
     LIMIT 1`,
    [accountId],
  );
  return (res.rows[0] as { lv: number } | undefined)?.lv ?? 0;
}

/** 普通将 / 名将数量、上限与酒馆最高等级（招募校验与视图共用） */
export async function heroCounts(
  q: Queryable,
  accountId: string,
): Promise<{
  normalCount: number;
  famousCount: number;
  normalCap: number;
  famousCap: number;
  maxTavernLevel: number;
}> {
  const res = await q.query(
    `SELECT count(*) FILTER (WHERE NOT famous)::int AS normal_count,
            count(*) FILTER (WHERE famous)::int AS famous_count
     FROM account_heroes WHERE account_id = $1`,
    [accountId],
  );
  const row = res.rows[0] as { normal_count: number; famous_count: number };
  const maxTavern = await maxTavernLevel(q, accountId);
  const nobilityRes = await q.query(`SELECT nobility FROM accounts WHERE id = $1`, [accountId]);
  const nobility = Math.max(0, Number((nobilityRes.rows[0] as { nobility: number } | undefined)?.nobility ?? 0));
  return {
    normalCount: row.normal_count,
    famousCount: row.famous_count,
    normalCap: normalHeroCap(maxTavern, nobility),
    famousCap: FAMOUS_HERO_CAP,
    maxTavernLevel: maxTavern,
  };
}
