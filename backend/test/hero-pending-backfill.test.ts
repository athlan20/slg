// 历史漏发名将待领取资格补建工具（AISLG-365，需 TEST_DATABASE_URL）：预览零写入、执行幂等、
// 以本季权威击破 / 发放记录核验、只补资格不重复发资源；跳过已发后解雇、已有归属 / 已预留、跨季、证据不足与疑义。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { Op } from '../common/src/protocol';
import { FACTIONS } from '../common/src/faction';
import {
  FACTION_HEROES,
  rollFamousAttrs,
} from '../common/src/hero';
import { WILD_FAMOUS_NAMES } from '../common/src/hero-wild';
import { grantFamousHero } from '../common/src/hero-db';
import { getCurrentSeason } from '../common/src/season-db';
import { insertEvent } from '../common/src/events';
import { EventType } from '../common/src/protocol';
import {
  attackLair,
  createFlowFixture,
  HOUR,
  insertPlayer,
  setCityArmy,
  type FlowFixture,
} from './faction-lair-fixture';
import { callAs } from './hero-loyalty-util';
import { runHeroPendingBackfill } from '../scripts/hero-pending-grant-backfill';

const dbUrl = process.env.TEST_DATABASE_URL;
const HEISHAN = FACTIONS.find((def) => def.key === 'heishan')!;
const WUHUAN = FACTIONS.find((def) => def.key === 'wuhuan')!;
const NANMAN = FACTIONS.find((def) => def.key === 'nanman')!;

async function grantWild(pool: pg.Pool, accountId: string, index: number): Promise<string> {
  const name = WILD_FAMOUS_NAMES[index];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const hero = await grantFamousHero(client, accountId, { name, source: { kind: 'wild' } }, rollFamousAttrs(() => 0.5));
    await client.query('COMMIT');
    assert.ok(hero);
    return hero.id;
  } finally {
    client.release();
  }
}

async function destroyFaction(
  fx: FlowFixture,
  player: { accountId: string; cityId: string },
  key: 'heishan' | 'wuhuan' | 'nanman',
  baseMs: number,
): Promise<Date> {
  await setCityArmy(fx, player.cityId, { militia: 200_000 });
  let clock = baseMs;
  let last: Awaited<ReturnType<typeof attackLair>> | null = null;
  for (let camp = 0; camp < 20; camp += 1) {
    clock += 10 * 60 * 1000;
    last = await attackLair(fx, {
      accountId: player.accountId,
      cityId: player.cityId,
      troops: { militia: 200_000 },
      now: new Date(clock),
      key,
      trackTroops: false,
    });
    assert.equal(last.outcome, camp === 19 ? 'destroyed' : 'won');
  }
  return new Date(clock);
}

describe('名将待领取资格历史补建（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let fx: FlowFixture;
  let seasonStart: Date;
  let seasonId: number;

  before(async () => {
    fx = await createFlowFixture(dbUrl as string, 'hero_pending_backfill');
    const season = await getCurrentSeason(fx.pool);
    assert.ok(season);
    seasonId = season.id;
    seasonStart = season.startAt;
  });

  after(async () => {
    await fx?.close();
  });

  test('黑山漏发：预览零写入，显式执行只补 1 个张燕待领且不重复发资源，重复执行幂等', async () => {
    const p = await insertPlayer(fx, `bf-heishan-${Date.now()}`, HEISHAN.lair.x - 10, HEISHAN.lair.y + 10);
    for (let i = 0; i < 3; i += 1) await grantWild(fx.pool, p.accountId, i);
    const destroyedAt = await destroyFaction(fx, p, 'heishan', Date.now() - 4 * HOUR);
    // 模拟线上历史漏发：新代码已写下的待领资格与待领事件删掉，保留权威击破 / 发放记录
    await fx.pool.query(`DELETE FROM hero_pending_grants WHERE hero_name = '张燕'`);
    await fx.pool.query(`DELETE FROM events WHERE type = 'hero_grant_pending' AND detail->>'heroName' = '张燕'`);
    // 三名名将在获奖前已持有（当前行 created_at 回拨到获奖前）
    await fx.pool.query(
      `UPDATE account_heroes SET created_at = $2 WHERE account_id = $1 AND famous`,
      [p.accountId, new Date(destroyedAt.getTime() - HOUR)],
    );
    assert.equal((await fx.pool.query(`SELECT 1 FROM hero_pending_grants WHERE hero_name = '张燕'`)).rowCount, 0);
    assert.equal((await fx.pool.query(`SELECT 1 FROM famous_heroes WHERE name = '张燕'`)).rowCount, 0);

    const before = {
      pending: (await fx.pool.query(`SELECT count(*)::int AS n FROM hero_pending_grants`)).rows[0].n,
      events: (await fx.pool.query(`SELECT count(*)::int AS n FROM events`)).rows[0].n,
      settings: (await fx.pool.query(`SELECT count(*)::int AS n FROM settings`)).rows[0].n,
      gold: Number((await fx.pool.query(`SELECT gold FROM cities WHERE id = $1`, [p.cityId])).rows[0].gold),
    };
    const preview = await runHeroPendingBackfill(fx.pool, { apply: false });
    assert.equal(preview.apply, false);
    assert.equal(preview.inserted.length, 0);
    const plan = preview.decisions.find((d) => d.heroName === '张燕');
    assert.equal(plan?.status, 'create', JSON.stringify(preview.decisions));
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM hero_pending_grants`)).rows[0].n, before.pending, '预览零写入：待领表不变');
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM events`)).rows[0].n, before.events, '预览零写入：事件表不变');
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM settings`)).rows[0].n, before.settings, '预览零写入：settings 不变');

    const applied = await runHeroPendingBackfill(fx.pool, { apply: true });
    assert.equal(applied.inserted.length, 1);
    assert.equal(applied.inserted[0].heroName, '张燕');
    assert.equal(applied.inserted[0].accountId, p.accountId);
    const row = (await fx.pool.query(`SELECT * FROM hero_pending_grants WHERE hero_name = '张燕'`)).rows[0] as {
      account_id: string; source: string; season_id: number; source_detail: Record<string, unknown>;
    };
    assert.equal(row.account_id, p.accountId);
    assert.equal(row.source, 'faction:heishan');
    assert.equal(row.season_id, seasonId);
    assert.equal(row.source_detail.backfill, true);
    assert.equal((await fx.pool.query(`SELECT 1 FROM famous_heroes WHERE name = '张燕'`)).rowCount, 0);
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM events WHERE account_id = $1 AND type = 'hero_grant_pending' AND detail->>'heroName' = '张燕'`, [p.accountId])).rows[0].n, 1);
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM server_broadcasts WHERE type = 'hero_granted' AND detail->>'heroName' = '张燕'`)).rows[0].n, 0, '补建不播报');
    const afterGold = Number((await fx.pool.query(`SELECT gold FROM cities WHERE id = $1`, [p.cityId])).rows[0].gold);
    assert.equal(afterGold, before.gold, '不重复发资源');

    const again = await runHeroPendingBackfill(fx.pool, { apply: true });
    assert.equal(again.inserted.length, 0, '重复执行幂等');
    const againDecision = again.decisions.find((d) => d.heroName === '张燕');
    assert.equal(againDecision?.status, 'skip');
    assert.equal(againDecision?.reason, 'already_pending');
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM hero_pending_grants WHERE hero_name = '张燕'`)).rows[0].n, 1);
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM events WHERE type = 'hero_grant_pending' AND detail->>'heroName' = '张燕'`)).rows[0].n, 1);
  });

  test('已发后解雇：有 hero_granted 发放记录的不再补建待领', async () => {
    const p = await insertPlayer(fx, `bf-granted-${Date.now()}`, WUHUAN.lair.x - 14, WUHUAN.lair.y + 12);
    await destroyFaction(fx, p, 'wuhuan', Date.now() - 4 * HOUR);
    const hero = (await fx.pool.query(`SELECT id FROM account_heroes WHERE account_id = $1 AND name = '蹋顿'`, [p.accountId])).rows[0];
    assert.ok(hero, '空位直接获得蹋顿');
    assert.equal((await callAs(fx.pool, p.accountId, Op.DISMISS_HERO, { heroId: hero.id })).ok, true);
    assert.equal((await fx.pool.query(`SELECT 1 FROM famous_heroes WHERE name = '蹋顿'`)).rowCount, 0, '解雇后无归属');
    assert.equal((await fx.pool.query(`SELECT 1 FROM hero_pending_grants WHERE hero_name = '蹋顿'`)).rowCount, 0);
    const preview = await runHeroPendingBackfill(fx.pool, { apply: false });
    const decision = preview.decisions.find((d) => d.heroName === '蹋顿');
    assert.equal(decision?.status, 'skip');
    assert.equal(decision?.reason, 'already_granted_then_left_or_transferred');
    const applied = await runHeroPendingBackfill(fx.pool, { apply: true });
    assert.equal(applied.inserted.some((item) => item.heroName === '蹋顿'), false);
    assert.equal((await fx.pool.query(`SELECT 1 FROM hero_pending_grants WHERE hero_name = '蹋顿'`)).rowCount, 0, '不补建');
  });

  test('已有待领资格不重复预留；跨季记录跳过；证据不足与未满员疑义列出不写入', async () => {
    const p = await insertPlayer(fx, `bf-nanman-${Date.now()}`, NANMAN.lair.x - 12, NANMAN.lair.y + 12);
    for (let i = 0; i < 3; i += 1) await grantWild(fx.pool, p.accountId, 3 + i);
    const destroyedAt = await destroyFaction(fx, p, 'nanman', Date.now() - 4 * HOUR);
    await fx.pool.query(
      `UPDATE account_heroes SET created_at = $2 WHERE account_id = $1 AND famous`,
      [p.accountId, new Date(destroyedAt.getTime() - HOUR)],
    );
    const result = await runHeroPendingBackfill(fx.pool, { apply: false });
    const nanmanDecision = result.decisions.find((d) => d.heroName === '孟获');
    assert.equal(nanmanDecision?.status, 'skip');
    assert.equal(nanmanDecision?.reason, 'already_pending');

    // 跨季：黄巾事件在赛季开始前收场（张角记录在旧赛季）
    const oldPlayer = await insertPlayer(fx, `bf-old-${Date.now()}`, NANMAN.lair.x - 20, NANMAN.lair.y + 20);
    const oldAt = new Date(seasonStart.getTime() - 2 * HOUR);
    const oldEvent = await fx.pool.query(
      `INSERT INTO yt_events (status, started_at, ends_at, total_camps, finished_at, finish_reason, boss_cleared_at, boss_cleared_by)
       VALUES ('finished', $2, $2, 1, $2, 'boss_cleared', $2, $1) RETURNING id`,
      [oldPlayer.accountId, oldAt],
    );
    const oldEventId = (oldEvent.rows[0] as { id: string }).id;
    await fx.pool.query(
      `INSERT INTO yt_contrib (event_id, account_id, killed) VALUES ($1, $2, 20)`,
      [oldEventId, oldPlayer.accountId],
    );
    await insertEvent(fx.pool, {
      accountId: oldPlayer.accountId,
      type: EventType.YT_REWARD,
      detail: { rank: 1, killed: 20, reason: 'boss_cleared', eventId: oldEventId, reward: {} },
    });
    const cross = await runHeroPendingBackfill(fx.pool, { apply: false });
    const zhangjiao = cross.decisions.find((d) => d.heroName === '张角' && d.reason === 'outside_season');
    assert.ok(zhangjiao, `张角旧季记录应跳过：${JSON.stringify(cross.decisions.filter((d) => d.heroName === '张角'))}`);

    // 证据不足：凉州军有灭亡记录但缺事件与最后一营记录
    const bad = await insertPlayer(fx, `bf-bad-${Date.now()}`, HEISHAN.lair.x - 30, HEISHAN.lair.y + 30);
    await fx.pool.query(
      `UPDATE faction_lairs SET camps_remaining = 0, destroyed_at = now() - interval '1 hour', destroyed_by = $1 WHERE key = 'liangzhou'`,
      [bad.accountId],
    );
    const insufficient = await runHeroPendingBackfill(fx.pool, { apply: false });
    const hansui = insufficient.decisions.find((d) => d.heroName === '韩遂');
    assert.equal(hansui?.status, 'review');
    assert.equal(hansui?.reason, 'insufficient_evidence');

    // 未满员疑义：黄巾贡献第 1（张宝）当时只持有 1 名名将，不属于满员待领
    const one = await insertPlayer(fx, `bf-one-${Date.now()}`, HEISHAN.lair.x - 36, HEISHAN.lair.y + 36);
    await grantWild(fx.pool, one.accountId, 6);
    await fx.pool.query(`UPDATE account_heroes SET created_at = now() - interval '2 hours' WHERE account_id = $1 AND famous`, [one.accountId]);
    const finishedAt = new Date(Date.now() - 10 * 60 * 1000);
    const yt = await fx.pool.query(
      `INSERT INTO yt_events (status, started_at, ends_at, total_camps, finished_at, finish_reason)
       VALUES ('finished', $1, $1, 1, $1, 'timeout') RETURNING id`,
      [finishedAt],
    );
    const ytId = (yt.rows[0] as { id: string }).id;
    await fx.pool.query(`INSERT INTO yt_contrib (event_id, account_id, killed) VALUES ($1, $2, 30)`, [ytId, one.accountId]);
    await insertEvent(fx.pool, {
      accountId: one.accountId,
      type: EventType.YT_REWARD,
      detail: { rank: 1, killed: 30, reason: 'timeout', eventId: ytId, reward: {} },
    });
    const applied = await runHeroPendingBackfill(fx.pool, { apply: true });
    assert.equal(applied.inserted.length, 0, '疑义与跨季项不写入');
    const zhangbao = applied.decisions.find((d) => d.heroName === '张宝');
    assert.equal(zhangbao?.status, 'review');
    assert.equal(zhangbao?.reason, 'not_cap_full_at_award');
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM hero_pending_grants WHERE hero_name = '张角'`)).rows[0].n, 0);
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM hero_pending_grants WHERE hero_name = '张宝'`)).rows[0].n, 0);
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM hero_pending_grants WHERE hero_name = '韩遂'`)).rows[0].n, 0);
  });
});
