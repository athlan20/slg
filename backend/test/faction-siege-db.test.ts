// 势力出兵的节奏与结算（v100，AISLG-240）：袭击打旗号、第 8 天起发起围攻、只围分城、
// 一次只围一座、预警提前 60 分钟、打赢扣 35 城防 + 4 小时免战、打输 24 小时内不再打同一座城、
// 同城 6 小时最多打一次、每周上限 2 座、目标失效作废。需要 TEST_DATABASE_URL（临时库），否则跳过。
// 吞城的第三节清理见 faction-siege-swallow.test.ts；纯规则见 faction-siege.test.ts。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { EventType } from '../common/src/protocol';
import { setFactionEnabledCache } from '../common/src/faction-config';
import { FACTION_SIEGE_WEEKLY_CAP, factionSiegeDefeatCooldownMs, factionSiegeLossCooldownMs, factionSiegeStrength } from '../common/src/faction-siege';
import { setTimeScaleCache } from '../common/src/time-scale';
import { DURABILITY_DAMAGE_PER_WIN, DURABILITY_MAX, PVP_CITY_TRUCE_MS } from '../common/src/protection';
import { countWeekSwallows, hasActiveSiege } from '../common/src/faction-siege-db';
import { pickSiegeTarget } from '../common/src/faction-siege-target-db';
import { createNpcAttack } from '../worker/src/npc-attack';
import { runFactionSiegeTick } from '../worker/src/faction-siege-tick';
import { FACTIONS } from '../common/src/faction';
import { createSiegeFixture, HOUR, NANMAN, type SiegeFixture } from './faction-siege-fixture';

const dbUrl = process.env.TEST_DATABASE_URL;

describe('势力围攻的节奏与结算（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let fx: SiegeFixture;

  before(async () => {
    fx = await createSiegeFixture(dbUrl as string, 'siege_tempo');
    // 南蛮范围内的一块野地（袭击打旗号用）
    await fx.pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, npc) VALUES ($1, $2, 'plain', 'wilderness', 1, $3, NULL)`,
      [NANMAN.lair.x + 4, NANMAN.lair.y + 4, fx.defenderMainId],
    );
  });

  after(async () => {
    await fx?.close();
  });

  test('开关关闭：不发起围攻、袭击也不带旗号（与上线前一致）', async () => {
    setFactionEnabledCache(false);
    const tick = await runFactionSiegeTick(fx.pool);
    assert.equal(tick.started, 0);
    assert.equal(tick.resolved, 0);
    const rows = await fx.pool.query(`SELECT count(*)::int AS n FROM faction_sieges`);
    assert.equal(rows.rows[0].n, 0);
    for (let i = 0; i < 6; i += 1) {
      await createNpcAttack(fx.pool);
    }
    const attacks = await fx.pool.query(`SELECT faction FROM npc_attacks`);
    for (const row of attacks.rows as Array<{ faction: string | null }>) {
      assert.equal(row.faction, null, '开关关闭时不打旗号');
    }
  });

  test('开关打开：势力范围内的袭击打上旗号（npc_attacks 记势力与出发老巢，预警事件带势力名）', async () => {
    setFactionEnabledCache(true);
    const before = (await fx.pool.query(`SELECT count(*)::int AS n FROM npc_attacks WHERE faction IS NOT NULL`)).rows[0].n as number;
    // 只走野地分支（20% 主城分支不进），保证目标是南蛮范围内的那块野地
    const originalRandom = Math.random;
    Math.random = () => 0.9;
    try {
      await createNpcAttack(fx.pool);
    } finally {
      Math.random = originalRandom;
    }
    const after = (await fx.pool.query(`SELECT count(*)::int AS n FROM npc_attacks WHERE faction IS NOT NULL`)).rows[0].n as number;
    assert.equal(after, before + 1, '发起频率不变（仍然是一次袭击），只是打上了旗号');
    const row = (
      await fx.pool.query(`SELECT faction, from_x, from_y FROM npc_attacks WHERE faction = $1 ORDER BY arrive_at DESC LIMIT 1`, [NANMAN.key])
    ).rows[0] as { faction: string; from_x: number; from_y: number } | undefined;
    assert.equal(row?.faction, NANMAN.key);
    assert.equal(row?.from_x, NANMAN.lair.x, '记下出发老巢');
    assert.equal(row?.from_y, NANMAN.lair.y);
    const events = await fx.pool.query(
      `SELECT detail FROM events WHERE type = $1 AND account_id = $2 ORDER BY id DESC LIMIT 1`,
      [EventType.NPC_ATTACK_WARNING, fx.defenderId],
    );
    const detail = events.rows[0].detail as { faction: { key: string; name: string }; lair: { x: number; y: number } };
    assert.equal(detail.faction.key, NANMAN.key);
    assert.equal(detail.faction.name, '南蛮', '预警文案里能写出「南蛮来袭」');
    assert.deepEqual(detail.lair, { x: NANMAN.lair.x, y: NANMAN.lair.y });
  });

  test('第 8 天起每家发起一次围攻：选离老巢最近的分城、提前 60 分钟预警；主城 / 名城 / 免战中的城不入池', async () => {
    setFactionEnabledCache(true);
    const truceBranch = await fx.insertCity({
      accountId: fx.defenderId,
      name: '免战分城',
      x: NANMAN.lair.x + 3,
      y: NANMAN.lair.y + 3,
      gov: 4,
      createdAt: new Date(Date.now() - 2 * 24 * HOUR),
    });
    await fx.pool.query(`UPDATE cities SET truce_until = now() + interval '4 hours' WHERE id = $1`, [truceBranch]);
    const nearest = await fx.insertCity({
      accountId: fx.defenderId,
      name: '最近的分城',
      x: NANMAN.lair.x + 6,
      y: NANMAN.lair.y + 6,
      gov: 5,
      wall: 5,
      createdAt: new Date(Date.now() - 1 * 24 * HOUR),
      originLevel: 2,
    });
    // v116（AISLG-264）：这里**不给驻军**，全服没有部队 → 没有基础仇恨 → 走「范围内离老巢最近」的回落路径。
    // 仇恨路径（不要求范围、按仇恨排序、同一账号只被一家围）见 faction-hatred-db.test.ts。
    const before = Date.now();
    const tick = await runFactionSiegeTick(fx.pool);
    assert.ok(tick.started >= 1, '至少南蛮发起了围攻');
    const siege = await fx.pool.query(`SELECT city_id, arrive_at, power FROM faction_sieges WHERE faction = $1`, [NANMAN.key]);
    assert.equal(siege.rowCount, 1, '同一时间最多围 1 座城');
    const row = siege.rows[0] as { city_id: string; arrive_at: Date; power: number };
    assert.equal(row.city_id, nearest, '选中范围内离老巢最近的玩家分城（跳过免战中的城与主城）');
    const lead = new Date(row.arrive_at).getTime() - before;
    assert.ok(lead >= 60 * 60 * 1000 - 5000 && lead <= 60 * 60 * 1000 + 5000, `预警提前 60 分钟（实际 ${lead}ms）`);
    assert.equal(row.power, 5 * 100, '围城军战力 = 官府 5 级 × 100');
    const events = await fx.pool.query(`SELECT detail FROM events WHERE type = $1 AND account_id = $2`, [
      EventType.FACTION_SIEGE_WARNING,
      fx.defenderId,
    ]);
    assert.equal(events.rowCount, 1);
    const detail = events.rows[0].detail as { faction: { name: string }; durability: number; power: number };
    assert.equal(detail.faction.name, '南蛮');
    assert.equal(detail.durability, 100, '预警给出当前城防值');
    assert.equal(detail.power, 500);
    // 已在围一座 → 这一轮不再发起第二座
    const again = await runFactionSiegeTick(fx.pool);
    assert.equal(await hasActiveSiege(fx.pool, NANMAN.key), true);
    const count = await fx.pool.query(`SELECT count(*)::int AS n FROM faction_sieges WHERE faction = $1`, [NANMAN.key]);
    assert.equal(count.rows[0].n, 1, `仍在围 1 座（tick started=${again.started}）`);
  });

  test('势力打赢：扣 40 城防、进入 4 小时被动免战、不掠夺资源', async () => {
    const siege = await fx.pool.query(`SELECT id, city_id FROM faction_sieges WHERE faction = $1 AND resolved_at IS NULL`, [NANMAN.key]);
    const row = siege.rows[0] as { id: string; city_id: string };
    const goldBefore = (await fx.pool.query(`SELECT gold FROM cities WHERE id = $1`, [row.city_id])).rows[0].gold as number;
    await fx.setGarrison(row.city_id, {});
    const outcome = await fx.resolveSiege(row.id, new Date());
    assert.equal(outcome, 'hit');
    const city = await fx.cityRow(row.city_id);
    assert.equal(city?.durability, DURABILITY_MAX - DURABILITY_DAMAGE_PER_WIN);
    const truceLeft = (city?.truce_until?.getTime() ?? 0) - Date.now();
    assert.ok(truceLeft > 3.5 * HOUR && truceLeft <= PVP_CITY_TRUCE_MS + 5000, `4 小时被动免战（${truceLeft}ms）`);
    const goldAfter = (await fx.pool.query(`SELECT gold FROM cities WHERE id = $1`, [row.city_id])).rows[0].gold as number;
    assert.equal(goldAfter, goldBefore, '围攻不掠夺资源');
    const events = await fx.pool.query(`SELECT detail FROM events WHERE type = $1 AND account_id = $2`, [
      EventType.FACTION_SIEGE,
      fx.defenderId,
    ]);
    const last = events.rows[(events.rowCount ?? 1) - 1].detail as { outcome: string; damage: number; durabilityAfter: number };
    assert.equal(last.outcome, 'hit');
    assert.equal(last.damage, 40);
    assert.equal(last.durabilityAfter, 60);
  });

  test('势力打输：守方守住后，同账号跨分城、跨五方势力 24 小时内不再被围攻（改选其他账号）', async () => {
    const strong = await fx.insertCity({
      accountId: fx.defenderId,
      name: '重兵分城',
      x: NANMAN.lair.x + 4,
      y: NANMAN.lair.y + 2,
      gov: 5,
      wall: 10,
      createdAt: new Date(Date.now() - 12 * HOUR),
      originLevel: 2,
    });
    await fx.setGarrison(strong, { militia: 4000, archer: 2000 });
    // 同账号另一座分城：按 AISLG-296 也进入 24 小时冷却
    await fx.insertCity({
      accountId: fx.defenderId,
      name: '同账号另一座分城',
      x: NANMAN.lair.x + 9,
      y: NANMAN.lair.y + 3,
      gov: 5,
      createdAt: new Date(Date.now() - 30 * HOUR),
      originLevel: 2,
    });
    const siegeId = await fx.insertSiegeRow({
      cityId: strong,
      accountId: fx.defenderId,
      x: NANMAN.lair.x + 4,
      y: NANMAN.lair.y + 2,
      level: 5,
    });
    assert.equal(await fx.resolveSiege(siegeId, new Date()), 'repelled');
    const city = await fx.cityRow(strong);
    assert.equal(city?.durability, null, '守住不扣城防（从未被打过的城没有落值）');
    const pickSameAccount = await pickSiegeTarget(fx.pool, {
      faction: NANMAN.key,
      lair: NANMAN.lair,
      radius: 250,
      intervalMs: 6 * HOUR,
      maxLeadMs: 0,
      lossCooldownMs: factionSiegeLossCooldownMs(),
      defeatCooldownMs: factionSiegeDefeatCooldownMs(),
    });
    assert.equal(pickSameAccount, null, '同账号 24 小时内不再被围攻（含另一座分城）');
    // 另一账号在范围内的分城不受冷却影响，仍可被选中
    const neighborId = await fx.insertAccount(`neighbor-${Date.now()}`);
    await fx.insertCity({
      accountId: neighborId,
      name: '邻居主城',
      x: NANMAN.lair.x + 15,
      y: NANMAN.lair.y + 15,
      gov: 5,
      createdAt: new Date(Date.now() - 48 * HOUR),
    });
    const neighborBranch = await fx.insertCity({
      accountId: neighborId,
      name: '邻居分城',
      x: NANMAN.lair.x + 16,
      y: NANMAN.lair.y + 16,
      gov: 5,
      createdAt: new Date(Date.now() - 24 * HOUR),
      originLevel: 2,
    });
    const pickOtherAccount = await pickSiegeTarget(fx.pool, {
      faction: NANMAN.key,
      lair: NANMAN.lair,
      radius: 250,
      intervalMs: 6 * HOUR,
      maxLeadMs: 0,
      lossCooldownMs: factionSiegeLossCooldownMs(),
      defeatCooldownMs: factionSiegeDefeatCooldownMs(),
    });
    assert.equal(pickOtherAccount?.cityId, neighborBranch, '改选其他未在冷却内的账号分城');
  });

  test('同一座城 6 小时最多打一次；守方守住后账号级全势力共用 24 小时冷却（只有打输才吃 24 小时）', async () => {
    // 山越老巢 (920,920) 周围只放这一家的目标，避免别的势力干扰
    const SHANYUE = FACTIONS[3];
    const LIANGZHOU = FACTIONS[0];
    const soloId = await fx.insertAccount(`solo-${Date.now()}`);
    await fx.insertCity({
      accountId: soloId,
      name: '山越范围内的主城',
      x: SHANYUE.lair.x - 2,
      y: SHANYUE.lair.y - 2,
      gov: 6,
      createdAt: new Date(Date.now() - 4 * 24 * HOUR),
    });
    const branch = await fx.insertCity({
      accountId: soloId,
      name: '山越范围内的分城',
      x: SHANYUE.lair.x - 6,
      y: SHANYUE.lair.y - 6,
      gov: 5,
      createdAt: new Date(Date.now() - 2 * 24 * HOUR),
      originLevel: 2,
    });
    // 同账号在凉州军范围内的另一座分城（用于验证跨势力 + 跨分城共用 24 小时冷却）
    const liangzhouBranch = await fx.insertCity({
      accountId: soloId,
      name: '凉州军范围内的分城',
      x: LIANGZHOU.lair.x + 6,
      y: LIANGZHOU.lair.y + 6,
      gov: 5,
      createdAt: new Date(Date.now() - 2 * 24 * HOUR),
      originLevel: 2,
    });
    const rowId = (
      await fx.pool.query(
        `INSERT INTO faction_sieges (faction, city_id, account_id, x, y, level, army, power, arrive_at, resolved_at, outcome, durability_before, durability_after, week_index)
         VALUES ($1, $2, $3, $4, $5, 5, '{}'::jsonb, 500, now() - interval '4 hours', now() - interval '3 hours', 'hit', 100, 65, 0)
         RETURNING id`,
        [SHANYUE.key, branch, soloId, SHANYUE.lair.x - 6, SHANYUE.lair.y - 6],
      )
    ).rows[0].id as string;
    const pick = (): Promise<{ cityId: string } | null> =>
      pickSiegeTarget(fx.pool, {
        faction: SHANYUE.key,
        lair: SHANYUE.lair,
        radius: 250,
        intervalMs: 6 * HOUR,
        maxLeadMs: 0,
        lossCooldownMs: factionSiegeLossCooldownMs(),
        defeatCooldownMs: factionSiegeDefeatCooldownMs(),
      });
    const pickLiangzhou = (): Promise<{ cityId: string } | null> =>
      pickSiegeTarget(fx.pool, {
        faction: LIANGZHOU.key,
        lair: LIANGZHOU.lair,
        radius: 250,
        intervalMs: 6 * HOUR,
        maxLeadMs: 0,
        lossCooldownMs: factionSiegeLossCooldownMs(),
        defeatCooldownMs: factionSiegeDefeatCooldownMs(),
      });
    assert.equal(await pick(), null, '4 小时前到达过一次 → 6 小时内不再打同一座城');
    assert.equal((await pickLiangzhou())?.cityId, liangzhouBranch, '被山越打赢（hit）只限山越同城 6 小时，不影响凉州军');
    await fx.pool.query(`UPDATE faction_sieges SET arrive_at = now() - interval '7 hours' WHERE id = $1`, [rowId]);
    assert.equal((await pick())?.cityId, branch, '距上次到达过了 6 小时可以再打');
    await fx.pool.query(`UPDATE faction_sieges SET outcome = 'repelled', resolved_at = now() - interval '7 hours' WHERE id = $1`, [rowId]);
    assert.equal(await pick(), null, '7 小时前打输过 → 24 小时内不再打这座城');
    assert.equal(await pickLiangzhou(), null, '跨势力共用冷却：击退山越后 24 小时内凉州军也不能打该账号的分城');
    await fx.pool.query(`UPDATE faction_sieges SET resolved_at = now() - interval '25 hours' WHERE id = $1`, [rowId]);
    assert.equal((await pick())?.cityId, branch, '超过 24 小时山越可以再打');
    assert.equal((await pickLiangzhou())?.cityId, liangzhouBranch, '超过 24 小时凉州军也可以再打');
    await fx.pool.query(`DELETE FROM faction_sieges WHERE id = $1`, [rowId]);
  });

  test('失守（hit / swallowed）触发五方势力共用 2 小时账号级保护；边界到期恢复，cancelled 不触发，支持时间缩放', async () => {
    const WUHUAN = FACTIONS[1];
    const HEISHAN = FACTIONS[4];
    const now = new Date('2026-12-18T12:00:00Z');
    const accA = await fx.insertAccount(`defeat-a-${Date.now()}`);
    const accB = await fx.insertAccount(`defeat-b-${Date.now()}`);
    await fx.insertCity({
      accountId: accA,
      name: '失守号A主城',
      x: WUHUAN.lair.x + 2,
      y: WUHUAN.lair.y + 2,
      gov: 6,
      createdAt: new Date(now.getTime() - 4 * 24 * HOUR),
    });
    const aBranch1 = await fx.insertCity({
      accountId: accA,
      name: '失守号A分城1',
      x: WUHUAN.lair.x + 5,
      y: WUHUAN.lair.y + 5,
      gov: 5,
      createdAt: new Date(now.getTime() - 2 * 24 * HOUR),
      originLevel: 2,
    });
    const aBranch2 = await fx.insertCity({
      accountId: accA,
      name: '失守号A分城2',
      x: WUHUAN.lair.x + 6,
      y: WUHUAN.lair.y + 6,
      gov: 5,
      createdAt: new Date(now.getTime() - 2 * 24 * HOUR),
      originLevel: 2,
    });
    const aCrossBranch = await fx.insertCity({
      accountId: accA,
      name: '失守号A黑山分城',
      x: HEISHAN.lair.x - 5,
      y: HEISHAN.lair.y - 5,
      gov: 5,
      createdAt: new Date(now.getTime() - 2 * 24 * HOUR),
      originLevel: 2,
    });
    await fx.insertCity({
      accountId: accB,
      name: '候补号B主城',
      x: WUHUAN.lair.x + 3,
      y: WUHUAN.lair.y + 3,
      gov: 6,
      createdAt: new Date(now.getTime() - 4 * 24 * HOUR),
    });
    const bBranch = await fx.insertCity({
      accountId: accB,
      name: '候补号B分城',
      x: WUHUAN.lair.x + 20,
      y: WUHUAN.lair.y + 20,
      gov: 5,
      createdAt: new Date(now.getTime() - 2 * 24 * HOUR),
      originLevel: 2,
    });

    const pickWuhuan = (at: Date): Promise<{ cityId: string; accountId: string } | null> =>
      pickSiegeTarget(fx.pool, {
        faction: WUHUAN.key,
        lair: WUHUAN.lair,
        radius: 250,
        intervalMs: 6 * HOUR,
        maxLeadMs: 0,
        lossCooldownMs: factionSiegeLossCooldownMs(),
        defeatCooldownMs: factionSiegeDefeatCooldownMs(),
        now: at,
      });
    const pickHeishan = (at: Date): Promise<{ cityId: string; accountId: string } | null> =>
      pickSiegeTarget(fx.pool, {
        faction: HEISHAN.key,
        lair: HEISHAN.lair,
        radius: 250,
        intervalMs: 6 * HOUR,
        maxLeadMs: 0,
        lossCooldownMs: factionSiegeLossCooldownMs(),
        defeatCooldownMs: factionSiegeDefeatCooldownMs(),
        now: at,
      });

    setTimeScaleCache(1);
    // 1. hit 触发 2h 账号级保护：同势力换城 + 跨势力换城均跳过 accA，改选 accB
    const resolvedAt = new Date(now.getTime() - 1 * HOUR);
    const siegeId = (
      await fx.pool.query(
        `INSERT INTO faction_sieges (faction, city_id, account_id, x, y, level, army, power, arrive_at, resolved_at, outcome, durability_before, durability_after, week_index)
         VALUES ($1, $2, $3, $4, $5, 5, '{}'::jsonb, 500, $6, $6, 'hit', 100, 65, 0)
         RETURNING id`,
        [WUHUAN.key, aBranch1, accA, WUHUAN.lair.x + 5, WUHUAN.lair.y + 5, resolvedAt],
      )
    ).rows[0].id as string;

    try {
      // 距离 resolvedAt 仅 1 小时：同势力（aBranch2）跳过 accA 选 accB；跨势力（黑山）也跳过 accA
      assert.equal((await pickWuhuan(now))?.cityId, bBranch, 'hit 后 1h：同势力跳过 accA 全部分城，改选下一人 accB');
      assert.equal(await pickHeishan(now), null, 'hit 后 1h：跨势力黑山同样跳过 accA');

      // 边界：resolvedAt + 2h - 1ms 仍被拒；resolvedAt + 2h 到期恢复（因 aBranch1 在 6h 同城间隔内，同势力选 aBranch2，跨势力选 aCrossBranch）
      const justBeforeExpiry = new Date(resolvedAt.getTime() + 2 * HOUR - 1);
      const exactExpiry = new Date(resolvedAt.getTime() + 2 * HOUR);
      assert.equal((await pickWuhuan(justBeforeExpiry))?.cityId, bBranch, 'resolved_at + 2h 前仍拒绝');
      assert.equal(await pickHeishan(justBeforeExpiry), null, 'resolved_at + 2h 前跨势力仍拒绝');
      assert.equal((await pickWuhuan(exactExpiry))?.cityId, aBranch2, 'resolved_at + 2h 到期后同势力换城恢复');
      assert.equal((await pickHeishan(exactExpiry))?.cityId, aCrossBranch, 'resolved_at + 2h 到期后跨势力恢复');

      // 2. swallowed 同样触发 2h 账号级保护
      await fx.pool.query(`UPDATE faction_sieges SET outcome = 'swallowed' WHERE id = $1`, [siegeId]);
      assert.equal((await pickWuhuan(now))?.cityId, bBranch, 'swallowed 后 1h：同势力跳过 accA，改选 accB');
      assert.equal(await pickHeishan(now), null, 'swallowed 后 1h：跨势力同样跳过 accA');
      assert.equal((await pickHeishan(exactExpiry))?.cityId, aCrossBranch, 'swallowed 满 2h 后恢复');

      // 3. cancelled 不触发任何保护
      await fx.pool.query(`UPDATE faction_sieges SET outcome = 'cancelled' WHERE id = $1`, [siegeId]);
      assert.equal((await pickWuhuan(now))?.cityId, aBranch1, 'cancelled 不触发保护也不记 6h 同城间隔');
      assert.equal((await pickHeishan(now))?.cityId, aCrossBranch, 'cancelled 不触发跨势力保护');

      // 4. 时间缩放（50 倍速：2h → 144 秒）
      await fx.pool.query(`UPDATE faction_sieges SET outcome = 'hit' WHERE id = $1`, [siegeId]);
      setTimeScaleCache(50);
      const scaledDefeatMs = factionSiegeDefeatCooldownMs();
      assert.equal(scaledDefeatMs, Math.floor((2 * HOUR) / 50));
      assert.equal(await pickHeishan(new Date(resolvedAt.getTime() + scaledDefeatMs - 1000)), null, '50 倍速冷却内拒绝');
      assert.equal(
        (await pickHeishan(new Date(resolvedAt.getTime() + scaledDefeatMs)))?.cityId,
        aCrossBranch,
        '50 倍速到期后恢复',
      );
    } finally {
      setTimeScaleCache(1);
      await fx.pool.query(`DELETE FROM faction_sieges WHERE id = $1`, [siegeId]);
    }
  });

  test('每周上限 2 座：吞满后本周不再发起围攻', async () => {
    for (let i = 0; i < FACTION_SIEGE_WEEKLY_CAP; i += 1) {
      await fx.pool.query(
        `INSERT INTO faction_sieges (faction, city_id, account_id, x, y, level, army, power, arrive_at, resolved_at, outcome, swallowed_at, week_index)
         VALUES ($1, NULL, $2, $3, $4, 5, '{}'::jsonb, 500, now(), now(), 'swallowed', now(), 0)`,
        [NANMAN.key, fx.defenderId, NANMAN.lair.x + 90 + i * 2, NANMAN.lair.y + 90],
      );
    }
    assert.equal(await countWeekSwallows(fx.pool, NANMAN.key, 0), FACTION_SIEGE_WEEKLY_CAP);
    const idsBefore = new Set(((await fx.pool.query(`SELECT id FROM faction_sieges`)).rows as Array<{ id: string }>).map((row) => row.id));
    const tick = await runFactionSiegeTick(fx.pool);
    const rowsAfter = (await fx.pool.query(`SELECT id, faction FROM faction_sieges`)).rows as Array<{ id: string; faction: string }>;
    const added = rowsAfter.filter((row) => !idsBefore.has(row.id) && row.faction === NANMAN.key);
    assert.equal(added.length, 0, `本周已吞满 2 座后不再发起（tick started=${tick.started}）`);
    await fx.pool.query(`DELETE FROM faction_sieges WHERE faction = $1 AND outcome = 'swallowed'`, [NANMAN.key]);
  });

  test('目标失效（城已易主）时本次围攻作废、不战斗', async () => {
    const owner = await fx.insertAccount(`gone-${Date.now()}`);
    const stolen = await fx.insertCity({
      accountId: owner,
      name: '会被易手的分城',
      x: NANMAN.lair.x + 12,
      y: NANMAN.lair.y + 12,
      gov: 4,
      createdAt: new Date(Date.now() - 3 * HOUR),
      originLevel: 1,
    });
    const siegeId = await fx.insertSiegeRow({
      cityId: stolen,
      accountId: owner,
      x: NANMAN.lair.x + 12,
      y: NANMAN.lair.y + 12,
      level: 4,
    });
    await fx.pool.query(`UPDATE cities SET account_id = $2 WHERE id = $1`, [stolen, fx.defenderId]);
    const before = await fx.cityRow(stolen);
    assert.equal(await fx.resolveSiege(siegeId, new Date()), 'cancelled');
    const after = await fx.cityRow(stolen);
    assert.equal(after?.durability, before?.durability, '作废时不扣城防');
    const row = await fx.pool.query(`SELECT outcome FROM faction_sieges WHERE id = $1`, [siegeId]);
    assert.equal(row.rows[0].outcome, 'cancelled');
  });

  test('超过 10 城按城数平方根衰减账号战力项，且出发后增减城池不重算（AISLG-335）', async () => {
    setFactionEnabledCache(true);
    const SHANYUE = FACTIONS[3];
    const multiAccount = await fx.insertAccount(`multi-${Date.now()}`);
    const now = new Date();
    // 造 16 座城（1 主城 + 15 分城），放在山越范围内并给主城配高战力守军
    const mainId = await fx.insertCity({
      accountId: multiAccount,
      name: '多城主城',
      x: SHANYUE.lair.x - 2,
      y: SHANYUE.lair.y - 2,
      gov: 20,
      createdAt: new Date(now.getTime() - 10 * 24 * HOUR),
    });
    await fx.setGarrison(mainId, { militia: 100_000 }); // 账号总战力 = 200,000
    let targetBranchId = '';
    for (let i = 1; i <= 15; i += 1) {
      const branchId = await fx.insertCity({
        accountId: multiAccount,
        name: `多城分城${i}`,
        x: SHANYUE.lair.x - 10 - i,
        y: SHANYUE.lair.y - 10,
        gov: 10,
        createdAt: new Date(now.getTime() - (9 - i * 0.1) * 24 * HOUR),
        originLevel: 1,
      });
      if (i === 1) {
        targetBranchId = branchId;
      }
    }
    // 清理之前山越可能留下的未结算行并重置其他账号避免抢目标
    await fx.pool.query(`DELETE FROM faction_sieges WHERE faction = $1`, [SHANYUE.key]);
    await fx.pool.query(`DELETE FROM settings WHERE key = 'faction_hatred_base_ranks'`);
    const tick = await runFactionSiegeTick(fx.pool, now);
    assert.ok(tick.started >= 1);
    const siegeRes = await fx.pool.query(
      `SELECT id, city_id, power, arrive_at FROM faction_sieges WHERE faction = $1 AND resolved_at IS NULL`,
      [SHANYUE.key],
    );
    assert.equal(siegeRes.rowCount, 1);
    const siegeRow = siegeRes.rows[0] as { id: string; city_id: string; power: number; arrive_at: Date };
    assert.equal(siegeRow.city_id, targetBranchId);
    const expected = factionSiegeStrength({
      governmentLevel: 10,
      multiplier: 100,
      targetPower: 200_000,
      day: 8,
      cityCount: 16,
    });
    assert.equal(siegeRow.power, expected, '发起时按 16 城 sqrt(10/16) 衰减');
    // 出发后增加 4 座城池（共 20 城），到达结算仍用发起时的 power
    for (let i = 16; i <= 19; i += 1) {
      await fx.insertCity({
        accountId: multiAccount,
        name: `新增分城${i}`,
        x: SHANYUE.lair.x - 30 - i,
        y: SHANYUE.lair.y - 30,
        gov: 10,
        createdAt: new Date(now.getTime() - HOUR),
        originLevel: 1,
      });
    }
    const outcome = await fx.resolveSiege(siegeRow.id, new Date(siegeRow.arrive_at.getTime() + 1000));
    assert.equal(outcome, 'hit');
    const eventRes = await fx.pool.query(
      `SELECT detail FROM events WHERE type = $1 AND account_id = $2 ORDER BY id DESC LIMIT 1`,
      [EventType.FACTION_SIEGE, multiAccount],
    );
    assert.equal((eventRes.rows[0].detail as { power: number }).power, expected, '结算战报与发起预警战力一致，不重算');
  });
});
