// 本季历史漏发名将待领取资格：逐名将判定、预览/执行入口与报告格式化（AISLG-365 补建工具）。
import type pg from 'pg';
import { insertEvent } from '../../common/src/events';
import { EventType } from '../../common/src/protocol';
import {
  YT_HERO_BOSS,
  YT_HERO_RANKS,
  FACTION_HEROES,
  famousSourceKey,
  type FamousHeroDef,
} from '../../common/src/hero';
import { getCurrentSeason, type SeasonRow } from '../../common/src/season-db';
import {
  lockHeroAccount,
  lockHeroName,
  loadPendingGrantByName,
  reservePendingHeroGrant,
} from '../../common/src/hero-pending-db';
import {
  collectFactionCandidates,
  collectYtCandidates,
  famousCountAt,
  inSeason,
  usernameOf,
  type BackfillCandidate,
} from './collect';

export type BackfillDecision =
  | { status: 'create'; heroName: string; candidate: BackfillCandidate; reason: string }
  | { status: 'skip'; heroName: string; reason: string; detail: string; candidate?: BackfillCandidate }
  | { status: 'review'; heroName: string; reason: string; detail: string; candidate?: BackfillCandidate };

export interface BackfillResult {
  season: SeasonRow | null;
  apply: boolean;
  decisions: BackfillDecision[];
  inserted: Array<{ heroName: string; accountId: string; username: string; pendingId: string }>;
}

export async function decideHero(
  q: pg.Pool | pg.PoolClient,
  season: SeasonRow,
  heroName: string,
  def: FamousHeroDef,
  candidates: BackfillCandidate[],
): Promise<BackfillDecision[]> {
  const decisions: BackfillDecision[] = [];
  const sorted = [...candidates].sort((a, b) => a.awardedAt.getTime() - b.awardedAt.getTime());
  const owned = await q.query(
    `SELECT f.owner_account_id, a.username FROM famous_heroes f LEFT JOIN accounts a ON a.id = f.owner_account_id WHERE f.name = $1`,
    [heroName],
  );
  if (owned.rowCount) {
    const row = owned.rows[0] as { owner_account_id: string; username: string | null };
    return [{ status: 'skip', heroName, reason: 'already_owned', detail: `已有归属：${row.username ?? row.owner_account_id}` }];
  }
  const orphan = await q.query(`SELECT account_id FROM account_heroes WHERE name = $1 AND famous LIMIT 1`, [heroName]);
  if (orphan.rowCount) {
    return [{ status: 'skip', heroName, reason: 'already_owned', detail: 'account_heroes 已有同名名将（归属行缺失，疑义）' }];
  }
  const pending = await loadPendingGrantByName(q, heroName);
  if (pending) {
    const who = await usernameOf(q, pending.account_id);
    return [{ status: 'skip', heroName, reason: 'already_pending', detail: `已有待领取资格：${who ?? pending.account_id}` }];
  }
  const pendingEvents = await q.query(
    `SELECT id, account_id, created_at FROM events WHERE type = 'hero_grant_pending' AND detail->>'heroName' = $1 ORDER BY id DESC LIMIT 1`,
    [heroName],
  );
  if (pendingEvents.rowCount) {
    const ev = pendingEvents.rows[0] as { id: string; account_id: string; created_at: Date };
    return [{ status: 'skip', heroName, reason: 'already_pending_recorded', detail: `已有待领取事件 #${ev.id}（资格行缺失，疑义）` }];
  }
  const grantedEvents = await q.query(
    `SELECT id, account_id, created_at FROM events WHERE type = 'hero_granted' AND detail->>'heroName' = $1 ORDER BY id DESC`,
    [heroName],
  );
  if (grantedEvents.rowCount) {
    const ev = grantedEvents.rows[0] as { id: string; account_id: string; created_at: Date };
    const who = await usernameOf(q, ev.account_id);
    return [{ status: 'skip', heroName, reason: 'already_granted_then_left_or_transferred', detail: `已有 hero_granted 事件 #${ev.id}（${who ?? ev.account_id} @ ${ev.created_at.toISOString()}）` }];
  }
  const grantBroadcast = await q.query(
    `SELECT id, created_at FROM server_broadcasts WHERE type = 'hero_granted' AND detail->>'heroName' = $1 ORDER BY id DESC LIMIT 1`,
    [heroName],
  );
  if (grantBroadcast.rowCount) {
    const row = grantBroadcast.rows[0] as { id: number; created_at: Date };
    return [{ status: 'skip', heroName, reason: 'already_granted_then_left_or_transferred', detail: `已有 hero_granted 播报 #${row.id}（${row.created_at.toISOString()}）` }];
  }
  const leftEvents = await q.query(
    `SELECT id, account_id, type, created_at FROM events
     WHERE type IN ('hero_dismissed', 'hero_left')
       AND (detail->>'heroName' = $1 OR detail->>'name' = $1)
       AND created_at >= $2
     ORDER BY id DESC LIMIT 1`,
    [heroName, season.startAt],
  );
  if (leftEvents.rowCount) {
    const ev = leftEvents.rows[0] as { id: string; account_id: string; type: string; created_at: Date };
    const who = await usernameOf(q, ev.account_id);
    return [{ status: 'skip', heroName, reason: 'already_granted_then_left_or_transferred', detail: `名将曾到手后离开：${ev.type} #${ev.id}（${who ?? ev.account_id}）` }];
  }
  if (sorted.length === 0) return decisions;
  const eligible = sorted.filter((c) => inSeason(season, c.awardedAt));
  const outside = sorted.filter((c) => !inSeason(season, c.awardedAt));
  for (const c of outside) {
    decisions.push({
      status: 'skip',
      heroName,
      reason: 'outside_season',
      detail: `获奖时间 ${c.awardedAt.toISOString()} 不在本季 [${season.startAt.toISOString()}, ${season.endAt.toISOString()}]`,
      candidate: c,
    });
  }
  if (eligible.length === 0) return decisions;
  const first = eligible[0];
  if (eligible.length > 1 && eligible[1].awardedAt.getTime() === first.awardedAt.getTime() && eligible[1].accountId !== first.accountId) {
    return [{ status: 'review', heroName, reason: 'ambiguous_award', detail: '同一时刻存在多个获奖账号记录，需人工核对', candidate: first }];
  }
  if (!first.accountId || !first.username) {
    return [{ status: 'review', heroName, reason: 'insufficient_evidence', detail: first.issue ?? '获奖账号缺失', candidate: first }];
  }
  if (first.issue) {
    return [{ status: 'review', heroName, reason: 'insufficient_evidence', detail: first.issue, candidate: first }];
  }
  const count = await famousCountAt(q, first.accountId, first.awardedAt);
  if (count.uncertain) {
    return [{
      status: 'review',
      heroName,
      reason: 'insufficient_capacity_evidence',
      detail: `无法确认 ${first.awardedAt.toISOString()} 时 ${first.username} 的名将持有数量（期间有离开记录且获取记录缺失）`,
      candidate: first,
    }];
  }
  if (count.count < 3) {
    return [{
      status: 'review',
      heroName,
      reason: 'not_cap_full_at_award',
      detail: `获奖时 ${first.username} 名将约 ${count.count} 名（未满 3），不属于满员待领，可能是结算异常，需人工核对`,
      candidate: first,
    }];
  }
  decisions.push({
    status: 'create',
    heroName,
    candidate: first,
    reason: `获奖时 ${first.username} 已持 ${count.count} 名名将（满 3），符合满员待领；${first.evidence}`,
  });
  for (const later of eligible.slice(1)) {
    decisions.push({
      status: 'skip',
      heroName,
      reason: 'superseded_by_earlier_award',
      detail: `晚于本季首次获奖记录 ${first.awardedAt.toISOString()}（${first.username}）`,
      candidate: later,
    });
  }
  return decisions;
}

/** 核心入口：默认只读预览（零写入）；apply=true 才在事务内写入待领取资格与 hero_grant_pending 事件 */
export async function runHeroPendingBackfill(
  pool: pg.Pool,
  options: { apply?: boolean } = {},
): Promise<BackfillResult> {
  const apply = options.apply === true;
  const client = await pool.connect();
  const inserted: BackfillResult['inserted'] = [];
  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN TRANSACTION READ ONLY');
    const season = await getCurrentSeason(client);
    if (!season) {
      await client.query('ROLLBACK');
      return { season: null, apply, decisions: [], inserted: [] };
    }
    const candidates = [
      ...(await collectFactionCandidates(client, season)),
      ...(await collectYtCandidates(client, season)),
    ];
    const byHero = new Map<string, BackfillCandidate[]>();
    for (const c of candidates) {
      const list = byHero.get(c.heroName) ?? [];
      list.push(c);
      byHero.set(c.heroName, list);
    }
    const defs = new Map<string, FamousHeroDef>();
    for (const c of candidates) defs.set(c.heroName, c.def);
    for (const def of [...FACTION_HEROES, YT_HERO_BOSS, ...YT_HERO_RANKS]) defs.set(def.name, def);
    const decisions: BackfillDecision[] = [];
    for (const [heroName, list] of byHero) {
      const def = defs.get(heroName) as FamousHeroDef;
      decisions.push(...(await decideHero(client, season, heroName, def, list)));
    }
    decisions.sort((a, b) => a.heroName.localeCompare(b.heroName) || a.status.localeCompare(b.status));
    if (!apply) {
      await client.query('ROLLBACK');
      return { season, apply, decisions, inserted };
    }
    for (let index = 0; index < decisions.length; index += 1) {
      const decision: BackfillDecision = decisions[index];
      if (decision.status !== 'create') continue;
      const c = decision.candidate;
      await lockHeroAccount(client, c.accountId);
      await lockHeroName(client, c.heroName);
      const owned = await client.query(`SELECT 1 FROM famous_heroes WHERE name = $1`, [c.heroName]);
      const pending = await loadPendingGrantByName(client, c.heroName);
      if (owned.rowCount || pending) {
        decisions[index] = {
          status: 'skip',
          heroName: c.heroName,
          reason: 'already_owned',
          detail: '执行时复核发现已有归属或待领取资格，跳过',
          candidate: c,
        };
        continue;
      }
      const row = await reservePendingHeroGrant(client, {
        accountId: c.accountId,
        heroName: c.heroName,
        source: c.source,
        seasonId: season.id,
        sourceDetail: { ...c.sourceDetail, backfill: true },
        awardedAt: c.awardedAt,
      });
      if (!row) {
        decisions[index] = {
          status: 'skip',
          heroName: c.heroName,
          reason: 'concurrent_reservation',
          detail: '执行时并发写入冲突（已存在待领），跳过',
          candidate: c,
        };
        continue;
      }
      await insertEvent(client, {
        accountId: c.accountId,
        type: EventType.HERO_GRANT_PENDING,
        initiator: null,
        detail: {
          pendingId: row.id,
          heroName: c.heroName,
          source: c.sourceLabel,
          key: famousSourceKey(c.def.source),
          seasonId: season.id,
          awardedAt: row.awarded_at.toISOString(),
          expiresAt: season.endAt.toISOString(),
          backfill: true,
          evidence: c.sourceDetail,
        },
      });
      inserted.push({ heroName: c.heroName, accountId: c.accountId, username: c.username, pendingId: row.id });
    }
    await client.query('COMMIT');
    return { season, apply, decisions, inserted };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export function formatBackfillReport(result: BackfillResult): string {
  const lines: string[] = [];
  if (!result.season) {
    return '没有进行中的赛季，无法补建本季待领取资格。';
  }
  lines.push(`赛季：第 ${result.season.id} 季（${result.season.name}） ${result.season.startAt.toISOString()} ~ ${result.season.endAt.toISOString()}`);
  lines.push(`模式：${result.apply ? '执行写入（--apply）' : '预览（只读，未写库）'}`);
  for (const d of result.decisions) {
    const c = 'candidate' in d ? d.candidate : undefined;
    const who = c ? `${c.username || '?'}（${c.accountId || '?'}）` : '';
    if (d.status === 'create') {
      lines.push(`[将补建] ${d.heroName} ← ${who}；来源 ${c?.sourceLabel ?? ''}；获奖 ${c?.awardedAt.toISOString() ?? ''}；${d.reason}`);
    } else if (d.status === 'skip') {
      lines.push(`[跳过] ${d.heroName}${who ? ` ← ${who}` : ''}：${d.reason} — ${d.detail}`);
    } else {
      lines.push(`[需人工核对] ${d.heroName}${who ? ` ← ${who}` : ''}：${d.reason} — ${d.detail}`);
    }
  }
  const creates = result.decisions.filter((d) => d.status === 'create').length;
  const skips = result.decisions.filter((d) => d.status === 'skip').length;
  const reviews = result.decisions.filter((d) => d.status === 'review').length;
  lines.push(`汇总：将补建 ${creates}，跳过 ${skips}，需人工核对 ${reviews}。`);
  if (result.apply) {
    lines.push(`已写入 ${result.inserted.length} 条待领取资格（不补发资源、不发全服播报）。`);
    for (const item of result.inserted) {
      lines.push(`  + ${item.heroName} → ${item.username}（${item.accountId}） pendingId=${item.pendingId}`);
    }
  } else {
    lines.push('预览完毕，未写库。确认清单无误后加 --apply 执行；疑义项不会写入，请人工核对。');
  }
  return lines.join('\n');
}

