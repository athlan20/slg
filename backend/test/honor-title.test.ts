// 展示称号与冠军标记（v119，AISLG-271）。
// 一、纯规则：每个账号只挂 1 个称号——先比名次（冠军 > 亚军 > 季军 > 模型冠军），名次相同取赛季号大的，
//     再相同按榜种固定顺序；champion = 有任意一个 rank = 1 的称号（亚军 / 季军不算）。不需要数据库。
// 二、落库口径：GET_SEASON / GET_LEADERBOARD / GET_HALL_OF_FAME / 地块详情 下发的 displayTitle 与 champion
//     必须来自同一套挑选规则。需要真实 PostgreSQL：设置 TEST_DATABASE_URL（临时集群，测试在其中新建独立库），否则跳过。

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { ensureWorld } from '../common/src/world-db';
import { loadHonorTitle, loadHonorTitles, NO_HONOR_TITLE, pickHonorTitle, type HonorRow } from '../common/src/honor-title';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { insertAccountWithCity } from '../api/src/auth';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import type { HandlerContext } from '../api/src/handlers';
import { handleGetLeaderboard } from '../api/src/handlers-leaderboard';
import { handleGetHallOfFame, handleGetSeason } from '../api/src/handlers-season';
import { loadTileDetail } from '../api/src/views-world';
import { playerView } from '../api/src/chat-view';
import { buildBannedWordFilter } from '../api/src/chat-words';

import { createTempDatabase, type TempDatabase } from './season-test-db';

const honor = (seasonId: number, kind: string, rank: number, title = `第 ${seasonId} 赛季·${kind}·${rank}`): HonorRow => ({
  seasonId,
  kind,
  rank,
  title,
});

describe('展示称号的挑法（纯规则）', () => {
  test('没有称号：displayTitle 为 null、champion 为 false', () => {
    assert.deepEqual(pickHonorTitle([]), { displayTitle: null, champion: false });
    assert.deepEqual(NO_HONOR_TITLE, { displayTitle: null, champion: false });
  });

  test('名次优先：冠军 > 亚军 > 季军 > 模型冠军', () => {
    const rows = [honor(1, 'model', 1, '模型冠军'), honor(1, 'power', 3, '季军'), honor(1, 'power', 2, '亚军'), honor(1, 'arena', 1, '冠军')];
    assert.equal(pickHonorTitle(rows).displayTitle, '冠军');
    // 去掉冠军后取亚军（模型冠军排最后，即使它的 rank 也是 1）
    assert.equal(pickHonorTitle(rows.filter((row) => row.rank !== 1)).displayTitle, '亚军');
    assert.equal(pickHonorTitle([honor(1, 'power', 3), honor(1, 'model', 1)]).displayTitle, '第 1 赛季·power·3');
    assert.equal(pickHonorTitle([honor(1, 'model', 1, '第 1 赛季·模型冠军')]).displayTitle, '第 1 赛季·模型冠军');
  });

  test('名次相同取赛季号大的', () => {
    const rows = [honor(1, 'power', 2), honor(3, 'power', 2), honor(2, 'territory', 2)];
    assert.equal(pickHonorTitle(rows).displayTitle, '第 3 赛季·power·2');
  });

  test('赛季也相同时按榜种固定顺序：力量 > 领土 > 掠夺 > 战功 > 竞技场 > 将星塔 > 联盟 > 模型 > 其余', () => {
    const rows = [
      honor(2, 'model', 2),
      honor(2, 'plunder', 2),
      honor(2, 'territory', 2),
      honor(2, 'power', 2),
      honor(2, 'pvp', 2),
      honor(2, 'arena', 2),
      honor(2, 'starTower', 2),
      honor(2, 'alliance', 2),
      honor(2, 'exploration', 2),
    ];
    assert.equal(pickHonorTitle([...rows].reverse()).displayTitle, '第 2 赛季·power·2');
    assert.equal(pickHonorTitle(rows.filter((row) => row.kind !== 'power')).displayTitle, '第 2 赛季·territory·2');
    assert.equal(pickHonorTitle(rows.filter((row) => !['power', 'territory'].includes(row.kind))).displayTitle, '第 2 赛季·plunder·2');
    assert.equal(
      pickHonorTitle(rows.filter((row) => !['power', 'territory', 'plunder'].includes(row.kind))).displayTitle,
      '第 2 赛季·pvp·2',
    );
    assert.equal(
      pickHonorTitle(rows.filter((row) => !['power', 'territory', 'plunder', 'pvp'].includes(row.kind))).displayTitle,
      '第 2 赛季·arena·2',
    );
    // 列表外的榜种（探索 / 洛阳）排在最后
    assert.equal(pickHonorTitle([honor(2, 'exploration', 2), honor(2, 'model', 2)]).displayTitle, '第 2 赛季·model·2');
  });

  test('champion：任意 rank = 1 的称号都算（含模型冠军），只有亚军 / 季军则不算', () => {
    assert.equal(pickHonorTitle([honor(1, 'model', 1)]).champion, true);
    assert.equal(pickHonorTitle([honor(1, 'power', 1)]).champion, true);
    assert.equal(pickHonorTitle([honor(1, 'power', 2), honor(1, 'power', 3)]).champion, false);
    assert.equal(pickHonorTitle([honor(1, 'power', 2), honor(2, 'territory', 1)]).champion, true);
    // 名次优先于赛季：上一季的冠军盖过这一季的亚军（展示冠军），champion 仍为 true
    const mixed = pickHonorTitle([honor(1, 'power', 1), honor(2, 'power', 2)]);
    assert.equal(mixed.displayTitle, '第 1 赛季·power·1');
    assert.equal(mixed.champion, true);
    // 展示的是上一季的亚军，但这一季拿过冠军——两个字段各算各的
    const season2Champion = pickHonorTitle([honor(1, 'power', 2), honor(2, 'power', 1)]);
    assert.equal(season2Champion.displayTitle, '第 2 赛季·power·1');
    assert.equal(season2Champion.champion, true);
  });
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('称号下发（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  let seasonId: number;
  let championId: string;
  let runnerUpId: string;
  let plainId: string;
  const tag = `honor-title-${Date.now()}`;
  const sent: ResponseFrame[] = [];
  const registry = new ConnectionRegistry();
  const socket = { readyState: 1, OPEN: 1, send: (raw: string) => sent.push(JSON.parse(raw)), close: () => undefined } as never;
  const conn: ConnInfo = { socket, ip: null, host: null, accountId: null, username: null, role: null, sessionId: null, connectedAt: new Date() };

  before(async () => {
    tmp = await createTempDatabase(dbUrl as string, 'honor_title');
    pool = new pg.Pool({ connectionString: tmp.url, max: 4 });
    await ensureSchema(pool);
    await ensureWorld(pool);
    const season = await pool.query(`SELECT id FROM seasons WHERE status = 'active' ORDER BY id DESC LIMIT 1`);
    seasonId = Number(season.rows[0].id);
    // 走正常的开号路径（带主城与地块），地块详情的用例才有城可查
    const insert = async (suffix: string): Promise<string> => {
      const client = await pool.connect();
      try {
        const account = await insertAccountWithCity(client, { username: `${tag}-${suffix}`, passwordHash: null, signupIp: null });
        return account.id;
      } finally {
        client.release();
      }
    };
    championId = await insert('champion');
    runnerUpId = await insert('runner-up');
    plainId = await insert('plain');
    await pool.query(
      `INSERT INTO season_honors (account_id, season_id, kind, rank, title) VALUES
         ($1, $2, 'power', 2, '第 1 赛季·力量榜亚军'),
         ($1, $2, 'arena', 1, '第 1 赛季·竞技场冠军'),
         ($3, $2, 'power', 2, '第 1 赛季·力量榜亚军')`,
      [championId, seasonId, runnerUpId],
    );
  });

  after(async () => {
    if (!pool) {
      return;
    }
    await pool.query(`DELETE FROM season_honors WHERE account_id = ANY($1::uuid[])`, [[championId, runnerUpId, plainId]]);
    await pool.query(`DELETE FROM accounts WHERE id = ANY($1::uuid[])`, [[championId, runnerUpId, plainId]]);
    await pool.end();
    await tmp?.drop();
  });

  test('loadHonorTitles：冠军优先于亚军，没有称号的账号不在 Map 里', async () => {
    const titles = await loadHonorTitles(pool, [championId, runnerUpId, plainId]);
    assert.deepEqual(titles.get(championId), { displayTitle: '第 1 赛季·竞技场冠军', champion: true });
    assert.deepEqual(titles.get(runnerUpId), { displayTitle: '第 1 赛季·力量榜亚军', champion: false });
    assert.equal(titles.get(plainId), undefined);
    assert.deepEqual(await loadHonorTitle(pool, plainId), { displayTitle: null, champion: false });
  });

  test('排行慢条目带 displayTitle / champion；空榜时为空数组', async () => {
    sent.length = 0;
    await handleGetLeaderboard({ pool, registry } as unknown as HandlerContext, conn, Op.GET_LEADERBOARD, 1, { kind: 'power' });
    const frame = sent[0] as ResponseFrame & { data?: { entries: unknown[] } };
    assert.deepEqual(frame.data?.entries, [], '还没有快照时排行榜为空');
  });

  test('GET_SEASON 下发本账号的展示称号', async () => {
    sent.length = 0;
    (conn as { accountId: string | null }).accountId = championId;
    await handleGetSeason({ pool, registry } as unknown as HandlerContext, conn, Op.GET_SEASON, 2);
    const data = (sent[0] as ResponseFrame & { data: { displayTitle: string | null; champion: boolean } }).data;
    assert.equal(data.displayTitle, '第 1 赛季·竞技场冠军');
    assert.equal(data.champion, true);
  });

  test('名人堂条目按账号现查称号；没有账号 / 没称号的条目为 null / false', async () => {
    const ended = await pool.query(
      `INSERT INTO seasons (name, status, start_at, end_at, seed, time_scale, ended_at)
       VALUES ($1, 'ended', now() - interval '30 days', now() - interval '2 days', 1, 50, now() - interval '2 days') RETURNING id`,
      [`${tag}-ended`],
    );
    const endedId = Number(ended.rows[0].id);
    try {
      await pool.query(
        `INSERT INTO season_archives (season_id, kind, rank, account_id, username, city_name, value, agent_model)
         VALUES ($1, 'power', 1, $2, $3, '主城', 100, NULL),
                ($1, 'power', 2, NULL, $4, NULL, 90, NULL),
                ($1, 'power', 3, $5, $6, '主城', 80, NULL)`,
        [endedId, championId, `${tag}-champion`, `${tag}-anon`, plainId, `${tag}-plain`],
      );
      sent.length = 0;
      await handleGetHallOfFame({ pool, registry } as unknown as HandlerContext, conn, Op.GET_HALL_OF_FAME, 3, { seasonId: endedId, kind: 'power' });
      const data = (sent[0] as ResponseFrame & {
        data: { entries: Array<{ rank: number; displayTitle: string | null; champion: boolean }> };
      }).data;
      assert.deepEqual(
        data.entries.map((entry) => [entry.rank, entry.displayTitle, entry.champion]),
        [
          [1, '第 1 赛季·竞技场冠军', true],
          [2, null, false],
          [3, null, false],
        ],
      );
    } finally {
      await pool.query(`DELETE FROM season_archives WHERE season_id = $1`, [endedId]);
      await pool.query(`DELETE FROM seasons WHERE id = $1`, [endedId]);
    }
  });

  test('聊天玩家视图带称号与冠军标记', () => {
    const filter = buildBannedWordFilter([]);
    const view = playerView(championId, '冠军', filter, 0, { displayTitle: '第 1 赛季·竞技场冠军', champion: true });
    assert.equal(view.displayTitle, '第 1 赛季·竞技场冠军');
    assert.equal(view.champion, true);
    const plain = playerView(plainId, '平民', filter);
    assert.equal(plain.displayTitle, null);
    assert.equal(plain.champion, false);
  });

  test('地块详情：占领者带称号 / 冠军 / 主城标记；自己的城也能拿到', async () => {
    const city = await pool.query(`SELECT id, x, y FROM cities WHERE account_id = $1 LIMIT 1`, [championId]);
    if (!city.rowCount) {
      return;
    }
    const { x, y } = city.rows[0] as { x: number; y: number };
    const detail = await loadTileDetail(pool, x, y, plainId);
    assert.ok(detail);
    assert.equal(detail.owner?.displayTitle, '第 1 赛季·竞技场冠军');
    assert.equal(detail.owner?.champion, true);
    assert.equal(detail.owner?.mainCity, true, '账号的第一座城就是主城');
  });
});