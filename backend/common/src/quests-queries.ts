// 任务 / 成就 / 活动的数据库只读取数辅助（从 quests.ts 拆出，AISLG-395）：
// - loadEventCounts 按定义动态提取每个 (type, windowed) 的最大阈值并用 LATERAL ... LIMIT cap 有界计数；
// - dailyPoints 复用 quest.ts 的 loadDoneDailyEventTypes（单条 SQL EXISTS LIMIT 1）；
// - loadCtx 按调用方需求集合按需加载指标，避免 GET_QUESTS / GET_ACTIVITIES 跑无关查询。

import pg from 'pg';
import { DAILY_TASKS, loadDoneDailyEventTypes, shanghaiDayRange, todayInfo } from './quest';
import { effectiveLevelSql } from './production';
import type { MetricSource, QuestCtx } from './quests';

export interface MetricRequirement {
  source: MetricSource;
  threshold: number;
  windowed?: boolean;
}

interface CtxNeeds {
  eventsAll: Map<string, number>;
  eventsSince: Map<string, number>;
  levels: boolean;
  techCount: boolean;
  heroCount: boolean;
  signinTotal: boolean;
  dailyPoints: boolean;
}

export function collectCtxNeeds(reqs: readonly MetricRequirement[]): CtxNeeds {
  const needs: CtxNeeds = {
    eventsAll: new Map(),
    eventsSince: new Map(),
    levels: false,
    techCount: false,
    heroCount: false,
    signinTotal: false,
    dailyPoints: false,
  };
  for (const req of reqs) {
    switch (req.source.kind) {
      case 'event': {
        const target = req.windowed ? needs.eventsSince : needs.eventsAll;
        const prev = target.get(req.source.type) ?? 0;
        const cap = Math.max(prev, Math.max(1, Math.floor(req.threshold)));
        target.set(req.source.type, cap);
        break;
      }
      case 'level':
        needs.levels = true;
        break;
      case 'techCount':
        needs.techCount = true;
        break;
      case 'heroCount':
        needs.heroCount = true;
        break;
      case 'signinTotal':
        needs.signinTotal = true;
        break;
      case 'dailyPoints':
        needs.dailyPoints = true;
        break;
    }
  }
  return needs;
}

/**
 * 有界事件计数（AISLG-395）：按 (type, cap) 在 idx_events_account_type_created 上最多扫 cap 行，
 * 不再对账号全量历史 events 执行 GROUP BY type。
 */
export async function loadEventCounts(
  pool: pg.Pool,
  accountId: string,
  sinceIso: string | null,
  caps: ReadonlyMap<string, number>,
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (caps.size === 0) {
    return map;
  }
  const types: string[] = [];
  const limits: number[] = [];
  for (const [type, cap] of caps.entries()) {
    types.push(type);
    limits.push(Math.max(1, Math.floor(cap)));
  }
  const params: unknown[] = [accountId, types, limits];
  const sinceClause = sinceIso ? (params.push(sinceIso), ` AND e.created_at >= $4::timestamptz`) : '';
  const q = await pool.query(
    `SELECT req.type, c.n
     FROM unnest($2::text[], $3::int[]) AS req(type, cap)
     CROSS JOIN LATERAL (
       SELECT count(*)::int AS n
       FROM (
         SELECT 1 FROM events e
         WHERE e.account_id = $1 AND e.type = req.type${sinceClause}
         LIMIT req.cap
       ) s
     ) c`,
    params,
  );
  for (const row of q.rows as { type: string; n: number }[]) {
    map.set(row.type, row.n);
  }
  return map;
}

/** 今日活跃点 = 今日完成的日常任务数 + 今日是否签到。 */
export async function loadDailyPoints(pool: pg.Pool, accountId: string, today: string): Promise<number> {
  const range = shanghaiDayRange(today);
  const types = await loadDoneDailyEventTypes(pool, accountId, range);
  let done = 0;
  for (const t of DAILY_TASKS) {
    if (t.eventType === '' || types.has(t.eventType)) {
      done += 1;
    }
  }
  const si = await pool.query(
    `SELECT to_char(last_day, 'YYYY-MM-DD') AS last_day FROM signin_state WHERE account_id = $1`,
    [accountId],
  );
  const lastDay = (si.rows[0] as { last_day: string | null } | undefined)?.last_day ?? null;
  return done + (lastDay === today ? 1 : 0);
}

export async function loadQuestCtx(
  pool: pg.Pool,
  accountId: string,
  activityStart: string,
  reqs: readonly MetricRequirement[],
): Promise<{ ctx: QuestCtx; today: string }> {
  const needs = collectCtxNeeds(reqs);
  const { today } = await todayInfo(pool);
  const [eventsAll, eventsSince] = await Promise.all([
    loadEventCounts(pool, accountId, null, needs.eventsAll),
    loadEventCounts(pool, accountId, activityStart, needs.eventsSince),
  ]);
  const levels = new Map<string, number>();
  if (needs.levels) {
    const lv = await pool.query(
      `SELECT cb.kind, ${effectiveLevelSql('cb.level', 'cb.kind', 'c.famous_name')} AS level FROM city_buildings cb
       JOIN cities c ON c.id = cb.city_id
       WHERE cb.city_id = (SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1)`,
      [accountId],
    );
    for (const row of lv.rows as { kind: string; level: number }[]) {
      levels.set(row.kind, row.level);
    }
  }
  const techCount = needs.techCount
    ? ((await pool.query(`SELECT count(*)::int AS n FROM account_techs WHERE account_id = $1 AND level > 0`, [accountId])).rows[0] as { n: number }).n
    : 0;
  const heroCount = needs.heroCount
    ? ((await pool.query(`SELECT count(*)::int AS n FROM account_heroes WHERE account_id = $1`, [accountId])).rows[0] as { n: number }).n
    : 0;
  const signinTotal = needs.signinTotal
    ? (((await pool.query(`SELECT total FROM signin_state WHERE account_id = $1`, [accountId])).rows[0] as { total: number } | undefined)?.total ?? 0)
    : 0;
  const dailyPoints = needs.dailyPoints ? await loadDailyPoints(pool, accountId, today) : 0;
  return {
    today,
    ctx: { eventsAll, eventsSince, levels, techCount, heroCount, signinTotal, dailyPoints },
  };
}

/** 已领取的一次性 quest_id 集合。 */
export async function loadClaimedOnce(pool: pg.Pool, accountId: string): Promise<Set<string>> {
  const q = await pool.query(`SELECT quest_id FROM quest_claims_once WHERE account_id = $1`, [accountId]);
  return new Set(q.rows.map((r: { quest_id: string }) => r.quest_id));
}

/** 今日已领取（按天去重，用于每日活跃）。 */
export async function loadClaimedToday(pool: pg.Pool, accountId: string, today: string): Promise<Set<string>> {
  const q = await pool.query(
    `SELECT quest_id FROM quest_claims WHERE account_id = $1 AND day = $2::date`,
    [accountId, today],
  );
  return new Set(q.rows.map((r: { quest_id: string }) => r.quest_id));
}

/** 当前北京时间自然周的周一（YYYY-MM-DD）；用于每周任务去重 key */
export async function currentWeekStart(pool: pg.Pool): Promise<string> {
  const res = await pool.query(
    `SELECT to_char(date_trunc('week', now() AT TIME ZONE 'Asia/Shanghai'), 'YYYY-MM-DD') AS week_start`,
  );
  return (res.rows[0] as { week_start: string }).week_start;
}
