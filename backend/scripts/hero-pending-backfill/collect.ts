// 本季历史漏发名将待领取资格：权威记录采集与获奖时持有数量核验（AISLG-365 补建工具）。
import type pg from 'pg';
import {
  YT_HERO_BOSS,
  YT_HERO_RANKS,
  famousHeroForFaction,
  famousSourceKey,
  famousSourceLabel,
  type FamousHeroDef,
} from '../../common/src/hero';
import { factionBannerOf } from '../../common/src/faction';
import type { FactionKey } from '../../common/src/protocol-faction';
import type { SeasonRow } from '../../common/src/season-db';

export interface BackfillCandidate {
  heroName: string;
  def: FamousHeroDef;
  source: string;
  sourceLabel: string;
  accountId: string;
  username: string;
  awardedAt: Date;
  sourceDetail: Record<string, unknown>;
  evidence: string;
  issue?: string;
}

interface EventRow {
  id: string | number;
  account_id: string;
  detail: Record<string, unknown>;
  created_at: Date;
}

export async function usernameOf(q: pg.Pool | pg.PoolClient, accountId: string): Promise<string | null> {
  const res = await q.query(`SELECT username FROM accounts WHERE id = $1`, [accountId]);
  return res.rowCount ? (res.rows[0] as { username: string }).username : null;
}

export function inSeason(season: SeasonRow, at: Date): boolean {
  const t = at.getTime();
  return t >= season.startAt.getTime() && t <= season.endAt.getTime();
}

export async function collectFactionCandidates(
  q: pg.Pool | pg.PoolClient,
  season: SeasonRow,
): Promise<BackfillCandidate[]> {
  const out: BackfillCandidate[] = [];
  const rows = await q.query(
    `SELECT key, destroyed_at, destroyed_by FROM faction_lairs WHERE destroyed_at IS NOT NULL ORDER BY destroyed_at, key`,
  );
  for (const row of rows.rows as Array<{ key: FactionKey; destroyed_at: Date; destroyed_by: string | null }>) {
    const def = famousHeroForFaction(row.key);
    if (!def) continue;
    const banner = factionBannerOf(row.key);
    const base: Partial<BackfillCandidate> = {
      heroName: def.name,
      def,
      source: famousSourceKey(def.source),
      sourceLabel: famousSourceLabel(def.source),
      awardedAt: row.destroyed_at,
    };
    if (!row.destroyed_by) {
      out.push({
        ...(base as BackfillCandidate),
        accountId: '',
        username: '',
        sourceDetail: { kind: 'faction_lair', faction: row.key, destroyedAt: row.destroyed_at.toISOString() },
        evidence: `faction_lairs.${row.key}.destroyed_at`,
        issue: '灭亡记录缺 destroyed_by，无法锁定获奖账号',
      });
      continue;
    }
    const username = (await usernameOf(q, row.destroyed_by)) ?? '';
    if (!username) {
      out.push({
        ...(base as BackfillCandidate),
        accountId: row.destroyed_by,
        username: '',
        sourceDetail: { kind: 'faction_lair', faction: row.key, destroyedAt: row.destroyed_at.toISOString() },
        evidence: `faction_lairs.${row.key}.destroyed_by`,
        issue: '获奖账号不存在',
      });
      continue;
    }
    const destruction = await q.query(
      `SELECT id, account_id, detail, created_at FROM events
       WHERE account_id = $1 AND type = 'faction_lair_destroyed'
         AND (detail->'faction'->>'key' = $2 OR detail->'faction'->>'name' = $3)
       ORDER BY id DESC`,
      [row.destroyed_by, row.key, banner?.name ?? ''],
    );
    const destructionEvents = destruction.rows as EventRow[];
    const battle = await q.query(
      `SELECT id, account_id, detail, created_at FROM events
       WHERE account_id = $1 AND type = 'faction_lair_battle' AND detail->>'destroyed' = 'true'
         AND (detail->'faction'->>'key' = $2 OR detail->'faction'->>'name' = $3)
       ORDER BY id DESC`,
      [row.destroyed_by, row.key, banner?.name ?? ''],
    );
    const battleEvents = battle.rows as EventRow[];
    const destructionEvent = destructionEvents[0];
    const battleEvent = battleEvents[0];
    const issues: string[] = [];
    if (!destructionEvent) issues.push('缺少本季 faction_lair_destroyed 事件');
    if (!battleEvent) issues.push('缺少本季最后一营 faction_lair_battle(destroyed=true) 事件');
    const evHero = destructionEvent?.detail.heroName;
    if (destructionEvent && evHero !== def.name) {
      issues.push(`灭亡事件 heroName=${String(evHero)} 与势力映射 ${def.name} 不一致`);
    }
    const reportId = battleEvent?.detail.reportId ?? null;
    const sourceDetail = {
      kind: 'faction_lair',
      faction: row.key,
      destroyedAt: row.destroyed_at.toISOString(),
      destructionEventId: destructionEvent ? Number(destructionEvent.id) : null,
      battleEventId: battleEvent ? Number(battleEvent.id) : null,
      battleReportId: reportId,
    };
    out.push({
      ...(base as BackfillCandidate),
      accountId: row.destroyed_by,
      username,
      sourceDetail,
      evidence: `faction_lairs.destroyed_by + faction_lair_destroyed#${destructionEvent?.id ?? '?'} + faction_lair_battle#${battleEvent?.id ?? '?'}`,
      issue: issues.length > 0 ? issues.join('；') : undefined,
    });
  }
  return out;
}

export async function collectYtCandidates(q: pg.Pool | pg.PoolClient, season: SeasonRow): Promise<BackfillCandidate[]> {
  const out: BackfillCandidate[] = [];
  const events = await q.query(
    `SELECT id, status, started_at, finished_at, finish_reason, boss_cleared_at, boss_cleared_by
     FROM yt_events ORDER BY id`,
  );
  for (const ev of events.rows as Array<{
    id: string;
    status: string;
    finished_at: Date | null;
    finish_reason: string | null;
    boss_cleared_at: Date | null;
    boss_cleared_by: string | null;
  }>) {
    if (ev.boss_cleared_by && ev.boss_cleared_at) {
      const def = YT_HERO_BOSS;
      const username = (await usernameOf(q, ev.boss_cleared_by)) ?? '';
      const issues: string[] = [];
      if (!username) issues.push('首杀账号不存在');
      if (ev.status !== 'finished' || ev.finish_reason !== 'boss_cleared' || !ev.finished_at) {
        issues.push('黄巾事件未正常以 boss_cleared 收场');
      }
      const contrib = await q.query(`SELECT killed FROM yt_contrib WHERE event_id = $1 AND account_id = $2`, [
        ev.id,
        ev.boss_cleared_by,
      ]);
      if (!contrib.rowCount || Number((contrib.rows[0] as { killed: number }).killed) <= 0) {
        issues.push('首杀账号在 yt_contrib 无贡献记录');
      }
      const reward = await q.query(
        `SELECT id FROM events WHERE account_id = $1 AND type = 'yt_reward'
           AND detail->>'eventId' = $2 AND detail->>'reason' = 'boss_cleared' ORDER BY id DESC LIMIT 1`,
        [ev.boss_cleared_by, ev.id],
      );
      if (!reward.rowCount) issues.push('缺少该账号 boss_cleared 的 yt_reward 发放事件');
      out.push({
        heroName: def.name,
        def,
        source: famousSourceKey(def.source),
        sourceLabel: famousSourceLabel(def.source),
        accountId: ev.boss_cleared_by,
        username,
        awardedAt: ev.boss_cleared_at,
        sourceDetail: {
          kind: 'yt_boss',
          ytEventId: ev.id,
          bossClearedAt: ev.boss_cleared_at.toISOString(),
          rewardEventId: reward.rowCount ? Number((reward.rows[0] as { id: string }).id) : null,
        },
        evidence: `yt_events#${ev.id}.boss_cleared_by + yt_reward`,
        issue: issues.length > 0 ? issues.join('；') : undefined,
      });
    }
    if (ev.status !== 'finished' || !ev.finished_at) continue;
    if (ev.finish_reason !== 'boss_cleared' && ev.finish_reason !== 'timeout') continue;
    const ranked = await q.query(
      `SELECT account_id, killed FROM yt_contrib WHERE event_id = $1 AND killed > 0 ORDER BY killed DESC, account_id`,
      [ev.id],
    );
    const top = (ranked.rows as Array<{ account_id: string; killed: number }>).slice(0, 2);
    for (let idx = 0; idx < top.length; idx += 1) {
      const rank = (idx + 1) as 1 | 2;
      const def = YT_HERO_RANKS[rank - 1];
      const row = top[idx];
      const username = (await usernameOf(q, row.account_id)) ?? '';
      const issues: string[] = [];
      if (!username) issues.push('获奖账号不存在');
      const reward = await q.query(
        `SELECT id, detail FROM events WHERE account_id = $1 AND type = 'yt_reward'
           AND detail->>'eventId' = $2 AND (detail->>'rank')::int = $3 ORDER BY id DESC LIMIT 1`,
        [row.account_id, ev.id, rank],
      );
      if (!reward.rowCount) issues.push(`缺少第 ${rank} 名的 yt_reward 发放事件`);
      const rewardDetail = reward.rowCount ? ((reward.rows[0] as { detail: Record<string, unknown> }).detail ?? {}) : {};
      if (reward.rowCount && rewardDetail.reason !== ev.finish_reason) {
        issues.push(`yt_reward reason=${String(rewardDetail.reason)} 与事件收场原因 ${String(ev.finish_reason)} 不一致`);
      }
      out.push({
        heroName: def.name,
        def,
        source: famousSourceKey(def.source),
        sourceLabel: famousSourceLabel(def.source),
        accountId: row.account_id,
        username,
        awardedAt: ev.finished_at,
        sourceDetail: {
          kind: 'yt_rank',
          rank,
          ytEventId: ev.id,
          killed: Number(row.killed),
          finishReason: ev.finish_reason,
          rewardEventId: reward.rowCount ? Number((reward.rows[0] as { id: string }).id) : null,
        },
        evidence: `yt_events#${ev.id} 第 ${rank} 名（yt_contrib ${row.killed}）+ yt_reward`,
        issue: issues.length > 0 ? issues.join('；') : undefined,
      });
    }
  }
  return out;
}

/** 按账号名将获取 / 解雇 / 下野事件与当前持有行，重算获奖时刻的持有数量；不确定时 uncertain=true */
export async function famousCountAt(
  q: pg.Pool | pg.PoolClient,
  accountId: string,
  at: Date,
): Promise<{ count: number; uncertain: boolean }> {
  const current = await q.query(
    `SELECT id, created_at FROM account_heroes WHERE account_id = $1 AND famous`,
    [accountId],
  );
  const ops = new Map<string, Array<{ at: number; kind: 'add' | 'remove' }>>();
  const push = (id: string, when: Date, kind: 'add' | 'remove') => {
    const list = ops.get(id) ?? [];
    list.push({ at: when.getTime(), kind });
    ops.set(id, list);
  };
  for (const row of current.rows as Array<{ id: string; created_at: Date }>) {
    push(row.id, row.created_at, 'add');
  }
  const events = await q.query(
    `SELECT id, type, detail, created_at FROM events
     WHERE account_id = $1 AND type IN ('hero_granted', 'hero_dismissed', 'hero_left')
     ORDER BY id`,
    [accountId],
  );
  for (const ev of events.rows as Array<{ id: string; type: string; detail: Record<string, unknown>; created_at: Date }>) {
    const heroId = typeof ev.detail.heroId === 'string' ? ev.detail.heroId : null;
    if (!heroId) continue;
    if (ev.type === 'hero_granted') push(heroId, ev.created_at, 'add');
    else if (ev.type === 'hero_dismissed') push(heroId, ev.created_at, 'remove');
    else if (ev.type === 'hero_left' && ev.detail.qualified !== true) push(heroId, ev.created_at, 'remove');
  }
  let count = 0;
  let uncertain = false;
  for (const [id, list] of ops) {
    list.sort((a, b) => a.at - b.at);
    let held = false;
    for (const op of list) {
      if (op.at <= at.getTime()) held = op.kind === 'add';
      else if (op.kind === 'remove' && !current.rows.some((row: { id: string }) => row.id === id)) {
        // 获奖后解雇 / 下野，但获奖前的获取记录已不在保留期内：无法确认当时是否占名额
        const knownAdd = list.some((item) => item.kind === 'add' && item.at <= at.getTime());
        if (!knownAdd) uncertain = true;
      }
    }
    if (held) count += 1;
  }
  return { count, uncertain };
}

