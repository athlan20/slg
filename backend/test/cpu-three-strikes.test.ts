// AISLG-395：三板斧 CPU 优化单测与集成验证
// - 纯逻辑：dailyEventTypes / collectCtxNeeds 动态聚合不遗漏；
// - 集成（需 TEST_DATABASE_URL）：
//   1. perf-indexes-20261231.sql 可执行、通过 indisvalid 校验、可幂等重跑；
//   2. 大户超阈值 events（>200 出征/建造、>30 占领 + 无关事件）下任务/成就/活动进度与领奖完全一致；
//   3. GET_QUESTS / GET_ACTIVITIES 仅走 readPool（写池借用 = 0），CLAIM_* 走写池且刷新可见；
//   4. fetchRawCitiesData 与 loadAccountTroopPoolsView 对 world_tiles 仅扫 1 遍、零相关子查询、
//      inBattle 覆盖城池/野地受袭与 NPC 袭击、野地驻军总数与兵种汇总等价、0 野地边界不查 tile_army。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { DAILY_TASKS, dailyEventTypes, loadQuestState, shanghaiDayRange, todayInfo } from '../common/src/quest';
import {
  ACHIEVEMENTS,
  ACTIVITIES,
  ACTIVITY_START,
  claimActivity,
  claimQuest,
  loadActivitiesView,
  loadQuestsView,
  MAIN_QUESTS,
  SIDE_QUESTS,
} from '../common/src/quests';
import { collectCtxNeeds } from '../common/src/quests-queries';
import { Op, type InitiatorRole, type ResponseFrame } from '../common/src/protocol';
import type { ConnectionRegistry, ConnInfo } from '../api/src/connections';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { fetchRawCitiesData } from '../api/src/cities-state-data';
import { loadAccountTroopPoolsView } from '../api/src/views-troop-pools';
import { setTimeScaleCache } from '../common/src/time-scale';
import { createTempDatabase, type TempDatabase } from './season-test-db';

describe('AISLG-395 纯逻辑', () => {
  test('dailyEventTypes 动态提取 DAILY_TASKS 中的全部非空事件类型', () => {
    const expected = [...new Set(DAILY_TASKS.map((t) => t.eventType).filter((e) => e !== ''))];
    assert.deepEqual(dailyEventTypes(), expected);
    assert.ok(expected.length >= 5);
  });

  test('collectCtxNeeds 动态聚合最大阈值且区分全量/活动窗口', () => {
    const needs = collectCtxNeeds([
      ...MAIN_QUESTS.map((q) => ({ source: q.source, threshold: q.threshold, windowed: q.windowed })),
      ...SIDE_QUESTS.map((q) => ({ source: q.source, threshold: q.threshold, windowed: q.windowed })),
      ...ACHIEVEMENTS.flatMap((a) => a.tiers.map((t) => ({ source: a.source, threshold: t.threshold }))),
    ]);
    assert.equal(needs.eventsAll.get('march_started'), 200);
    assert.equal(needs.eventsAll.get('build_completed'), 200);
    assert.equal(needs.eventsAll.get('wilderness_occupied'), 30);
    assert.equal(needs.eventsAll.get('recruit_completed'), 10);
    assert.equal(needs.eventsSince.size, 0);
    assert.equal(needs.dailyPoints, false);

    const actNeeds = collectCtxNeeds(
      ACTIVITIES.flatMap((a) => a.tiers.map((t) => ({ source: t.source, threshold: t.threshold, windowed: t.windowed }))),
    );
    assert.equal(actNeeds.eventsAll.size, 0);
    assert.equal(actNeeds.eventsSince.get('build_completed'), 20);
    assert.equal(actNeeds.eventsSince.get('march_started'), 20);
    assert.equal(actNeeds.eventsSince.get('wilderness_occupied'), 10);
    assert.equal(actNeeds.dailyPoints, true);
    assert.equal(actNeeds.levels, false);
    assert.equal(actNeeds.techCount, false);
    assert.equal(actNeeds.heroCount, false);
  });
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('AISLG-395 集成验证（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let tmp: TempDatabase;
  let pool: pg.Pool;

  before(async () => {
    setTimeScaleCache(1);
    tmp = await createTempDatabase(dbUrl as string, 'aislg395');
    pool = new pg.Pool({ connectionString: tmp.url, max: 8 });
    await ensureSchema(pool);
  });

  after(async () => {
    await pool?.end();
    await tmp?.drop();
  });

  function makeReadWriteProxy() {
    let writeQueries = 0;
    let readQueries = 0;
    const writePool = new Proxy(pool, {
      get(target, prop, receiver) {
        if (prop === 'query') {
          return (...args: Parameters<pg.Pool['query']>) => {
            writeQueries += 1;
            return (target.query as (...a: unknown[]) => Promise<unknown>)(...args);
          };
        }
        if (prop === 'connect') {
          return async () => {
            writeQueries += 1;
            return target.connect();
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const readPool = new Proxy(pool, {
      get(target, prop, receiver) {
        if (prop === 'query') {
          return (...args: Parameters<pg.Pool['query']>) => {
            readQueries += 1;
            return (target.query as (...a: unknown[]) => Promise<unknown>)(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return {
      writePool,
      readPool,
      counts: () => ({ writeQueries, readQueries }),
      reset: () => {
        writeQueries = 0;
        readQueries = 0;
      },
    };
  }

  function makeSink(writePool: pg.Pool, readPool: pg.Pool) {
    const frames: ResponseFrame[] = [];
    const registry = {
      send: (_conn: ConnInfo, frame: ResponseFrame) => frames.push(frame),
      broadcast: () => 0,
    } as unknown as ConnectionRegistry;
    const ctx = {
      pool: writePool,
      readPool,
      registry,
      passwordDisabledHosts: new Set<string>(),
    } as unknown as HandlerContext;
    return { ctx, frames };
  }

  test('perf-indexes-20261231.sql 幂等创建并校验 idx_marches_marching_xy', async () => {
    const scriptPath = path.resolve(__dirname, '../scripts/perf-indexes-20261231.sql');
    await pool.query(`DROP INDEX IF EXISTS public.idx_marches_marching_xy`);
    for (let i = 0; i < 2; i += 1) {
      execFileSync('psql', [tmp.url, '-v', 'ON_ERROR_STOP=1', '-f', scriptPath], { stdio: 'pipe' });
    }
    const check = await pool.query<{ indisvalid: boolean; indexdef: string }>(
      `SELECT i.indisvalid, pg_get_indexdef(i.indexrelid) AS indexdef
       FROM pg_index i
       WHERE i.indexrelid = to_regclass('public.idx_marches_marching_xy')`,
    );
    assert.equal(check.rowCount, 1);
    assert.equal(check.rows[0].indisvalid, true);
    assert.match(check.rows[0].indexdef, /\(x, y\)/);
    assert.match(check.rows[0].indexdef, /WHERE \(status = 'marching'::text\)/);
  });

  test('大户超阈值 events：有界计数/EXISTS 进度与领奖一致，且只读查询仅走 readPool', async () => {
    const acc = (
      await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [`whale-${Date.now()}`])
    ).rows[0].id as string;
    await pool.query(`INSERT INTO cities (account_id, name, gold, wood, food) VALUES ($1, '主城', 0, 0, 0)`, [acc]);
    const { today } = await todayInfo(pool);
    const range = shanghaiDayRange(today);
    const todayTs = new Date(Date.parse(range.start) + 60_000).toISOString();
    const yesterdayTs = new Date(Date.parse(range.start) - 60_000).toISOString();
    const actTs = new Date(Date.parse(ACTIVITY_START) + 3_600_000).toISOString();

    // 写入 >200 条出征/建造、>30 条占领，及大量无关 march_completed 事件
    await pool.query(
      `INSERT INTO events (account_id, type, created_at)
       SELECT $1::uuid, 'march_started', $2::timestamptz FROM generate_series(1, 320)
       UNION ALL
       SELECT $1::uuid, 'build_completed', $2::timestamptz FROM generate_series(1, 250)
       UNION ALL
       SELECT $1::uuid, 'wilderness_occupied', $2::timestamptz FROM generate_series(1, 45)
       UNION ALL
       SELECT $1::uuid, 'recruit_completed', $2::timestamptz FROM generate_series(1, 15)
       UNION ALL
       SELECT $1::uuid, 'march_completed', $3::timestamptz FROM generate_series(1, 500)
       UNION ALL
       SELECT $1::uuid, 'research_started', $4::timestamptz FROM generate_series(1, 3)`,
      [acc, actTs, todayTs, yesterdayTs],
    );
    // 今日仅完成 1 条日常事件（build_completed）+ 恒完成 login
    await pool.query(
      `INSERT INTO events (account_id, type, created_at) VALUES ($1, 'build_completed', $2::timestamptz)`,
      [acc, todayTs],
    );

    const questState = await loadQuestState(pool, acc);
    const byId = new Map(questState.daily.map((d) => [d.id, d.done]));
    assert.equal(byId.get('login'), true);
    assert.equal(byId.get('build'), true);
    assert.equal(byId.get('research'), false, '昨日事件不应计入今日日常');
    assert.equal(byId.get('march'), false, '活动日事件不在今日范围内');
    assert.equal(byId.get('recruit'), false);
    assert.equal(byId.get('occupy'), false);

    // 验证只读路由：GET_QUESTS / GET_ACTIVITIES 不触碰写池
    const proxy = makeReadWriteProxy();
    const { ctx, frames } = makeSink(proxy.writePool, proxy.readPool);
    const conn = { accountId: acc, role: 'player' as InitiatorRole } as unknown as ConnInfo;

    proxy.reset();
    await handleMessage(ctx, conn, JSON.stringify({ op: Op.GET_QUESTS, seq: 1, data: {} }));
    assert.equal(frames[frames.length - 1].ok, true);
    assert.equal(proxy.counts().writeQueries, 0, 'GET_QUESTS 不应触碰写池');
    assert.ok(proxy.counts().readQueries > 0, 'GET_QUESTS 应走 readPool');

    proxy.reset();
    await handleMessage(ctx, conn, JSON.stringify({ op: Op.GET_ACTIVITIES, seq: 2, data: {} }));
    assert.equal(frames[frames.length - 1].ok, true);
    assert.equal(proxy.counts().writeQueries, 0, 'GET_ACTIVITIES 不应触碰写池');
    assert.ok(proxy.counts().readQueries > 0, 'GET_ACTIVITIES 应走 readPool');

    const quests = await loadQuestsView(pool, acc);
    const aWar = quests.achievements.find((a) => a.id === 'a_war')!;
    const aBuild = quests.achievements.find((a) => a.id === 'a_build')!;
    const aLand = quests.achievements.find((a) => a.id === 'a_land')!;
    assert.equal(aWar.value, 200, 'a_war 按最高阈值 200 有界封顶');
    assert.equal(aBuild.value, 200, 'a_build 按最高阈值 200 有界封顶');
    assert.equal(aLand.value, 30, 'a_land 按最高阈值 30 有界封顶');
    assert.equal(aWar.tiers.every((t) => t.done), true);
    assert.equal(aBuild.tiers.every((t) => t.done), true);
    assert.equal(aLand.tiers.every((t) => t.done), true);
    assert.equal(quests.side.find((s) => s.id === 's_build')?.done, true);
    assert.equal(quests.side.find((s) => s.id === 's_army')?.done, true);
    assert.equal(quests.side.find((s) => s.id === 's_scout')?.done, true);

    // 成就最高档与支线可正常领奖，且走写池后刷新可见 claimed=true
    const claimed = await claimQuest(pool, acc, 'achv', 'a_war:2');
    assert.equal(claimed.reward.gold, 8000);
    const afterQuests = await loadQuestsView(pool, acc);
    assert.equal(afterQuests.achievements.find((a) => a.id === 'a_war')?.tiers[2].claimed, true);

    // 活动视图（窗口内事件已超过 20/10）
    const acts = await loadActivitiesView(pool, acc);
    const dailyAct = acts.find((a) => a.id === 'act_daily')!;
    assert.equal(dailyAct.tiers.find((t) => t.id === 'act_daily:3')?.done, false, '今日活跃仅 2 点');

    // 再补 1 条今日日常事件使活跃点达到 3，测试 CLAIM_ACTIVITY 走写池并立即可见
    await pool.query(
      `INSERT INTO events (account_id, type, created_at) VALUES ($1, 'march_started', $2::timestamptz)`,
      [acc, todayTs],
    );
    proxy.reset();
    await handleMessage(ctx, conn, JSON.stringify({ op: Op.CLAIM_ACTIVITY, seq: 3, data: { id: 'act_daily:3' } }));
    assert.equal(frames[frames.length - 1].ok, true);
    assert.ok(proxy.counts().writeQueries > 0, 'CLAIM_ACTIVITY 应走写池');
    const actResp = (frames[frames.length - 1].data?.activities ?? []) as Array<{ id: string; tiers: Array<{ id: string; claimed: boolean }> }>;
    assert.equal(actResp.find((a) => a.id === 'act_daily')?.tiers.find((t) => t.id === 'act_daily:3')?.claimed, true);

    // 如果 ACTIVITY_START..END 包含当前时间，亦可验证 claimActivity 限时活动；否则直接验证 claimActivity 窗口外拒绝
    await assert.rejects(() => claimActivity(pool, acc, 'act_daily:7'));
  });

  test('cities-state-data 与 views-troop-pools：单次扫 world_tiles、inBattle 与野地驻军等价、0 野地边界', async () => {
    const mkAcc = async (name: string) =>
      (await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [`${name}-${Date.now()}`])).rows[0].id as string;
    const acc = await mkAcc('c395-owner');
    const attacker = await mkAcc('c395-attacker');
    const emptyAcc = await mkAcc('c395-empty');

    const mkCity = async (owner: string, name: string, x: number, y: number, offsetMs: number) => {
      const id = (
        await pool.query(
          `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron, x, y, created_at)
           VALUES ($1, $2, 1000, 1000, 5000, 1000, 1000, $3, $4, now() + ($5::int * interval '1 millisecond'))
           RETURNING id`,
          [owner, name, x, y, offsetMs],
        )
      ).rows[0].id as string;
      await pool.query(
        `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id)
         VALUES ($1, $2, 'plain', 'city', 0, $3)`,
        [x, y, id],
      );
      return id;
    };

    const cCityAttacked = await mkCity(acc, '城池受袭', 810, 810, 0);
    const cWildAttacked = await mkCity(acc, '野地受袭', 811, 811, 1);
    const cNpcAttacked = await mkCity(acc, 'NPC来袭', 812, 812, 2);
    const cPeace = await mkCity(acc, '和平城', 813, 813, 3);
    const cAttacker = await mkCity(attacker, '敌城', 820, 820, 0);
    await mkCity(emptyAcc, '零野地城', 830, 830, 0);

    // 野地与驻军（同格多兵种 + 0 驻军野地）
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES
         (815, 815, 'grass', 'wilderness', 3, $1),
         (816, 816, 'forest', 'wilderness', 2, $1),
         (817, 817, 'hill', 'wilderness', 4, $2)`,
      [cWildAttacked, cPeace],
    );
    await pool.query(
      `INSERT INTO tile_army (x, y, troop, count) VALUES
         (815, 815, 'pikeman', 120),
         (815, 815, 'archer', 30),
         (817, 817, 'cavalry', 50)`,
    );
    // 在途行军：分别攻击城池与野地；已返程行军不应触发 inBattle
    await pool.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at) VALUES
         ($1, $2, 810, 810, '{"militia":10}', 'plunder', 'marching', 'player', now() + interval '1 hour'),
         ($1, $2, 815, 815, '{"militia":10}', 'occupy', 'marching', 'player', now() + interval '1 hour'),
         ($1, $2, 813, 813, '{"militia":10}', 'plunder', 'returned', 'player', now() - interval '1 hour')`,
      [attacker, cAttacker],
    );
    // 未结 NPC 来袭
    await pool.query(
      `INSERT INTO npc_attacks (account_id, target_city_id, x, y, target, level, army, arrive_at)
       VALUES ($1, $2, 812, 812, 'city', 1, '{"militia":5}', now() + interval '30 min')`,
      [acc, cNpcAttacked],
    );

    // 统计 fetchRawCitiesData 对 world_tiles 的扫描次数与相关子查询
    const seenCitiesSql: string[] = [];
    const trackedPool = new Proxy(pool, {
      get(target, prop, receiver) {
        if (prop === 'query') {
          return (sql: string, params?: unknown[]) => {
            if (typeof sql === 'string') seenCitiesSql.push(sql);
            return (target.query as (s: string, p?: unknown[]) => Promise<unknown>)(sql, params);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const raw = await fetchRawCitiesData(trackedPool, acc, { kind: 'all' });
    assert.equal(raw.kind, 'ok');
    const wtQueries = seenCitiesSql.filter((s) => /\bworld_tiles\b/i.test(s));
    assert.equal(wtQueries.length, 1, `fetchRawCitiesData 应只查 1 次 world_tiles（实际 ${wtQueries.length}）`);
    assert.ok(!wtQueries[0].includes('tile_army'), 'qTerritory 不应包含 tile_army 相关子查询');

    assert.equal(raw.data.inBattle.has(cCityAttacked), true, '城池受袭应判定 inBattle');
    assert.equal(raw.data.inBattle.has(cWildAttacked), true, '野地受袭应判定 inBattle');
    assert.equal(raw.data.inBattle.has(cNpcAttacked), true, 'NPC 来袭应判定 inBattle');
    assert.equal(raw.data.inBattle.has(cPeace), false, '已返程行军不应判定 inBattle');

    // 野地驻军总数与城级兵种构成等价
    const wildTiles = raw.data.territoryByCity.get(cWildAttacked) ?? [];
    assert.equal(wildTiles.length, 2);
    assert.equal(wildTiles.find((t) => t.x === 815 && t.y === 815)?.garrison, 150);
    assert.equal(wildTiles.find((t) => t.x === 816 && t.y === 816)?.garrison, 0);
    assert.deepEqual(raw.data.tileArmyByCity.get(cWildAttacked), { pikeman: 120, archer: 30 });
    assert.deepEqual(raw.data.tileArmyByCity.get(cPeace), { cavalry: 50 });

    // loadAccountTroopPoolsView：只扫 1 次 world_tiles
    const client = await pool.connect();
    try {
      const seenPoolsSql: string[] = [];
      const origQuery = client.query.bind(client);
      client.query = ((sql: unknown, ...rest: unknown[]) => {
        if (typeof sql === 'string') seenPoolsSql.push(sql);
        return (origQuery as (...a: unknown[]) => Promise<unknown>)(sql, ...rest);
      }) as typeof client.query;
      const views = await loadAccountTroopPoolsView(client, acc);
      assert.equal(views.length, 4);
      const poolsWt = seenPoolsSql.filter((s) => /\bworld_tiles\b/i.test(s));
      assert.equal(poolsWt.length, 1, `views-troop-pools 应只查 1 次 world_tiles（实际 ${poolsWt.length}）`);
      assert.ok(!poolsWt[0].includes('tile_army'), 'territoryRes 不应嵌套 tile_army');
      assert.equal(seenPoolsSql.filter((s) => /\btile_army\b/i.test(s)).length, 1);

      // 0 野地边界（仅城池自身行在 world_tiles；无 world_tiles 行时彻底跳过 tile_army）
      const bareAcc = await mkAcc('c395-bare');
      await pool.query(
        `INSERT INTO cities (account_id, name, gold, wood, food, x, y) VALUES ($1, '孤城', 100, 100, 100, 840, 840)`,
        [bareAcc],
      );
      seenPoolsSql.length = 0;
      const bareViews = await loadAccountTroopPoolsView(client, bareAcc);
      assert.equal(bareViews.length, 1);
      assert.equal(seenPoolsSql.filter((s) => /\btile_army\b/i.test(s)).length, 0, '0 地块时应跳过 tile_army SQL');
    } finally {
      client.release();
    }

    // fetchRawCitiesData 0 野地 + 无 world_tiles 行边界
    const bareAcc2 = await mkAcc('c395-bare2');
    await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, x, y) VALUES ($1, '孤城2', 100, 100, 100, 841, 841)`,
      [bareAcc2],
    );
    seenCitiesSql.length = 0;
    const bareRaw = await fetchRawCitiesData(trackedPool, bareAcc2, { kind: 'all' });
    assert.equal(bareRaw.kind, 'ok');
    assert.equal(seenCitiesSql.filter((s) => /\btile_army\b/i.test(s)).length, 0, '0 地块时应跳过 tile_army SQL');
    assert.equal(bareRaw.data.inBattle.size, 0);
  });
});
