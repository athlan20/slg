// 老巢整体调弱的上线迁移（v121，AISLG-273，需 TEST_DATABASE_URL）：本季现存老巢的两个锚点按新公式重算并
// 直接覆盖（唯一一次允许下调），当前营残血按新旧满编比例换算；已灭亡的老巢不动；迁移可重复执行（settings 标记）。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  FACTION_LAIR_MIN_CAMP_POWER,
  factionLairAnchorPower,
  factionLairCampNo,
  factionLairCampPowerAt,
  factionLairCurrentCampPower,
  factionLairGarrison,
  factionLairRemainingPercent,
} from '../common/src/faction-lair';
import { loadFactionLairRow } from '../common/src/faction-lair-db';
import { FACTION_LAIR_ANCHOR_MIGRATION_KEY, migrateFactionLairAnchors } from '../common/src/faction-lair-migrate';
import { serverAnchorPowers } from '../common/src/faction-lair-rank-db';
import { FACTIONS } from '../common/src/faction';
import { createFlowFixture, type FlowFixture } from './faction-lair-fixture';

const dbUrl = process.env.TEST_DATABASE_URL;
const ALIVE = FACTIONS[0].key;
const RUINS = FACTIONS[1].key;
/** 模拟 v106 旧公式写下的锚点（第 10 名 × 0.35 / 第 3 名 × 0.35，远高于新值） */
const OLD_G1 = 16_474;
const OLD_G20 = 155_111;

describe('老巢调弱的上线迁移（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let fx: FlowFixture;

  before(async () => {
    fx = await createFlowFixture(dbUrl as string, 'faction_lair_migrate');
  });

  after(async () => {
    await fx?.close();
  });

  /** 在事务里跑一次迁移（正常路径由 db.ts 的 migrateDataOnce 调用） */
  async function migrate(): Promise<number> {
    const client = await fx.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await migrateFactionLairAnchors(client);
      await client.query('COMMIT');
      return updated;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  test('锚点被新值覆盖、残血比例不变、已灭亡的不动、重跑是空操作', async () => {
    // 夹具建表时已经跑过一次空迁移（当季还没有老巢），这里清掉标记，模拟「旧版本库升级到本版」
    await fx.pool.query(`DELETE FROM settings WHERE key = $1`, [FACTION_LAIR_ANCHOR_MIGRATION_KEY]);

    // 25 个账号的战力从高到低，够取第 3 / 第 20 名
    const stamp = Date.now();
    for (let index = 0; index < 25; index += 1) {
      const acc = await fx.pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [
        `migrate-${index}-${stamp}`,
      ]);
      const city = await fx.pool.query(
        `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron) VALUES ($1, $2, 0, 0, 0, 0, 0) RETURNING id`,
        [acc.rows[0].id, `migrate-${index}-${stamp}`],
      );
      await fx.pool.query(`INSERT INTO city_army (city_id, troop, count) VALUES ($1, 'militia', $2)`, [
        city.rows[0].id,
        (25 - index) * 1_000,
      ]);
    }

    // 现存老巢：v106 的旧锚点、当前营是第 10 营（已打掉 9 营）、残血打到一半
    await fx.pool.query(
      `UPDATE faction_lairs
       SET camp_power_g1 = $2, camp_power_g20 = $3, camps_remaining = 11, remaining = $4::jsonb, remaining_at = now()
       WHERE key = $1`,
      [ALIVE, OLD_G1, OLD_G20, JSON.stringify(halfOf(factionLairGarrison(factionLairCampPowerAt(OLD_G1, OLD_G20, 10))))],
    );
    // 已灭亡的老巢：锚点、当前营残血都保持原样
    const ruinsHalf = halfOf(factionLairGarrison(factionLairCampPowerAt(OLD_G1, OLD_G20, 20)));
    await fx.pool.query(
      `UPDATE faction_lairs
       SET camp_power_g1 = $2, camp_power_g20 = $3, camps_total = 20, camps_remaining = 0,
           remaining = $4::jsonb, destroyed_at = now()
       WHERE key = $1`,
      [RUINS, OLD_G1, OLD_G20, JSON.stringify(ruinsHalf)],
    );

    const before = await loadFactionLairRow(fx.pool, ALIVE);
    assert.ok(before);
    const campNo = factionLairCampNo(20, before.camps_remaining);
    assert.equal(campNo, 10, '当前营是第 10 营');
    const percentBefore = factionLairRemainingPercent(before.remaining, factionLairCurrentCampPower(before));
    assert.ok(percentBefore > 45 && percentBefore < 55, `迁移前是半血（${percentBefore}）`);

    const anchors = await serverAnchorPowers(fx.pool);
    const expected = factionLairAnchorPower(anchors.r20, anchors.r3);
    assert.ok(expected.g1 >= FACTION_LAIR_MIN_CAMP_POWER, '新公式不低于下限 3,000');
    assert.ok(expected.g20 < OLD_G20, '测试前提：新锚点低于旧锚点（否则看不出覆盖）');

    assert.equal(await migrate(), 4, '五家里改了未灭亡的 4 家（已灭亡的那家跳过）');
    const after = await loadFactionLairRow(fx.pool, ALIVE);
    assert.ok(after);
    assert.equal(after.camp_power_g1, expected.g1, 'G1 被新公式覆盖（这一次允许下调）');
    assert.equal(after.camp_power_g20, expected.g20);
    assert.equal(after.camps_remaining, 11, '营数不动');
    const percentAfter = factionLairRemainingPercent(after.remaining, factionLairCurrentCampPower(after));
    assert.ok(Math.abs(percentAfter - percentBefore) <= 1, `残血比例保持（${percentBefore} → ${percentAfter}）`);
    assert.ok(after.remaining_at, '残血记录时刻保留');

    const ruins = await loadFactionLairRow(fx.pool, RUINS);
    assert.ok(ruins);
    assert.equal(ruins.camp_power_g1, OLD_G1, '已灭亡的老巢不动');
    assert.equal(ruins.camp_power_g20, OLD_G20);
    assert.deepEqual(ruins.remaining, ruinsHalf);

    // 迁移可重复执行：标记已写，重跑不改任何数据
    assert.equal(await migrate(), 0, '第二次跑是空操作');
    assert.deepEqual(await loadFactionLairRow(fx.pool, ALIVE), after);
    const marker = await fx.pool.query(`SELECT 1 FROM settings WHERE key = $1`, [FACTION_LAIR_ANCHOR_MIGRATION_KEY]);
    assert.equal(marker.rowCount, 1, '标记已写入');
  });
});

/** 一个编队的一半（向下取整），用来造残血 */
function halfOf(garrison: Partial<Record<string, number>>): Record<string, number> {
  const half: Record<string, number> = {};
  for (const [kind, count] of Object.entries(garrison)) {
    const n = Math.floor((count as number) / 2);
    if (n > 0) {
      half[kind] = n;
    }
  }
  return half;
}