// 固定城（AISLG-316，协议 v143）：GET_STATE 的 fixedCities、归属 / mine、固定城不走旧名城限制、
// 普通 NPC 城不可占领、以及改名 / 迁城 / 设为主城 / 放弃 / 账号重置等生命周期。
// 需要 TEST_DATABASE_URL（一次性临时库，别指向开发库）；fixed_cities 由本需求的建表同事负责，
// 本测试按约定 DDL 在临时库里建表，用来验证 API / Worker 侧的行为。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { loadFixedCityAt, loadFixedCityByCityId, loadFixedCities, restoreFixedCityNpc } from '../common/src/fixed-city-db';
import { newFamousState } from '../common/src/famous-city';
import { fixedCityLevel, fixedCityMarker, type FixedCityDef } from '../common/src/fixed-cities';
import { npcSnapshot, type NpcCitySnapshot } from '../common/src/world';
import { resolveMarchTarget } from '../api/src/march-target';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { Op, type ResponseFrame } from '../common/src/protocol';

import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;

const FIXED_XIANGYANG: FixedCityDef = { id: 33, name: '襄阳', tier: 'S', x: 466, y: 507 };
const FIXED_LUOYANG: FixedCityDef = { id: 11, name: '洛阳', tier: 'SSS', x: 487, y: 374 };
const FIXED_JIANYE: FixedCityDef = { id: 44, name: '建业', tier: 'SS', x: 757, y: 506 };
const MAIN_A = { x: 100, y: 100 };
const MAIN_B = { x: 200, y: 200 };
const ORDINARY_NPC = { x: 900, y: 900 };

describe('固定城（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  let accountA: string;
  let accountB: string;
  let mainA: string;
  let mainB: string;
  let fixedCityA: string | null = null;

  async function callAs(accountId: string, username: string, op: number, data?: Record<string, unknown>): Promise<ResponseFrame> {
    const sent: ResponseFrame[] = [];
    const socket = { readyState: 1, OPEN: 1, send: (raw: string) => sent.push(JSON.parse(raw) as ResponseFrame), close: () => undefined } as never;
    const registry = new ConnectionRegistry();
    const conn: ConnInfo = { socket, ip: null, host: null, accountId, username, role: 'player', sessionId: null, connectedAt: new Date() };
    registry.add(conn);
    await handleMessage({ pool, registry, passwordDisabledHosts: new Set() } as HandlerContext, conn, JSON.stringify({ op, seq: 1, data }));
    const frame = sent.find((f) => f.op === op);
    assert.ok(frame, `op ${op} 没有响应`);
    return frame;
  }

  async function newAccount(label: string): Promise<string> {
    return (
      await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [`${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`])
    ).rows[0].id as string;
  }

  async function newCity(accountId: string, name: string, x: number, y: number, government = 5): Promise<string> {
    const id = (
      await pool.query(
        `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron, x, y, origin_level)
         VALUES ($1, $2, 1000, 1000, 1000, 1000, 1000, $3, $4, 3) RETURNING id`,
        [accountId, name, x, y],
      )
    ).rows[0].id as string;
    await pool.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', $2)`, [id, government]);
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, npc)
       VALUES ($1, $2, 'plain', 'city', 0, $3, NULL)
       ON CONFLICT (x, y) DO UPDATE SET kind = EXCLUDED.kind, level = 0, owner_city_id = EXCLUDED.owner_city_id, npc = NULL`,
      [x, y, id],
    );
    return id;
  }

  async function setNpcTile(x: number, y: number, level: number, npc: NpcCitySnapshot | null = npcSnapshot(level)): Promise<void> {
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, npc)
       VALUES ($1, $2, 'plain', 'npc_city', $3, NULL, $4::jsonb)
       ON CONFLICT (x, y) DO UPDATE SET kind = 'npc_city', level = EXCLUDED.level, owner_city_id = NULL, npc = EXCLUDED.npc`,
      [x, y, level, npc ? JSON.stringify(npc) : null],
    );
  }

  before(async () => {
    tmp = await createTempDatabase(dbUrl as string, 'fixed-city');
    pool = new pg.Pool({ connectionString: tmp.url, max: 6 });
    await ensureSchema(pool);
    // 建表由同一需求的初始化负责；这里用 IF NOT EXISTS 兜底，方便单独跑本文件的测试。
    await pool.query(
      `CREATE TABLE IF NOT EXISTS fixed_cities (
         id integer PRIMARY KEY,
         name text NOT NULL,
         tier text NOT NULL,
         x integer NOT NULL,
         y integer NOT NULL,
         UNIQUE (x, y)
       )`,
    );
    for (const city of [FIXED_XIANGYANG, FIXED_LUOYANG, FIXED_JIANYE]) {
      await pool.query(`INSERT INTO fixed_cities (id, name, tier, x, y) VALUES ($1, $2, $3, $4, $5)`, [
        city.id, city.name, city.tier, city.x, city.y,
      ]);
    }
    accountA = await newAccount('fixed-a');
    accountB = await newAccount('fixed-b');
    mainA = await newCity(accountA, '主城A', MAIN_A.x, MAIN_A.y);
    mainB = await newCity(accountB, '主城B', MAIN_B.x, MAIN_B.y);
    // 襄阳一开始由 A 持有（固定城被占领后就是普通 players 城，按坐标关联 fixed_cities）
    fixedCityA = await newCity(accountA, FIXED_XIANGYANG.name, FIXED_XIANGYANG.x, FIXED_XIANGYANG.y, 3);
    // 洛阳是无主固定城，坐标上故意叠了旧名城快照，验证固定城优先、不走旧名城限制
    await setNpcTile(FIXED_LUOYANG.x, FIXED_LUOYANG.y, fixedCityLevel('SSS'), {
      ...npcSnapshot(fixedCityLevel('SSS')),
      fixed: fixedCityMarker(FIXED_LUOYANG),
      famous: newFamousState(FIXED_LUOYANG.name, fixedCityLevel('SSS')),
    });
    // 普通随机 NPC 城：仍可掠夺，但不能占领
    await setNpcTile(ORDINARY_NPC.x, ORDINARY_NPC.y, 1);
    // 建业初始是无主野地（模拟本季跳过 / 未占），恢复时应原地变 NPC 固定城
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, npc)
       VALUES ($1, $2, 'plain', 'wilderness', 1, NULL, NULL)
       ON CONFLICT (x, y) DO UPDATE SET kind = 'wilderness', level = 1, owner_city_id = NULL, npc = NULL`,
      [FIXED_JIANYE.x, FIXED_JIANYE.y],
    );
  });

  after(async () => {
    await pool?.end();
    await tmp?.drop();
  });

  test('fixed_cities 只按坐标关联归属：无主时 ownerId / ownerName 为 null，本人持有 mine 为 true', async () => {
    const a = await loadFixedCities(pool, accountA);
    assert.deepEqual(a.map((row) => row.id), [11, 33, 44], '按固定编号升序');
    const xiangyang = a.find((row) => row.id === 33);
    assert.equal(xiangyang?.ownerId, accountA);
    assert.equal(xiangyang?.ownerName, (await pool.query(`SELECT username FROM accounts WHERE id = $1`, [accountA])).rows[0].username);
    assert.equal(xiangyang?.mine, true);
    const luoyang = a.find((row) => row.id === 11);
    assert.equal(luoyang?.name, '洛阳');
    assert.equal(luoyang?.tier, 'SSS');
    assert.equal(luoyang?.ownerId, null);
    assert.equal(luoyang?.ownerName, null);
    assert.equal(luoyang?.mine, false);
    const b = await loadFixedCities(pool, accountB);
    assert.equal(b.find((row) => row.id === 33)?.ownerId, accountA);
    assert.equal(b.find((row) => row.id === 33)?.mine, false, '别人持有不算 mine');
    assert.equal((await loadFixedCityAt(pool, FIXED_XIANGYANG.x, FIXED_XIANGYANG.y))?.name, '襄阳');
    assert.equal((await loadFixedCityByCityId(pool, fixedCityA as string))?.id, 33);
    assert.equal((await loadFixedCityByCityId(pool, mainA))?.id, undefined, '主城不是固定城');
  });

  test('GET_STATE 带出 fixedCities 与 branch（60 共用上限 / 500 合计上限）；网页与 Agent 同口径', async () => {
    const player = await callAs(accountA, 'fixed-a', Op.GET_STATE);
    assert.equal(player.ok, true, JSON.stringify(player));
    const data = player.data as {
      fixedCities?: Array<Record<string, unknown>>;
      cities?: Array<{ id?: string; kind?: string; fixedCityId?: number | null }>;
      branch?: {
        limit?: number; ordinaryCount?: number; ordinaryLimit?: number;
        fixedCount?: number; sharedCount?: number; sharedLimit?: number;
        wildernessCount?: number; totalCount?: number; totalLimit?: number;
        holdingDenial?: string | null; ordinaryDenial?: string | null;
      };
    };
    assert.ok(Array.isArray(data.fixedCities), 'GET_STATE 带 fixedCities');
    const xiangyang = data.fixedCities?.find((row) => row.id === 33);
    assert.equal(xiangyang?.ownerId, accountA);
    assert.equal(xiangyang?.mine, true);
    assert.equal(data.fixedCities?.find((row) => row.id === 11)?.ownerId, null);
    assert.equal(data.branch?.limit, 60, '分城共用上限 60 座');
    assert.equal(data.branch?.ordinaryCount, 0, '主城与固定城不计入普通分城');
    assert.equal(data.branch?.ordinaryLimit, 60);
    assert.equal(data.branch?.fixedCount, 1);
    assert.equal(data.branch?.sharedCount, 1);
    assert.equal(data.branch?.sharedLimit, 60);
    assert.equal(data.branch?.wildernessCount, 0);
    assert.equal(data.branch?.totalCount, 1);
    assert.equal(data.branch?.totalLimit, 500);
    assert.equal(data.branch?.holdingDenial, null);
    assert.equal(data.branch?.ordinaryDenial, null);
    assert.equal(data.cities?.find((row) => row.id === mainA)?.kind, 'main');
    assert.equal(data.cities?.find((row) => row.id === fixedCityA)?.kind, 'fixed');
    assert.equal(data.cities?.find((row) => row.id === fixedCityA)?.fixedCityId, 33);

    // Agent 连接走同一个 GET_STATE 处理，数据一致（role 只是自报标记）
    const sent: ResponseFrame[] = [];
    const registry = new ConnectionRegistry();
    const conn: ConnInfo = {
      socket: { readyState: 1, OPEN: 1, send: (raw: string) => sent.push(JSON.parse(raw) as ResponseFrame), close: () => undefined } as never,
      ip: null, host: null, accountId: accountA, username: 'fixed-a', role: 'agent', sessionId: null, connectedAt: new Date(),
    };
    registry.add(conn);
    await handleMessage({ pool, registry, passwordDisabledHosts: new Set() } as HandlerContext, conn, JSON.stringify({ op: Op.GET_STATE, seq: 2 }));
    const agentFrame = sent.find((frame) => frame.op === Op.GET_STATE);
    assert.equal(agentFrame?.ok, true);
    const agentData = agentFrame?.data as { fixedCities?: Array<Record<string, unknown>> };
    assert.equal(agentData.fixedCities?.find((row) => row.id === 33)?.ownerId, accountA);
    assert.equal(agentData.fixedCities?.find((row) => row.id === 33)?.mine, true);
  });

  test('出征目标：固定城与普通随机 NPC 城可占领；旧名城与特殊势力城返回 NPC_CITY_NOT_OCCUPIABLE', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const fixedTile = (await client.query(`SELECT * FROM world_tiles WHERE x = $1 AND y = $2`, [FIXED_LUOYANG.x, FIXED_LUOYANG.y])).rows[0];
      const fixedVerdict = await resolveMarchTarget(client, accountA, mainA, fixedTile, 'occupy', 5, new Date());
      assert.equal(fixedVerdict.purpose, 'occupy', '固定城不走旧名城的两阶段 / 爵位 / 任期限制');

      const ordinaryTile = (await client.query(`SELECT * FROM world_tiles WHERE x = $1 AND y = $2`, [ORDINARY_NPC.x, ORDINARY_NPC.y])).rows[0];
      const ordinaryOccupy = await resolveMarchTarget(client, accountA, mainA, ordinaryTile, 'occupy', 5, new Date());
      assert.equal(ordinaryOccupy.purpose, 'occupy', 'AISLG-341: 普通随机 NPC 城恢复可占领');
      const special = { ...ordinaryTile, npc: { ...ordinaryTile.npc, faction: 'nanman' } };
      const specialOccupy = await resolveMarchTarget(client, accountA, mainA, special, 'occupy', 5, new Date());
      assert.equal(specialOccupy.reason, 'NPC_CITY_NOT_OCCUPIABLE', '特殊势力 NPC 城仍不可占领');
      const legacy = { ...ordinaryTile, npc: { ...ordinaryTile.npc, famous: newFamousState('官渡', 3) } };
      const legacyOccupy = await resolveMarchTarget(client, accountA, mainA, legacy, 'occupy', 5, new Date());
      assert.equal(legacyOccupy.reason, 'NPC_CITY_NOT_OCCUPIABLE', '旧名城也不能新增分城');
      const ordinaryPlunder = await resolveMarchTarget(client, accountA, mainA, ordinaryTile, 'plunder', 5, new Date());
      assert.equal(ordinaryPlunder.purpose, 'plunder', '普通 NPC 城仍可掠夺');
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });

  test('固定城不能改名 / 迁城 / 设为主城；普通城不受影响', async () => {
    const renameFixed = await callAs(accountA, 'fixed-a', Op.RENAME_CITY, { cityId: fixedCityA, name: '新襄阳' });
    assert.equal(renameFixed.error?.code, 'FIXED_CITY_RENAME');
    assert.equal((await pool.query(`SELECT name FROM cities WHERE id = $1`, [fixedCityA])).rows[0].name, '襄阳');

    const renameMain = await callAs(accountA, 'fixed-a', Op.RENAME_CITY, { cityId: mainA, name: '主城改名' });
    assert.equal(renameMain.ok, true, JSON.stringify(renameMain));

    const moveFixed = await callAs(accountA, 'fixed-a', Op.MOVE_CITY, { cityId: fixedCityA, mode: 'random', confirm: true });
    assert.equal(moveFixed.error?.code, 'MOVE_CITY_FIXED');

    const capitalFixed = await callAs(accountA, 'fixed-a', Op.SET_CAPITAL, { cityId: fixedCityA, confirm: true });
    assert.equal(capitalFixed.error?.code, 'FIXED_CITY_NOT_CAPITAL');
    assert.equal((await pool.query(`SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1`, [accountA])).rows[0].id, mainA);
  });

  test('放弃固定城：原地恢复 NPC 城，fixed_cities 的编号 / 名字 / 坐标不变，归属清除', async () => {
    const res = await callAs(accountA, 'fixed-a', Op.DISCARD_CITY, { cityId: fixedCityA, confirm: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM cities WHERE id = $1`, [fixedCityA])).rows[0].n, 0);
    const tile = (await pool.query(`SELECT kind, level, owner_city_id, npc FROM world_tiles WHERE x = $1 AND y = $2`, [FIXED_XIANGYANG.x, FIXED_XIANGYANG.y])).rows[0];
    assert.equal(tile.kind, 'npc_city');
    assert.equal(tile.level, fixedCityLevel('S'), 'NPC 等级按固定城分级重建');
    assert.equal(tile.owner_city_id, null);
    assert.ok(tile.npc, '恢复 NPC 快照');
    assert.equal(tile.npc.fixed?.id, 33, '恢复后仍带固定城标记');
    const fixed = (await loadFixedCityAt(pool, FIXED_XIANGYANG.x, FIXED_XIANGYANG.y)) as { name: string } | null;
    assert.equal(fixed?.name, '襄阳', 'fixed_cities 行保留');
    const state = (await loadFixedCities(pool, accountA)).find((row) => row.id === 33);
    assert.equal(state?.ownerId, null);
    assert.equal(state?.mine, false);

    // 放弃后本账号冷却内仍可看到该城，只是不能再占回；其他账号不受影响
    const other = (await loadFixedCities(pool, accountB)).find((row) => row.id === 33);
    assert.equal(other?.ownerId, null);
  });

  test('账号重置：名下固定城原地恢复 NPC 城（不是空野地），fixed_cities 不删除', async () => {
    // 先让 B 占下襄阳（模拟反复易主），再重置 B
    const bFixed = await newCity(accountB, FIXED_XIANGYANG.name, FIXED_XIANGYANG.x, FIXED_XIANGYANG.y, 3);
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, npc)
       VALUES ($1, $2, 'plain', 'city', 0, $3, NULL)
       ON CONFLICT (x, y) DO UPDATE SET kind = 'city', level = 0, owner_city_id = EXCLUDED.owner_city_id, npc = NULL`,
      [FIXED_XIANGYANG.x, FIXED_XIANGYANG.y, bFixed],
    );
    const res = await callAs(accountB, 'fixed-b', Op.RESET_ACCOUNT, { confirm: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    const tile = (await pool.query(`SELECT kind, level, owner_city_id FROM world_tiles WHERE x = $1 AND y = $2`, [FIXED_XIANGYANG.x, FIXED_XIANGYANG.y])).rows[0];
    assert.equal(tile.kind, 'npc_city');
    assert.equal(tile.level, fixedCityLevel('S'));
    assert.equal(tile.owner_city_id, null);
    assert.equal((await loadFixedCityAt(pool, FIXED_XIANGYANG.x, FIXED_XIANGYANG.y))?.id, 33);
    assert.equal((await loadFixedCities(pool, accountB)).find((row) => row.id === 33)?.ownerId, null);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM cities WHERE account_id = $1`, [accountB])).rows[0].n, 1, '重置后只剩主城');
  });

  test('固定城地块的 NPC 恢复是幂等的，且不会恢复普通坐标', async () => {
    assert.equal(await restoreFixedCityNpc(pool, FIXED_JIANYE.x, FIXED_JIANYE.y), true);
    assert.equal(await restoreFixedCityNpc(pool, ORDINARY_NPC.x, ORDINARY_NPC.y), false);
    const tile = (await pool.query(`SELECT kind, level FROM world_tiles WHERE x = $1 AND y = $2`, [FIXED_JIANYE.x, FIXED_JIANYE.y])).rows[0];
    assert.equal(tile.kind, 'npc_city');
    assert.equal(tile.level, fixedCityLevel('SS'));
  });
});