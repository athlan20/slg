// 满员保留名将待领取资格（v172，AISLG-365，需 TEST_DATABASE_URL）：满 3 人打掉黑山军第 20 营只生成 1 个张燕待领、
// 满员领取失败保留资格、腾出 1 个名额后领取成功并恢复 3 人、重复点击不再发放；空位直接授予；黄巾同一人多项奖励逐项判断；
// 两人争同一名将、只剩一席并发领两名（玩家 / Agent）、跨季不可领取；名将榜 / 武将列表 / 领取状态 / 广播一致。
import assert from 'node:assert/strict';
import { after, afterEach, before, describe, test } from 'node:test';
import pg from 'pg';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { FACTIONS } from '../common/src/faction';
import type { FactionKey } from '../common/src/protocol-faction';
import {
  FACTION_HEROES,
  YT_HERO_BOSS,
  YT_HERO_RANKS,
  famousSourceKey,
  famousHeroForFaction,
  rollFamousAttrs,
  type FamousHeroDef,
} from '../common/src/hero';
import { WILD_FAMOUS_NAMES } from '../common/src/hero-wild';
import { attemptGrantFamousHero, grantFamousHero } from '../common/src/hero-db';
import { reservePendingHeroGrant } from '../common/src/hero-pending-db';
import { finishYtEvent, newYtNotifies, publishYtNotifies } from '../worker/src/yt-event';
import { grantFamousHeroWithBroadcast } from '../worker/src/hero-grant';
import type { TileNotify } from '../worker/src/tick-shared';
import { getCurrentSeason } from '../common/src/season-db';
import type { ServerBroadcastCreated } from '../common/src/server-broadcast';
import { RESET_TABLES } from '../common/src/season-tables';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import {
  attackLair,
  createFlowFixture,
  HOUR,
  insertPlayer,
  setCityArmy,
  type FlowFixture,
} from './faction-lair-fixture';

const dbUrl = process.env.TEST_DATABASE_URL;
const HEISHAN = FACTIONS.find((def) => def.key === 'heishan')!;
const WUHUAN = FACTIONS.find((def) => def.key === 'wuhuan')!;
const NANMAN = FACTIONS.find((def) => def.key === 'nanman')!;
const SHANYUE = FACTIONS.find((def) => def.key === 'shanyue')!;

async function callRole(
  pool: pg.Pool,
  accountId: string,
  role: 'player' | 'agent',
  op: number,
  data?: Record<string, unknown>,
): Promise<{ response: ResponseFrame; broadcasts: Array<{ op: number; push?: boolean; data?: Record<string, unknown> }> }> {
  const sent: ResponseFrame[] = [];
  const pushed: Array<{ op: number; push?: boolean; data?: Record<string, unknown> }> = [];
  const socket = {
    readyState: 1,
    OPEN: 1,
    send: (raw: string) => {
      const frame = JSON.parse(raw);
      if (frame.push) pushed.push(frame);
      else sent.push(frame);
    },
    close: () => undefined,
  } as never;
  const registry = new ConnectionRegistry();
  const conn: ConnInfo = {
    socket, ip: null, host: null, accountId, username: null, role, sessionId: null, connectedAt: new Date(),
  };
  registry.add(conn);
  const ctx: HandlerContext = { pool, registry, passwordDisabledHosts: new Set() };
  await handleMessage(ctx, conn, JSON.stringify({ op, seq: 1, data }));
  const response = sent.find((frame) => frame.op === op);
  assert.ok(response, `op ${op} 没有响应`);
  return { response, broadcasts: pushed };
}

async function callAs(pool: pg.Pool, accountId: string, op: number, data?: Record<string, unknown>): Promise<ResponseFrame> {
  return (await callRole(pool, accountId, 'player', op, data)).response;
}

async function grantWild(pool: pg.Pool, accountId: string, index: number): Promise<string> {
  const name = WILD_FAMOUS_NAMES[index];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const hero = await grantFamousHero(
      client,
      accountId,
      { name, source: { kind: 'wild' } },
      rollFamousAttrs(() => 0.5),
    );
    await client.query('COMMIT');
    assert.ok(hero, `在野名将 ${name} 授予失败`);
    return hero.id;
  } finally {
    client.release();
  }
}

async function grantPendingDirect(
  fx: FlowFixture,
  accountId: string,
  def: FamousHeroDef,
  seasonId: number,
  awardedAt = new Date(),
): Promise<string> {
  const client = await fx.pool.connect();
  try {
    await client.query('BEGIN');
    const row = await reservePendingHeroGrant(client, {
      accountId,
      heroName: def.name,
      source: famousSourceKey(def.source),
      seasonId,
      awardedAt,
    });
    await client.query('COMMIT');
    assert.ok(row, `待领资格 ${def.name} 创建失败`);
    return row.id;
  } finally {
    client.release();
  }
}

async function destroyFaction(
  fx: FlowFixture,
  player: { accountId: string; cityId: string },
  key: FactionKey,
  baseMs = Date.now() - 5 * HOUR,
): Promise<Date> {
  const lair = FACTIONS.find((def) => def.key === key)!.lair;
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
    assert.equal(last.outcome, camp === 19 ? 'destroyed' : 'won', `${key} 第 ${camp + 1} 营`);
  }
  return new Date(clock);
}

describe('满员保留名将待领取资格（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let fx: FlowFixture;
  let wildIndex = 0;

  async function nextWild(): Promise<number> {
    const index = wildIndex;
    wildIndex += 1;
    return index;
  }

  async function newPlayer(name: string, x: number, y: number) {
    const player = await insertPlayer(fx, `${name}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, x, y);
    return player;
  }

  before(async () => {
    fx = await createFlowFixture(dbUrl as string, 'hero_pending');
  });

  afterEach(async () => {
    if (!fx) return;
    await fx.pool.query(`DELETE FROM hero_pending_grants`);
    await fx.pool.query(`DELETE FROM famous_heroes`);
    await fx.pool.query(`DELETE FROM account_heroes`);
  });

  after(async () => {
    await fx?.close();
  });

  test('黑山满 3 人：只生成 1 个张燕待领，满员领取保留，腾出名额领取成功，重复点击不再发放', async () => {
    const p = await newPlayer('pending-heishan', HEISHAN.lair.x - 12, HEISHAN.lair.y + 12);
    const wildIds: string[] = [];
    for (let i = 0; i < 3; i += 1) wildIds.push(await grantWild(fx.pool, p.accountId, await nextWild()));
    const destroyedAt = await destroyFaction(fx, p, 'heishan');

    const pendingRows = await fx.pool.query(
      `SELECT id, account_id, hero_name, source, season_id, awarded_at FROM hero_pending_grants WHERE hero_name = '张燕'`,
    );
    assert.equal(pendingRows.rowCount, 1, '只生成 1 个张燕待领');
    const pending = pendingRows.rows[0] as { id: string; account_id: string; source: string; season_id: number; awarded_at: Date };
    assert.equal(pending.account_id, p.accountId);
    assert.equal(pending.source, 'faction:heishan');
    const season = await getCurrentSeason(fx.pool);
    assert.equal(pending.season_id, season!.id);
    assert.ok(Math.abs(pending.awarded_at.getTime() - destroyedAt.getTime()) < 60_000, '获奖时间记录');
    assert.equal((await fx.pool.query(`SELECT 1 FROM famous_heroes WHERE name = '张燕'`)).rowCount, 0, '待领不产生归属');
    const held = await fx.pool.query(`SELECT count(*)::int AS n FROM account_heroes WHERE account_id = $1 AND famous`, [p.accountId]);
    assert.equal(held.rows[0].n, 3, '待领不占已持有数量');

    const pendingEvents = await fx.pool.query(
      `SELECT detail FROM events WHERE account_id = $1 AND type = 'hero_grant_pending' AND detail->>'heroName' = '张燕'`,
      [p.accountId],
    );
    assert.equal(pendingEvents.rowCount, 1, '写待领事件');
    assert.equal((pendingEvents.rows[0].detail as { source: string }).source, '攻破黑山军老巢（最后一击）');
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM events WHERE account_id = $1 AND type = 'hero_granted'`, [p.accountId])).rows[0].n, 0, '待领不写 hero_granted 事件');
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM server_broadcasts WHERE type = 'hero_granted' AND detail->>'heroName' = '张燕'`)).rows[0].n, 0, '待领不发全服播报');
    const destroyedEvent = await fx.pool.query(
      `SELECT detail FROM events WHERE account_id = $1 AND type = 'faction_lair_destroyed' ORDER BY id DESC LIMIT 1`,
      [p.accountId],
    );
    assert.equal((destroyedEvent.rows[0].detail as { heroStatus: string }).heroStatus, 'pending', '灭亡事件区分待领');
    assert.ok((await fx.pool.query(`SELECT 1 FROM events WHERE account_id = $1 AND type = 'faction_lair_reward' LIMIT 1`, [p.accountId])).rowCount, '资源 / 排名奖励照常发');

    const heroesFrame = await callAs(fx.pool, p.accountId, Op.GET_HEROES, {});
    assert.equal(heroesFrame.ok, true);
    const view = heroesFrame.data as unknown as {
      famousCount: number; pendingCount: number;
      pendingClaims: Array<{ id: string; heroName: string; source: string; sourceLabel: string; awardedAt: string; expiresAt: string; canClaim: boolean }>;
      famousClaims: Array<{ name: string; ownerUsername: string | null; ownerCount: number }>;
    };
    assert.equal(view.famousCount, 3);
    assert.equal(view.pendingCount, 1);
    assert.equal(view.pendingClaims[0].id, pending.id);
    assert.equal(view.pendingClaims[0].heroName, '张燕');
    assert.equal(view.pendingClaims[0].source, 'faction:heishan');
    assert.match(view.pendingClaims[0].sourceLabel, /黑山军/);
    assert.equal(view.pendingClaims[0].expiresAt, season!.endAt.toISOString());
    assert.equal(view.pendingClaims[0].canClaim, false, '满员不可领');
    const claim = view.famousClaims.find((item) => item.name === '张燕');
    assert.equal(claim?.ownerUsername, null);
    assert.equal(claim?.ownerCount, 0, '待领期间名将榜仍显示未获得');

    const fullClaim = await callAs(fx.pool, p.accountId, Op.CLAIM_PENDING_HERO, { heroName: '张燕' });
    assert.equal(fullClaim.ok, false);
    assert.equal(fullClaim.error?.code, 'FAMOUS_HERO_CAP_REACHED');
    assert.equal((await fx.pool.query(`SELECT 1 FROM hero_pending_grants WHERE id = $1`, [pending.id])).rowCount, 1, '满员失败保留资格');
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM server_broadcasts WHERE type = 'hero_granted' AND detail->>'heroName' = '张燕'`)).rows[0].n, 0);

    const dismissed = await callAs(fx.pool, p.accountId, Op.DISMISS_HERO, { heroId: wildIds[0] });
    assert.equal(dismissed.ok, true);
    const afterDismiss = await callAs(fx.pool, p.accountId, Op.GET_HEROES, {});
    const view2 = afterDismiss.data as unknown as { pendingClaims: Array<{ canClaim: boolean }> };
    assert.equal(view2.pendingClaims[0].canClaim, true, '腾出名额后资格可领');

    const claimed = await callAs(fx.pool, p.accountId, Op.CLAIM_PENDING_HERO, { heroName: '张燕' });
    assert.equal(claimed.ok, true, JSON.stringify(claimed.error));
    const claimData = claimed.data as { hero: { name: string; famous: boolean }; pendingCount: number };
    assert.equal(claimData.hero.name, '张燕');
    assert.equal(claimData.hero.famous, true);
    assert.equal(claimData.pendingCount, 0);
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM hero_pending_grants WHERE account_id = $1`, [p.accountId])).rows[0].n, 0, '资格已核销');
    const owned = await fx.pool.query(`SELECT owner_account_id, source FROM famous_heroes WHERE name = '张燕'`);
    assert.equal(owned.rowCount, 1);
    assert.equal(owned.rows[0].owner_account_id, p.accountId);
    assert.equal(owned.rows[0].source, 'faction:heishan');
    const heldAfter = await fx.pool.query(`SELECT count(*)::int AS n FROM account_heroes WHERE account_id = $1 AND famous`, [p.accountId]);
    assert.equal(heldAfter.rows[0].n, 3, '武将数回到 3');
    const grantEvents = await fx.pool.query(
      `SELECT detail FROM events WHERE account_id = $1 AND type = 'hero_granted' AND detail->>'heroName' = '张燕'`,
      [p.accountId],
    );
    assert.equal(grantEvents.rowCount, 1);
    assert.equal((grantEvents.rows[0].detail as { fromPending: boolean }).fromPending, true);
    const broadcasts = await fx.pool.query(
      `SELECT detail FROM server_broadcasts WHERE type = 'hero_granted' AND detail->>'heroName' = '张燕'`,
    );
    assert.equal(broadcasts.rowCount, 1, '真正发放时才发全服播报');
    const bc = broadcasts.rows[0].detail as { username: string; heroName: string; source: string };
    assert.equal(bc.heroName, '张燕');
    assert.match(bc.username, /^pending-heishan-/);
    assert.match(bc.source, /黑山军/);
    const afterHeroes = await callAs(fx.pool, p.accountId, Op.GET_HEROES, {});
    const view3 = afterHeroes.data as unknown as {
      pendingCount: number; heroes: Array<{ name: string; famous: boolean }>;
      famousClaims: Array<{ name: string; ownerUsername: string | null; ownerCount: number }>;
    };
    assert.equal(view3.pendingCount, 0);
    assert.ok(view3.heroes.some((hero) => hero.name === '张燕' && hero.famous), '武将列表出现张燕');
    const claimAfter = view3.famousClaims.find((item) => item.name === '张燕');
    assert.equal(claimAfter?.ownerUsername, bc.username);
    assert.equal(claimAfter?.ownerCount, 1);

    const repeat = await callAs(fx.pool, p.accountId, Op.CLAIM_PENDING_HERO, { heroName: '张燕' });
    assert.equal(repeat.ok, false);
    assert.equal(repeat.error?.code, 'HERO_CLAIM_NOT_FOUND');
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM account_heroes WHERE account_id = $1 AND famous`, [p.accountId])).rows[0].n, 3, '重复点击不发放');
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM server_broadcasts WHERE type = 'hero_granted' AND detail->>'heroName' = '张燕'`)).rows[0].n, 1);
  });

  test('空位直接授予：不到 3 名照常直接发将、写 hero_granted 事件并播报，不产生待领', async () => {
    const p = await newPlayer('pending-direct', WUHUAN.lair.x - 12, WUHUAN.lair.y + 10);
    for (let i = 0; i < 2; i += 1) await grantWild(fx.pool, p.accountId, await nextWild());
    await destroyFaction(fx, p, 'wuhuan');
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM hero_pending_grants WHERE hero_name = '蹋顿'`)).rows[0].n, 0);
    const owned = await fx.pool.query(`SELECT owner_account_id FROM famous_heroes WHERE name = '蹋顿'`);
    assert.equal(owned.rows[0]?.owner_account_id, p.accountId);
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM events WHERE account_id = $1 AND type = 'hero_granted' AND detail->>'heroName' = '蹋顿'`, [p.accountId])).rows[0].n, 1);
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM server_broadcasts WHERE type = 'hero_granted' AND detail->>'heroName' = '蹋顿'`)).rows[0].n, 1);
    const destroyed = await fx.pool.query(
      `SELECT detail FROM events WHERE account_id = $1 AND type = 'faction_lair_destroyed' ORDER BY id DESC LIMIT 1`,
      [p.accountId],
    );
    assert.equal((destroyed.rows[0].detail as { heroStatus: string }).heroStatus, 'granted');
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM account_heroes WHERE account_id = $1 AND famous`, [p.accountId])).rows[0].n, 3);
  });

  test('黄巾同一人同时获得多项奖励：逐项判断（张角直接到手占满，张宝转为待领），排名奖励事件区分状态', async () => {
    const p = await newPlayer('pending-yt', NANMAN.lair.x - 12, NANMAN.lair.y + 14);
    for (let i = 0; i < 2; i += 1) await grantWild(fx.pool, p.accountId, await nextWild());
    const notifies: TileNotify[] = [];
    const broadcasts: ServerBroadcastCreated[] = [];
    const client = await fx.pool.connect();
    try {
      await client.query('BEGIN');
      const first = await grantFamousHeroWithBroadcast(client, p.accountId, YT_HERO_BOSS, notifies, broadcasts);
      assert.equal(first.status, 'granted');
      const second = await grantFamousHeroWithBroadcast(client, p.accountId, YT_HERO_RANKS[0], notifies, broadcasts);
      assert.equal(second.status, 'pending');
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    assert.equal(broadcasts.length, 1, '只有实际到手的张角播报');
    assert.equal(broadcasts[0].detail.heroName, '张角');
    assert.equal((await fx.pool.query(`SELECT 1 FROM famous_heroes WHERE name = '张角'`)).rowCount, 1);
    assert.equal((await fx.pool.query(`SELECT 1 FROM hero_pending_grants WHERE hero_name = '张宝' AND account_id = $1`, [p.accountId])).rowCount, 1);
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM account_heroes WHERE account_id = $1 AND famous`, [p.accountId])).rows[0].n, 3);

    // 贡献榜结算写 yt_reward 事件时带 heroStatus=pending 区分待领（第 2 名张梁；第 1 名张宝已被刚才的待领预留，不能重复预留）
    const full = await newPlayer('pending-yt-rank', NANMAN.lair.x - 10, NANMAN.lair.y + 20);
    for (let i = 0; i < 3; i += 1) await grantWild(fx.pool, full.accountId, await nextWild());
    const top = await newPlayer('pending-yt-top', NANMAN.lair.x - 8, NANMAN.lair.y + 24);
    const ev = await fx.pool.query(
      `INSERT INTO yt_events (ends_at, total_camps, status, finished_at, finish_reason)
       VALUES (now() + interval '1 hour', 1, 'active', NULL, NULL) RETURNING id`,
    );
    const eventId = (ev.rows[0] as { id: string }).id;
    await fx.pool.query(
      `INSERT INTO yt_contrib (event_id, account_id, killed) VALUES ($1, $2, 60), ($1, $3, 50)`,
      [eventId, top.accountId, full.accountId],
    );
    const c = await fx.pool.connect();
    try {
      await c.query('BEGIN');
      const n = newYtNotifies();
      const row = (await c.query(`SELECT * FROM yt_events WHERE id = $1 FOR UPDATE`, [eventId])).rows[0];
      await finishYtEvent(c, n, row, 'timeout');
      await c.query('COMMIT');
      await publishYtNotifies(fx.pool, n);
    } finally {
      c.release();
    }
    assert.equal((await fx.pool.query(`SELECT 1 FROM hero_pending_grants WHERE hero_name = '张梁' AND account_id = $1`, [full.accountId])).rowCount, 1, '满员时张梁转待领');
    assert.equal((await fx.pool.query(`SELECT 1 FROM hero_pending_grants WHERE hero_name = '张宝' AND account_id = $1`, [top.accountId])).rowCount, 0, '张宝已被预留，后续活动不可重复预留');
    const rewardEvent = await fx.pool.query(
      `SELECT detail FROM events WHERE account_id = $1 AND type = 'yt_reward' AND detail->>'eventId' = $2`,
      [full.accountId, eventId],
    );
    assert.equal((rewardEvent.rows[0].detail as { heroName: string }).heroName, '张梁');
    assert.equal((rewardEvent.rows[0].detail as { heroStatus: string }).heroStatus, 'pending');
  });

  test('两人争同一名将：A 满员待领独占保留，B 不能直接领或抢先拿；A 领取后 B 仍拿不到', async () => {
    const a = await newPlayer('pending-nanman-a', NANMAN.lair.x - 16, NANMAN.lair.y + 10);
    for (let i = 0; i < 3; i += 1) await grantWild(fx.pool, a.accountId, await nextWild());
    await destroyFaction(fx, a, 'nanman');
    const b = await newPlayer('pending-nanman-b', NANMAN.lair.x - 18, NANMAN.lair.y + 12);
    const def = famousHeroForFaction('nanman')!;
    const client = await fx.pool.connect();
    try {
      await client.query('BEGIN');
      const outcome = await attemptGrantFamousHero(client, b.accountId, def, rollFamousAttrs(() => 0.5));
      await client.query('COMMIT');
      assert.equal(outcome.status, 'reserved', 'B 直接授予被预留挡住');
    } finally {
      client.release();
    }
    const bClaim = await callAs(fx.pool, b.accountId, Op.CLAIM_PENDING_HERO, { heroName: '孟获' });
    assert.equal(bClaim.ok, false);
    assert.equal(bClaim.error?.code, 'FAMOUS_HERO_RESERVED', 'B 不能抢领他人的待领资格');
    assert.equal((await fx.pool.query(`SELECT 1 FROM famous_heroes WHERE name = '孟获'`)).rowCount, 0);
    const aDismiss = await fx.pool.query(
      `SELECT id FROM account_heroes WHERE account_id = $1 AND famous AND name <> '张燕' ORDER BY created_at LIMIT 1`,
      [a.accountId],
    );
    assert.equal((await callAs(fx.pool, a.accountId, Op.DISMISS_HERO, { heroId: aDismiss.rows[0].id })).ok, true);
    assert.equal((await callAs(fx.pool, a.accountId, Op.CLAIM_PENDING_HERO, { heroName: '孟获' })).ok, true);
    assert.equal((await fx.pool.query(`SELECT 1 FROM famous_heroes WHERE name = '孟获' AND owner_account_id = $1`, [a.accountId])).rowCount, 1);
    const client2 = await fx.pool.connect();
    try {
      await client2.query('BEGIN');
      const outcome = await attemptGrantFamousHero(client2, b.accountId, def, rollFamousAttrs(() => 0.5));
      await client2.query('COMMIT');
      assert.equal(outcome.status, 'taken', 'A 领取后 B 直接授予被归属挡住');
    } finally {
      client2.release();
    }
  });

  test('只剩一席同时领两名（玩家与 Agent 并发）：只成功一个、另一个满员保留资格，不突破 3 人', async () => {
    const p = await newPlayer('pending-race', SHANYUE.lair.x - 12, SHANYUE.lair.y + 16);
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) ids.push(await grantWild(fx.pool, p.accountId, await nextWild()));
    const season = await getCurrentSeason(fx.pool);
    const heroA = FACTION_HEROES[3]; // 费栈
    const heroB = YT_HERO_RANKS[1]; // 张梁
    await grantPendingDirect(fx, p.accountId, heroA, season!.id, new Date(Date.now() - 60_000));
    await grantPendingDirect(fx, p.accountId, heroB, season!.id, new Date(Date.now() - 30_000));
    assert.equal((await callAs(fx.pool, p.accountId, Op.DISMISS_HERO, { heroId: ids[0] })).ok, true);

    const [r1, r2] = await Promise.all([
      callRole(fx.pool, p.accountId, 'player', Op.CLAIM_PENDING_HERO, { heroName: heroA.name }),
      callRole(fx.pool, p.accountId, 'agent', Op.CLAIM_PENDING_HERO, { heroName: heroB.name }),
    ]);
    const results = [r1.response, r2.response];
    assert.equal(results.filter((r) => r.ok).length, 1, '只剩一席同时领两名只能成功一个');
    assert.equal(results.filter((r) => !r.ok && r.error?.code === 'FAMOUS_HERO_CAP_REACHED').length, 1);
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM account_heroes WHERE account_id = $1 AND famous`, [p.accountId])).rows[0].n, 3, '不突破 3 人');
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM hero_pending_grants WHERE account_id = $1`, [p.accountId])).rows[0].n, 1, '失败方保留资格');
    const ownedNames = await fx.pool.query(`SELECT name FROM famous_heroes WHERE owner_account_id = $1`, [p.accountId]);
    assert.equal(ownedNames.rowCount, 3, '原有 2 名在野 + 新领 1 名唯一名将');
    const broadcastCount = await fx.pool.query(
      `SELECT count(*)::int AS n FROM server_broadcasts WHERE type = 'hero_granted' AND detail->>'username' = (SELECT username FROM accounts WHERE id = $1)`,
      [p.accountId],
    );
    assert.equal(broadcastCount.rows[0].n, 1, '只播报成功领取的一个');
  });

  test('跨季不能领取：旧赛季资格不出现在待领取列表，领取返回 HERO_CLAIM_EXPIRED 且资格保留供核对', async () => {
    const p = await newPlayer('pending-season', SHANYUE.lair.x - 14, SHANYUE.lair.y + 18);
    const season = await getCurrentSeason(fx.pool);
    const old = await fx.pool.query(
      `INSERT INTO seasons (name, status, start_at, end_at, seed, time_scale)
       VALUES ('旧赛季', 'ended', now() - interval '40 days', now() - interval '12 days', 999, 1) RETURNING id`,
    );
    const oldId = (old.rows[0] as { id: number }).id;
    const pendingId = await grantPendingDirect(fx, p.accountId, YT_HERO_RANKS[0], season!.id);
    await fx.pool.query(`UPDATE hero_pending_grants SET season_id = $2 WHERE id = $1`, [pendingId, oldId]);
    const heroes = await callAs(fx.pool, p.accountId, Op.GET_HEROES, {});
    assert.equal((heroes.data as unknown as { pendingCount: number }).pendingCount, 0, '非本季资格不展示');
    const claim = await callAs(fx.pool, p.accountId, Op.CLAIM_PENDING_HERO, { heroName: '张宝' });
    assert.equal(claim.ok, false);
    assert.equal(claim.error?.code, 'HERO_CLAIM_EXPIRED');
    assert.equal((await fx.pool.query(`SELECT 1 FROM hero_pending_grants WHERE id = $1`, [pendingId])).rowCount, 1, '失败回滚保留资格');
    assert.ok(RESET_TABLES.includes('hero_pending_grants'), '换季清理表归类');
    assert.equal((await fx.pool.query(`SELECT 1 FROM famous_heroes WHERE name = '张宝' AND owner_account_id = $1`, [p.accountId])).rowCount, 0);
  });

  test('并发直接授予不突破 3 人：同一账号 2 名时同时授予两名不同唯一名将只成功 1 个', async () => {
    const p = await newPlayer('pending-direct-race', SHANYUE.lair.x - 10, SHANYUE.lair.y + 22);
    for (let i = 0; i < 2; i += 1) await grantWild(fx.pool, p.accountId, await nextWild());
    const defs = [FACTION_HEROES[0], FACTION_HEROES[1]];
    const run = async (def: FamousHeroDef) => {
      const c = await fx.pool.connect();
      try {
        await c.query('BEGIN');
        const outcome = await attemptGrantFamousHero(c, p.accountId, def, rollFamousAttrs(() => 0.5));
        await c.query('COMMIT');
        return outcome.status;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    };
    const statuses = await Promise.all(defs.map((def) => run(def)));
    assert.deepEqual([...statuses].sort(), ['cap_full', 'granted']);
    assert.equal((await fx.pool.query(`SELECT count(*)::int AS n FROM account_heroes WHERE account_id = $1 AND famous`, [p.accountId])).rows[0].n, 3);
  });
});
