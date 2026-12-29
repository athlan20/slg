// AISLG-370 集成测试：分城上限 60 座（普通分城与固定城共用，取消普通 5 座限制），
// 除主城外的城池 + 全部城所属野地合计上限 500，保留单城官府野地上限，不回收已有资产。
// 覆盖 59/60、60/60 拦截、499/500、500/500 拦截、释放后可再占、出征/集结/转让/结算并发顾问锁复核。
// 需要 TEST_DATABASE_URL（一次性临时库，不连共享库）。

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { FIXED_CITIES } from '../common/src/fixed-cities';
import { setTimeScaleCache } from '../common/src/time-scale';
import { loadBranchStanding, loadBranchStandingForOccupy, checkWildernessOccupyCap } from '../common/src/branch-city-db';
import { checkRallyTarget } from '../common/src/alliance-rally-target';
import { createCityTransferTx, respondCityTransferTx } from '../common/src/city-transfer-db';
import { resolveMarchTarget } from '../api/src/march-target';
import { loadTileDetail } from '../api/src/views-world';
import { processDueMarches } from '../worker/src/world-tick';
import { processAllianceRallies } from '../worker/src/rally-tick';
import type { TileRow } from '../common/src/world-db';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const url = process.env.TEST_DATABASE_URL;
const STRONG = { archer: 10_000, militia: 1_000 };
const NPC_EMPTY = { level: 1, garrison: {}, stock: { gold: 0, wood: 0, food: 0, stone: 0, iron: 0 }, buildings: {} };
const FX_A = FIXED_CITIES.find((c) => c.id === 1)!;
const FX_B = FIXED_CITIES.find((c) => c.id === 2)!;
const FX_C = FIXED_CITIES.find((c) => c.id === 3)!;

describe('AISLG-370 分城 60 / 合计 500 上限集成测试（需 TEST_DATABASE_URL）', { skip: !url }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;
  let nextX = 200;
  let seq = 0;

  async function makeAccount(name: string): Promise<string> {
    return (await pool.query(
      `INSERT INTO accounts (username, password_hash, newbie_until, self_truce_until)
       VALUES ($1, 'x', NULL, NULL) RETURNING id`,
      [name],
    )).rows[0].id as string;
  }

  async function makeCity(accountId: string, name: string, gov: number, x?: number, y?: number, famousName: string | null = null): Promise<string> {
    const cx = x ?? nextX++;
    const cy = y ?? 300;
    const res = await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron, x, y, durability, durability_settled_at, created_at, settled_at, famous_name)
       VALUES ($1, $2, 1000, 1000, 50000, 1000, 1000, $3, $4, 100, now(), now() + $5::int * interval '1 second', now(), $6)
       RETURNING id`,
      [accountId, name, cx, cy, seq++, famousName],
    );
    const id = res.rows[0].id as string;
    await pool.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', $2)`, [id, gov]);
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id)
       VALUES ($1, $2, 'plain', 'city', 0, $3)
       ON CONFLICT (x, y) DO UPDATE SET kind='city', level=0, owner_city_id=$3, npc=NULL`,
      [cx, cy, id],
    );
    return id;
  }

  async function seedNpcTile(x: number, y: number, level = 1, npc: Record<string, unknown> = NPC_EMPTY): Promise<TileRow> {
    const res = await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, npc)
       VALUES ($1, $2, 'plain', 'npc_city', $3, NULL, $4::jsonb)
       ON CONFLICT (x, y) DO UPDATE SET kind='npc_city', level=$3, owner_city_id=NULL, npc=$4::jsonb
       RETURNING *`,
      [x, y, level, JSON.stringify(npc)],
    );
    return res.rows[0] as TileRow;
  }

  async function seedWildTiles(ownerCityId: string | null, count: number, startY: number): Promise<Array<{ x: number; y: number }>> {
    const coords: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < count; i += 1) {
      coords.push({ x: 100 + (i % 50), y: startY + Math.floor(i / 50) });
    }
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id)
       SELECT x, y, 'forest', 'wilderness', 1, $3
       FROM unnest($1::int[], $2::int[]) AS t(x, y)
       ON CONFLICT (x, y) DO UPDATE SET owner_city_id=$3, kind='wilderness'`,
      [coords.map((c) => c.x), coords.map((c) => c.y), ownerCityId],
    );
    return coords;
  }

  async function seedOrdinaryBranches(accountId: string, count: number, gov = 1): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      ids.push(await makeCity(accountId, `分城-${i + 1}`, gov));
    }
    return ids;
  }

  async function resolveMarch(accountId: string, fromCityId: string, x: number, y: number, task: 'occupy' | 'plunder' = 'occupy') {
    const client = await pool.connect();
    try {
      const tile = (await client.query(`SELECT * FROM world_tiles WHERE x=$1 AND y=$2`, [x, y])).rows[0] as TileRow | undefined;
      const gov = (await client.query(`SELECT level FROM city_buildings WHERE city_id=$1 AND kind='government'`, [fromCityId])).rows[0]?.level ?? 0;
      return await resolveMarchTarget(client, accountId, fromCityId, tile ?? null, task, gov, new Date());
    } finally {
      client.release();
    }
  }

  before(async () => {
    setTimeScaleCache(1);
    db = await createTempDatabase(url!, 'branch_tile_cap');
    pool = new pg.Pool({ connectionString: db.url, max: 8 });
    await ensureSchema(pool);
    for (const fx of [FX_A, FX_B, FX_C]) {
      await pool.query(`INSERT INTO fixed_cities (id, name, tier, x, y) VALUES ($1, $2, $3, $4, $5)`, [fx.id, fx.name, fx.tier, fx.x, fx.y]);
    }
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test('59/60 放行（取消普通 5 座限制），60/60 拦普通与固定城，释放后可再占', async () => {
    const acc = await makeAccount('cap-60');
    const main = await makeCity(acc, '主城', 10);
    const branches = await seedOrdinaryBranches(acc, 58, 1);
    // 再占 1 座固定城 → 58 普通 + 1 固定 = 59/60
    const fxAId = await makeCity(acc, FX_A.name, 1, FX_A.x, FX_A.y);
    let standing = await loadBranchStanding(pool, acc);
    assert.equal(standing.ordinaryCount, 58);
    assert.equal(standing.fixedCount, 1);
    assert.equal(standing.sharedBranchCount, 59);
    assert.equal(standing.totalHoldingCount, 59);

    const npc1 = await seedNpcTile(501, 501, 1);
    const npcFx = await seedNpcTile(FX_B.x, FX_B.y, 1, { ...NPC_EMPTY, fixed: { id: FX_B.id, name: FX_B.name, tier: FX_B.tier } });
    assert.equal((await resolveMarch(acc, main, npc1.x, npc1.y)).purpose, 'occupy', '59/60 可占普通 NPC 城');
    assert.equal((await resolveMarch(acc, main, npcFx.x, npcFx.y)).purpose, 'occupy', '59/60 可占固定 NPC 城');

    // 第 60 座落库：58 普通 + 2 固定 = 60/60
    await makeCity(acc, FX_B.name, 1, FX_B.x, FX_B.y);
    standing = await loadBranchStanding(pool, acc);
    assert.equal(standing.sharedBranchCount, 60);
    assert.equal((await resolveMarch(acc, main, npc1.x, npc1.y)).reason, 'BRANCH_LIMIT', '60/60 拦普通 NPC 城');
    const fxC = await seedNpcTile(FX_C.x, FX_C.y, 1, { ...NPC_EMPTY, fixed: { id: FX_C.id, name: FX_C.name, tier: FX_C.tier } });
    assert.equal((await resolveMarch(acc, main, fxC.x, fxC.y)).reason, 'BRANCH_LIMIT', '60/60 拦固定 NPC 城');
    const detail = await loadTileDetail(pool, fxC.x, fxC.y, acc);
    assert.equal(detail?.cityOccupy?.denial, 'BRANCH_LIMIT');

    // 集结初核同样拦截
    const rc = await pool.connect();
    try {
      const r = await checkRallyTarget(rc, { actorAccountId: acc, creatorAccountId: acc, occupyFromGovernment: 10, x: npc1.x, y: npc1.y, task: 'occupy', now: new Date() });
      assert.equal(!r.ok && r.code, 'BRANCH_LIMIT');
    } finally {
      rc.release();
    }

    // 超限存量（61/60）不回收，仍阻止新增
    const extra = await makeCity(acc, '超限存量', 1);
    assert.equal((await loadBranchStanding(pool, acc)).sharedBranchCount, 61);
    assert.equal((await resolveMarch(acc, main, npc1.x, npc1.y)).reason, 'BRANCH_LIMIT');

    // 释放 2 座回到 59/60 后恢复可占
    await pool.query(`DELETE FROM cities WHERE id = ANY($1::uuid[])`, [[extra, branches[0]]]);
    assert.equal((await loadBranchStanding(pool, acc)).sharedBranchCount, 59);
    assert.equal((await resolveMarch(acc, main, npc1.x, npc1.y)).purpose, 'occupy', '释放回 59/60 后可再占');
    assert.ok(fxAId);
  });

  test('499/500 放行，500/500 拦城池与野地，保留单城官府限制，释放野地后可再占', async () => {
    const acc = await makeAccount('cap-500');
    const main = await makeCity(acc, '主城', 20);
    const branch = await makeCity(acc, '分城1', 20);
    // 1 座非主城 + 498 块野地（主城 10 + 分城 488）= 499/500
    await seedWildTiles(main, 10, 600);
    const bWilds = await seedWildTiles(branch, 488, 610);
    const freeWild = (await seedWildTiles(null, 1, 700))[0];
    const npc = await seedNpcTile(502, 502, 1);

    let standing = await loadBranchStanding(pool, acc);
    assert.equal(standing.branchCount, 1);
    assert.equal(standing.wildernessCount, 498);
    assert.equal(standing.totalHoldingCount, 499);
    assert.equal((await resolveMarch(acc, main, freeWild.x, freeWild.y)).purpose, 'occupy', '499/500 可占野地');
    assert.equal((await resolveMarch(acc, main, npc.x, npc.y)).purpose, 'occupy', '499/500 可占 NPC 城');

    // 再占 1 块野地到 500/500（主城 11 < 20 单城官府上限，但合计已满）
    const lastWild = (await seedWildTiles(main, 1, 705))[0];
    standing = await loadBranchStanding(pool, acc);
    assert.equal(standing.totalHoldingCount, 500);
    assert.equal((await resolveMarch(acc, main, freeWild.x, freeWild.y)).reason, 'TERRITORY_TOTAL_LIMIT');
    assert.equal((await resolveMarch(acc, main, npc.x, npc.y)).reason, 'TERRITORY_TOTAL_LIMIT');

    // 他人野地也拦截 TERRITORY_TOTAL_LIMIT
    const other = await makeAccount('cap-500-other');
    const otherMain = await makeCity(other, '他城', 5);
    const enemyWild = (await seedWildTiles(otherMain, 1, 710))[0];
    assert.equal((await resolveMarch(acc, main, enemyWild.x, enemyWild.y)).reason, 'TERRITORY_TOTAL_LIMIT');

    // 释放 1 块野地 → 499/500，主城可再占；同时验证单城官府限制保留（1 级分城已有 1 块 → TERRITORY_LIMIT）
    await pool.query(`UPDATE world_tiles SET owner_city_id = NULL WHERE x=$1 AND y=$2`, [lastWild.x, lastWild.y]);
    assert.equal((await loadBranchStanding(pool, acc)).totalHoldingCount, 499);
    assert.equal((await resolveMarch(acc, main, freeWild.x, freeWild.y)).purpose, 'occupy', '释放野地后可再占');

    const smallBranch = await makeCity(acc, '小分城', 1);
    assert.equal((await loadBranchStanding(pool, acc)).totalHoldingCount, 500);
    await pool.query(`UPDATE world_tiles SET owner_city_id = NULL WHERE x=$1 AND y=$2`, [bWilds[0].x, bWilds[0].y]);
    await pool.query(`UPDATE world_tiles SET owner_city_id = $3 WHERE x=$1 AND y=$2`, [bWilds[0].x, bWilds[0].y, smallBranch]);
    // 先释放 1 块使合计 = 499，验证 1 级小分城仍受单城官府限制
    await pool.query(`UPDATE world_tiles SET owner_city_id = NULL WHERE x=$1 AND y=$2`, [bWilds[1].x, bWilds[1].y]);
    assert.equal((await loadBranchStanding(pool, acc)).totalHoldingCount, 499);
    assert.equal((await resolveMarch(acc, smallBranch, freeWild.x, freeWild.y)).reason, 'TERRITORY_LIMIT', '单城官府野地限制保留');
  });

  test('并发结算顾问锁：499/500 两事务同时抢占仅 1 成功', async () => {
    const acc = await makeAccount('cap-concurrent');
    const main = await makeCity(acc, '主城', 20);
    const branch = await makeCity(acc, '分城', 20);
    await seedWildTiles(branch, 498, 800);
    const [w1, w2] = await seedWildTiles(null, 2, 850);

    const c1 = await pool.connect();
    const c2 = await pool.connect();
    try {
      await c1.query('BEGIN');
      await c2.query('BEGIN');
      const r1 = await checkWildernessOccupyCap(c1, acc, main, 20, true);
      assert.equal(r1.denial, null);
      await c1.query(`UPDATE world_tiles SET owner_city_id = $3 WHERE x=$1 AND y=$2`, [w1.x, w1.y, main]);

      // c2 阻塞等待 holding_cap 锁，直到 c1 提交
      const p2 = checkWildernessOccupyCap(c2, acc, main, 20, true);
      await new Promise((resolve) => setTimeout(resolve, 60));
      await c1.query('COMMIT');
      const r2 = await p2;
      assert.equal(r2.denial, 'TERRITORY_TOTAL_LIMIT', '第二事务醒来后应看到 500/500 并拒绝');
      await c2.query('ROLLBACK');
    } finally {
      c1.release();
      c2.release();
    }
    const finalStanding = await loadBranchStanding(pool, acc);
    assert.equal(finalStanding.totalHoldingCount, 500);
    assert.ok(w2);
  });

  test('固定城转让：59/60 允许、60/60 拦截 BRANCH_LIMIT、499/500 允许、500/500 拦截 TERRITORY_TOTAL_LIMIT', async () => {
    const from = await makeAccount('tr-from');
    const to = await makeAccount('tr-to');
    await makeCity(from, '转出主城', 10);
    const fxId = await makeCity(from, FX_A.name, 5, FX_A.x, FX_A.y);
    const toMain = await makeCity(to, '接收主城', 10);
    await seedOrdinaryBranches(to, 59, 1);

    const alId = (await pool.query(`INSERT INTO alliances (name, leader_id) VALUES ('测试盟', $1) RETURNING id`, [from])).rows[0].id as string;
    await pool.query(
      `INSERT INTO alliance_members (alliance_id, account_id, role, joined_at)
       VALUES ($1, $2, 'leader', now() - interval '48 hours'), ($1, $3, 'member', now() - interval '48 hours')`,
      [alId, from, to],
    );

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const created = await createCityTransferTx(client, from, fxId, to);
      assert.equal(created.ok, true, '59/60 允许发起固定城转让');
      await client.query('COMMIT');

      // 发起后接收方再加 1 座普通分城达到 60/60，确认接收时复核拦截
      const extraId = await makeCity(to, '插队分城', 1);
      await client.query('BEGIN');
      const blocked = await respondCityTransferTx(client, to, created.ok ? created.transfer.id : '', true);
      assert.equal(blocked.ok, false);
      assert.equal(!blocked.ok && blocked.denial.code, 'BRANCH_LIMIT');
      await client.query('ROLLBACK');

      // 释放到 59/60 并填野地到 500/500 → 拦截 TERRITORY_TOTAL_LIMIT
      await pool.query(`DELETE FROM cities WHERE id = $1`, [extraId]);
      const wilds = await seedWildTiles(toMain, 441, 900);
      assert.equal((await loadBranchStanding(pool, to)).totalHoldingCount, 500);
      await client.query('BEGIN');
      const blockedTotal = await respondCityTransferTx(client, to, created.ok ? created.transfer.id : '', true);
      assert.equal(blockedTotal.ok, false);
      assert.equal(!blockedTotal.ok && blockedTotal.denial.code, 'TERRITORY_TOTAL_LIMIT');
      await client.query('ROLLBACK');

      // 释放 1 块野地回到 59/60 & 499/500 → 接收成功
      await pool.query(`UPDATE world_tiles SET owner_city_id = NULL WHERE x=$1 AND y=$2`, [wilds[0].x, wilds[0].y]);
      await client.query('BEGIN');
      const accepted = await respondCityTransferTx(client, to, created.ok ? created.transfer.id : '', true);
      assert.equal(accepted.ok, true, '释放后固定城转让接收成功');
      await client.query('COMMIT');
      const after = await loadBranchStanding(pool, to);
      assert.equal(after.sharedBranchCount, 60);
      assert.equal(after.totalHoldingCount, 500);
    } finally {
      client.release();
    }
  });

  test('Worker 到达复核：NPC 占城与集结在 60/60 下均不转城（锁函数 smoke）', async () => {
    const acc = await makeAccount('cap-worker');
    const main = await makeCity(acc, '主城', 10);
    await seedOrdinaryBranches(acc, 60, 1);
    const npc = await seedNpcTile(555, 555, 1);

    await pool.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, started_at, arrive_at)
       VALUES ($1, $2, $3, $4, $5, 'occupy', 'marching', 'player', now() - interval '2 seconds', now())`,
      [acc, main, npc.x, npc.y, STRONG],
    );
    await processDueMarches(pool);
    const tileAfter = (await pool.query(`SELECT kind, owner_city_id FROM world_tiles WHERE x=$1 AND y=$2`, [npc.x, npc.y])).rows[0];
    assert.equal(tileAfter.kind, 'npc_city', '60/60 到达后 NPC 城不转分城');
    assert.equal(tileAfter.owner_city_id, null);

    const alId = (await pool.query(`INSERT INTO alliances (name, leader_id) VALUES ('集结盟', $1) RETURNING id`, [acc])).rows[0].id as string;
    await pool.query(`INSERT INTO alliance_members (alliance_id, account_id, role, joined_at) VALUES ($1, $2, 'leader', now())`, [alId, acc]);
    const rIns = await pool.query(
      `INSERT INTO alliance_rallies (alliance_id, creator_id, rally_city_id, rally_city_name, rally_x, rally_y, x, y, task, target_kind, target_name, status, launched_at, arrive_at, expires_at)
       VALUES ($1, $2, $3, '主城', 200, 300, $4, $5, 'occupy', 'npc_city', 'NPC', 'marching', now() - interval '2 seconds', now(), now() + interval '1 hour')
       RETURNING id`,
      [alId, acc, main, npc.x, npc.y],
    );
    const mainCoords = (await pool.query(`SELECT x, y FROM cities WHERE id = $1`, [main])).rows[0] as { x: number; y: number };
    await pool.query(
      `INSERT INTO alliance_rally_members (rally_id, account_id, from_city_id, from_x, from_y, troops, initiator, status, gather_arrive_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'player', 'arrived', now() - interval '5 seconds')`,
      [rIns.rows[0].id, acc, main, mainCoords.x, mainCoords.y, STRONG],
    );
    await processAllianceRallies(pool);
    const tileRallyAfter = (await pool.query(`SELECT kind FROM world_tiles WHERE x=$1 AND y=$2`, [npc.x, npc.y])).rows[0];
    assert.equal(tileRallyAfter.kind, 'npc_city', '60/60 集结到达后 NPC 城不转分城');

    // 直接验证锁函数
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const s = await loadBranchStandingForOccupy(c, acc, true);
      assert.equal(s.sharedBranchCount, 60);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
  });
});
