// 固定城池（AISLG-316 / v136）：
// - 纯规则：50 座静态配置（编号、城名、分级、坐标）与地图生成时的预留（任何种子坐标一致、可驻城）；
// - 数据库（需 TEST_DATABASE_URL，临时库）：初始化 / 重启幂等、本季补刷的冲突跳过与已有资产保护、
//   换季后 50 座全部落位（先于玩家出生）以及归属不随重启重置。
// 占领 / 生命周期 / API 的断言在对应需求的测试里，这里只覆盖「配置 + 建表 + 落位 + 换季」。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { ensureWorld } from '../common/src/world-db';
import {
  FIXED_CITIES,
  FIXED_CITY_COUNT,
  assertFixedCityConfig,
  fixedCityAt,
  fixedCityById,
  fixedCityLevel,
  fixedCityMarker,
  type FixedCityDef,
} from '../common/src/fixed-cities';
import { ensureFixedCities } from '../common/src/fixed-cities-db';
import { generateWorldTiles, npcSnapshot, WORLD_SIZE, type WorldTileSeed } from '../common/src/world';
import { insertAccountWithCity } from '../api/src/auth';
import { runSeasonReset } from '../worker/src/season-reset';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;

/** 某个种子生成的地图里 50 座固定城的格子（只留 NPC 城，避免整图驻留内存） */
function fixedTilesOf(seed: number): Map<number, WorldTileSeed> {
  const tiles = generateWorldTiles(seed);
  const byPos = new Map<string, WorldTileSeed>();
  for (const tile of tiles) {
    if (tile.kind !== 'npc_city') {
      continue;
    }
    byPos.set(`${tile.x},${tile.y}`, tile);
  }
  const out = new Map<number, WorldTileSeed>();
  for (const def of FIXED_CITIES) {
    const tile = byPos.get(`${def.x},${def.y}`);
    assert.ok(tile, `固定城 ${def.name} 应在 (${def.x},${def.y}) 落位`);
    assert.equal(tile.kind, 'npc_city', `固定城 ${def.name} 是 NPC 城`);
    assert.equal(tile.terrain, 'plain', `固定城 ${def.name} 地形可驻城`);
    assert.equal(tile.level, fixedCityLevel(def.tier), `固定城 ${def.name} 等级按分级`);
    assert.deepEqual(tile.npc?.fixed, fixedCityMarker(def), `固定城 ${def.name} 带 fixed 标记`);
    assert.equal(tile.npc?.famous, undefined, '固定城不写旧名城标记');
    assert.ok(Object.keys(tile.npc?.garrison ?? {}).length > 0, '固定城初始有 NPC 守军');
    out.set(def.id, tile);
  }
  return out;
}

// ---- 纯规则（不需要数据库） ----

test('配置：51 座（含第 51 座官渡）、编号 1..51、坐标唯一且在 1000×1000 地图内，分级数量符合需求', () => {
  assert.equal(FIXED_CITY_COUNT, 51);
  assert.doesNotThrow(() => assertFixedCityConfig(WORLD_SIZE));
  // 配置写错（越界、重号、重坐标）必须启动即失败
  assert.throws(() => assertFixedCityConfig(100), /坐标越界/);
  assert.deepEqual(
    FIXED_CITIES.map((def) => def.id),
    Array.from({ length: 51 }, (_unused, index) => index + 1),
    '编号连续 1..51',
  );
  assert.equal(new Set(FIXED_CITIES.map((def) => `${def.x},${def.y}`)).size, 51, '坐标不重复');
  const tiers = { A: 0, S: 0, SS: 0, SSS: 0 };
  for (const def of FIXED_CITIES) {
    tiers[def.tier] += 1;
    assert.ok(def.x >= 0 && def.x < WORLD_SIZE && def.y >= 0 && def.y < WORLD_SIZE, `${def.name} 坐标在界内`);
    assert.ok(def.name.length > 0);
  }
  assert.deepEqual(tiers, { SSS: 2, SS: 4, S: 11, A: 34 }, 'SSS 帝都 2 / SS 王都 4 / S 重镇 11 / A 普通 34');
  // 需求表里的关键城池（襄阳、洛阳、长安、成都、建业、官渡）在配置里且坐标与需求一致
  const key: Array<[string, number, number]> = [
    ['襄阳', 466, 507],
    ['洛阳', 487, 374],
    ['长安', 322, 393],
    ['成都', 112, 575],
    ['建业', 757, 506],
    ['官渡', 547, 366],
  ];
  for (const [name, x, y] of key) {
    const def = FIXED_CITIES.find((entry) => entry.name === name);
    assert.ok(def, `${name} 在配置里`);
    assert.equal(def.x, x);
    assert.equal(def.y, y);
    assert.equal(fixedCityAt(x, y)?.id, def.id, '按坐标可反查');
    assert.equal(fixedCityById(def.id)?.name, name, '按编号可反查');
  }
  assert.equal(fixedCityAt(0, 0), null, '非固定城坐标返回 null');
  assert.equal(fixedCityById(999), null, '未知编号返回 null');
  assert.equal(fixedCityLevel('A'), 1);
  assert.equal(fixedCityLevel('S'), 2);
  assert.equal(fixedCityLevel('SS'), 3);
  assert.equal(fixedCityLevel('SSS'), 3);
});

test('地图生成：两个种子生成的固定城编号、城名、分级、坐标完全一致，且都先于随机 NPC 城落位', () => {
  const first = fixedTilesOf(20260927);
  const second = fixedTilesOf(424242);
  assert.equal(first.size, FIXED_CITY_COUNT);
  assert.equal(second.size, FIXED_CITY_COUNT);
  for (const def of FIXED_CITIES) {
    const a = first.get(def.id) as WorldTileSeed;
    const b = second.get(def.id) as WorldTileSeed;
    assert.equal(a.x, def.x, '坐标由静态配置决定，不随地图种子变化');
    assert.equal(a.y, def.y);
    assert.equal(b.x, def.x);
    assert.equal(b.y, def.y);
    assert.equal(a.npc?.fixed?.name, def.name);
    assert.equal(b.npc?.fixed?.tier, def.tier);
  }
  // 固定城之间、固定城与随机 NPC 城之间都不重叠（坐标唯一、random 落位避开固定城）
  const kinds = generateWorldTiles(20260927);
  const fixedKeys = new Set(FIXED_CITIES.map((def) => `${def.x},${def.y}`));
  const randomAtFixed = kinds.filter((tile) => tile.kind === 'npc_city' && fixedKeys.has(`${tile.x},${tile.y}`) && !tile.npc?.fixed);
  assert.deepEqual(randomAtFixed, [], '固定城格子不会被随机 NPC 城覆盖');
});

// ---- 数据库（初始化 / 补刷 / 换季） ----

describe('固定城池落位与换季（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let tmp: TempDatabase;
  let pool: pg.Pool;

  const configOf = (id: number): FixedCityDef => fixedCityById(id) as FixedCityDef;
  /** 固定城地块应有的 NPC 快照（分级裆位 + fixed 标记） */
  const fixedSnapshot = (def: FixedCityDef): Record<string, unknown> => ({
    ...npcSnapshot(fixedCityLevel(def.tier)),
    fixed: fixedCityMarker(def),
  });

  async function rows(): Promise<Array<{ id: number; name: string; tier: string; x: number; y: number }>> {
    const res = await pool.query(`SELECT id, name, tier, x, y FROM fixed_cities ORDER BY id`);
    return res.rows;
  }

  async function tileAt(x: number, y: number): Promise<Record<string, any>> {
    const res = await pool.query(`SELECT * FROM world_tiles WHERE x = $1 AND y = $2`, [x, y]);
    return res.rows[0];
  }

  /** 建号并返回其主城（主城地块坐标来自 claimCityTile） */
  async function createPlayer(label: string): Promise<{ accountId: string; cityId: string; x: number; y: number }> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const account = await insertAccountWithCity(client, {
        username: `${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
        passwordHash: 'x',
        signupIp: null,
      });
      await client.query('COMMIT');
      const res = await pool.query(`SELECT id, x, y FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1`, [account.id]);
      const city = res.rows[0] as { id: string; x: number; y: number };
      return { accountId: account.id, cityId: city.id, x: city.x, y: city.y };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  before(async () => {
    tmp = await createTempDatabase(dbUrl as string, 'fixed');
    pool = new pg.Pool({ connectionString: tmp.url, max: 4 });
    await ensureSchema(pool);
    await ensureWorld(pool);
  });

  after(async () => {
    await pool?.end();
    await tmp?.drop();
  });

  test('初始化：新图 50 座固定城全部落位并登记，坐标 / 编号 / 城名 / 分级与配置一致', async () => {
    const list = await rows();
    assert.equal(list.length, FIXED_CITY_COUNT);
    for (const [index, def] of FIXED_CITIES.entries()) {
      const row = list[index];
      assert.deepEqual(row, { id: def.id, name: def.name, tier: def.tier, x: def.x, y: def.y });
      const tile = await tileAt(def.x, def.y);
      assert.equal(tile.kind, 'npc_city', `${def.name} 初始由 NPC 驻守`);
      assert.equal(tile.terrain, 'plain');
      assert.equal(tile.level, fixedCityLevel(def.tier));
      assert.equal(tile.owner_city_id, null);
      assert.equal(tile.npc.fixed.id, def.id);
      assert.equal(tile.npc.fixed.name, def.name);
      assert.equal(tile.npc.fixed.tier, def.tier);
    }
    // 与旧名城兼容：本季旧名城照旧存在，且不会挑中固定城格子
    const famous = await pool.query(`SELECT x, y FROM famous_cities`);
    const fixedKeys = new Set(FIXED_CITIES.map((def) => `${def.x},${def.y}`));
    for (const row of famous.rows as Array<{ x: number; y: number }>) {
      assert.ok(!fixedKeys.has(`${row.x},${row.y}`), '旧名城与固定城不重叠');
    }
  });

  test('重启幂等：再跑一次落位不改任何地块与登记；被玩家占下的固定城不被重置', async () => {
    const player = await createPlayer('fixed-owner');
    const def = configOf(33);
    // 模拟玩家占下固定城（真实占领逻辑在 Worker / API 侧）：地块转城池、归属指向玩家城
    await pool.query(
      `UPDATE world_tiles SET kind = 'city', level = 0, owner_city_id = $1, npc = NULL WHERE x = $2 AND y = $3`,
      [player.cityId, def.x, def.y],
    );
    const result = await ensureFixedCities(pool);
    assert.equal(result.placed, 0);
    assert.equal(result.adopted, 0);
    assert.equal(result.healed, 0);
    assert.equal(result.kept, FIXED_CITY_COUNT, '已登记的一律不动');
    const tile = await tileAt(def.x, def.y);
    assert.equal(tile.kind, 'city', '重启不把玩家城变回 NPC 城');
    assert.equal(tile.owner_city_id, player.cityId, '重启不重置归属');
    assert.equal((await rows()).length, FIXED_CITY_COUNT);
    // 复原，避免影响后续「本季补刷」用例的起始状态
    await pool.query(
      `UPDATE world_tiles SET kind = 'npc_city', level = $1, owner_city_id = NULL, npc = $2::jsonb WHERE x = $3 AND y = $4`,
      [fixedCityLevel(def.tier), JSON.stringify(fixedSnapshot(def)), def.x, def.y],
    );
  });

  test('本季补刷：存量地图上就地上位，冲突的跳过（不挪玩家、不覆盖、不另找坐标）', async () => {
    // 模拟本次上线前的存量地图：没有登记表、地块上也没有 fixed 标记
    const player = await createPlayer('fixed-conflict');
    await pool.query(`DELETE FROM fixed_cities`);
    await pool.query(`UPDATE world_tiles SET npc = npc - 'fixed' WHERE npc ? 'fixed'`);

    const adopt = configOf(1); // 原地是普通 NPC 城 → 就地上位
    const free = configOf(2); // 无主野地（湖泊）→ 转成固定 NPC 城
    const playerCity = configOf(3); // 玩家主城 → 跳过
    const occupied = configOf(4); // 被玩家占领的野地 → 跳过（保护已有资产）
    const lair = configOf(5); // 势力老巢 → 跳过
    const hero = configOf(6); // 在野名将 → 跳过
    const famous = configOf(7); // 旧名城 → 跳过（本季兼容旧名城）
    const faction = configOf(8); // 势力 NPC 城 → 原地补标识

    await pool.query(
      `UPDATE cities SET x = $2, y = $3 WHERE id = $1`,
      [player.cityId, playerCity.x, playerCity.y],
    );
    await pool.query(
      `UPDATE world_tiles SET kind = 'city', level = 0, owner_city_id = $1, npc = NULL WHERE x = $2 AND y = $3`,
      [player.cityId, playerCity.x, playerCity.y],
    );
    await pool.query(
      `UPDATE world_tiles SET kind = 'wilderness', level = 5, npc = NULL, terrain = 'lake', owner_city_id = NULL WHERE x = $1 AND y = $2`,
      [free.x, free.y],
    );
    await pool.query(
      `UPDATE world_tiles SET kind = 'wilderness', level = 5, npc = NULL, owner_city_id = $3 WHERE x = $1 AND y = $2`,
      [occupied.x, occupied.y, player.cityId],
    );
    await pool.query(
      `UPDATE world_tiles SET kind = 'wilderness', level = 0, npc = NULL, owner_city_id = NULL, faction_lair = 'heishan' WHERE x = $1 AND y = $2`,
      [lair.x, lair.y],
    );
    await pool.query(
      `UPDATE world_tiles SET kind = 'wilderness', level = 3, npc = NULL, owner_city_id = NULL, wild_hero = '测试名将' WHERE x = $1 AND y = $2`,
      [hero.x, hero.y],
    );
    await pool.query(
      `UPDATE world_tiles SET npc = jsonb_set(npc, '{famous}', '{"name": "官渡", "outerGarrison": {}, "outerClearedAt": null}') WHERE x = $1 AND y = $2`,
      [famous.x, famous.y],
    );
    await pool.query(
      `UPDATE world_tiles SET npc = jsonb_set(npc, '{faction}', '"liangzhou"') WHERE x = $1 AND y = $2`,
      [faction.x, faction.y],
    );

    const prior = (await tileAt(faction.x, faction.y)).npc;
    const result = await ensureFixedCities(pool);
    const {fixed: marker, ...snapshot} = (await tileAt(faction.x, faction.y)).npc;
    assert.equal(marker.id, faction.id);
    assert.deepEqual(snapshot, prior);
    assert.equal(result.placed, 1, '无主野地就地上位');
    assert.equal(result.adopted, FIXED_CITY_COUNT - 1 - 5, '普通 NPC 城原地改造成固定城');
    assert.equal(result.kept, 0);
    const skipped = new Map(result.skipped.map((skip) => [skip.id, skip.reason]));
    assert.deepEqual(skipped, new Map([
      [playerCity.id, 'player-city'],
      [occupied.id, 'occupied-tile'],
      [lair.id, 'faction-lair'],
      [hero.id, 'wild-hero'],
      [famous.id, 'famous-city'],
    ]));
    const list = await rows();
    assert.equal(list.length, FIXED_CITY_COUNT - 5);
    assert.ok(!list.some((row) => row.id === playerCity.id), '跳过的城本季不登记');

    // 就地上位的两座：坐标不变、按分级重建 NPC 快照
    const adoptTile = await tileAt(adopt.x, adopt.y);
    assert.equal(adoptTile.kind, 'npc_city');
    assert.equal(adoptTile.npc.fixed.id, adopt.id);
    assert.equal(adoptTile.level, fixedCityLevel(adopt.tier));
    const freeTile = await tileAt(free.x, free.y);
    assert.equal(freeTile.kind, 'npc_city');
    assert.equal(freeTile.terrain, 'plain', '可驻城地形');
    assert.equal(freeTile.level, fixedCityLevel(free.tier));
    assert.equal(freeTile.npc.fixed.name, free.name);

    // 冲突的格子保持原样：玩家城 / 被占野地 / 老巢 / 在野名将 / 旧名城 / 势力城
    assert.equal((await tileAt(playerCity.x, playerCity.y)).owner_city_id, player.cityId);
    assert.equal((await tileAt(occupied.x, occupied.y)).kind, 'wilderness');
    assert.equal((await tileAt(occupied.x, occupied.y)).owner_city_id, player.cityId);
    assert.equal((await tileAt(lair.x, lair.y)).faction_lair, 'heishan');
    assert.equal((await tileAt(hero.x, hero.y)).wild_hero, '测试名将');
    assert.ok((await tileAt(famous.x, famous.y)).npc.famous, '旧名城保留');
    assert.equal((await tileAt(faction.x, faction.y)).npc.faction, 'liangzhou');

    // 再跑一次：不重复刷，结果稳定
    await pool.query("UPDATE world_tiles SET owner_city_id=NULL WHERE x=$1 AND y=$2", [occupied.x, occupied.y]);
    const again = await ensureFixedCities(pool);
    assert.equal((await tileAt(occupied.x, occupied.y)).kind, 'wilderness', '冲突消失也等到下季再补刷');
    assert.equal(again.kept, FIXED_CITY_COUNT - 5);
    assert.equal(again.placed + again.adopted + again.healed, 0);
    assert.equal(again.skipped.length, 5);

    // 生命周期把固定城恢复成 NPC 城时会重建快照（丢 fixed 标记）：重启只补标记，不动守军与归属
    await pool.query(`UPDATE world_tiles SET npc = npc - 'fixed' WHERE x = $1 AND y = $2`, [adopt.x, adopt.y]);
    await ensureFixedCities(pool);
    assert.equal((await tileAt(adopt.x, adopt.y)).npc.fixed.id, adopt.id, '就地上位后重启保留身份');
  });

  test('换季：先补齐 50 座固定城再安排出生，归属与旧城全部清空、坐标与编号不变', async () => {
    // 换季前：登记表只有上一段补刷出的 44 座（少 6 座），旧世界里还有玩家的城
    const beforeReset = await rows();
    assert.equal(beforeReset.length, FIXED_CITY_COUNT - 5);
    await pool.query(`UPDATE seasons SET end_at = now() - interval '1 minute' WHERE status = 'active'`);
    const outcome = await runSeasonReset(pool);
    assert.equal(outcome.status, 'reset');

    const list = await rows();
    assert.equal(list.length, FIXED_CITY_COUNT, '换季后 50 座全部落位（跨季补齐）');
    for (const [index, def] of FIXED_CITIES.entries()) {
      assert.deepEqual(list[index], { id: def.id, name: def.name, tier: def.tier, x: def.x, y: def.y });
      const tile = await tileAt(def.x, def.y);
      assert.equal(tile.kind, 'npc_city', '新季初始由 NPC 驻守');
      assert.equal(tile.npc.fixed.id, def.id, '固定城身份跨季保留');
      assert.equal(tile.terrain, 'plain');
    }
    // 归属清空：没有城池落在固定城坐标上（上一季被占的城随换季删除）
    const owned = await pool.query(
      `SELECT count(*)::int AS n FROM cities c JOIN fixed_cities f ON c.x = f.x AND c.y = f.y`,
    );
    assert.equal(owned.rows[0].n, 0, '换季后归属清零');
    const overlap = await pool.query(
      `SELECT count(*)::int AS n FROM famous_cities f JOIN fixed_cities g ON f.x = g.x AND f.y = g.y`,
    );
    assert.equal(overlap.rows[0].n, 0, '旧名城不占用固定城格子');
  });

  test('出生保护：换季后新建账号的主城不会落在固定城坐标上', async () => {
    const player = await createPlayer('fixed-spawn');
    const clash = await pool.query(`SELECT 1 FROM fixed_cities WHERE x = $1 AND y = $2`, [player.x, player.y]);
    assert.equal(clash.rowCount, 0, '主城不会落到固定城（固定城是 NPC 城，claimCityTile 只选无主野地）');
  });
});
