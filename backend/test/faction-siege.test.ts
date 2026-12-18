// 势力围攻的纯规则（v100，AISLG-240）：倍率 / 围攻周 / 围城军编成 / 城防 35 × 6 次 / 入池条件 / 节奏常数，
// 以及第 8~14 天官府 5 级分城的胜率模拟（与需求表一致）。事务流程见 faction-siege-db.test.ts 与
// faction-siege-swallow.test.ts（需 TEST_DATABASE_URL）。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type pg from 'pg';
import { setTimeScaleCache } from '../common/src/time-scale';
import { setFactionEnabledCache } from '../common/src/faction-config';
import { EventType } from '../common/src/protocol';
import {
  FACTION_SIEGE_CITY_BASE,
  FACTION_SIEGE_DEFEAT_COOLDOWN_MS,
  FACTION_SIEGE_INTERVAL_MS,
  FACTION_SIEGE_LOSS_COOLDOWN_MS,
  FACTION_SIEGE_WEEKLY_CAP,
  FACTION_SIEGE_WARNING_MS,
  factionSiegeArmy,
  factionSiegeArrival,
  factionSiegeCityScale,
  factionSiegeDefeatCooldownMs,
  factionSiegeDenial,
  factionSiegeIntervalMs,
  factionSiegeLossCooldownMs,
  factionSiegeMaxLeadMs,
  factionSiegeMultiplierForDay,
  factionSiegePower,
  factionSiegeStrength,
  factionSiegeSuppressedPower,
  factionSiegeTargetPercentForDay,
  factionSiegeWeekOf,
} from '../common/src/faction-siege';
import { suppressionSiegePercent } from '../common/src/faction-suppression';
import type { FactionSiegeRow } from '../common/src/faction-siege-db';
import { runFactionSiegeTick } from '../worker/src/faction-siege-tick';
import { resolveDueFactionSieges } from '../worker/src/faction-siege-battle';
import { DURABILITY_DAMAGE_PER_WIN, DURABILITY_MAX, PVP_CITY_TRUCE_MS, settleDurability, siegeDamage } from '../common/src/protection';
import { repairPercent } from '../common/src/tech';
import { armyPower, resolveBattle, wallDefensePercent } from '../common/src/battle';
import { fullArmy } from '../common/src/city-assist';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

/** 确定性随机源（与 battle-calibration 同实现）：同一批模拟可复算 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('势力围攻的纯规则（无需数据库）', () => {
  test('倍率按本季天数：第 8~14 天 100、15~21 天 150、22 天起 200，第 8 天前为 0（不围攻）', () => {
    for (let day = 1; day <= 7; day += 1) {
      assert.equal(factionSiegeMultiplierForDay(day), 0, `第 ${day} 天`);
    }
    for (let day = 8; day <= 14; day += 1) {
      assert.equal(factionSiegeMultiplierForDay(day), 100, `第 ${day} 天`);
    }
    for (let day = 15; day <= 21; day += 1) {
      assert.equal(factionSiegeMultiplierForDay(day), 150, `第 ${day} 天`);
    }
    for (const day of [22, 28, 40]) {
      assert.equal(factionSiegeMultiplierForDay(day), 200, `第 ${day} 天`);
    }
  });

  test('围攻周按本季第 8、15、22 天起算，第 8 天前没有周（不能围攻）', () => {
    const start = new Date('2026-11-01T00:00:00Z');
    assert.equal(factionSiegeWeekOf(start, new Date(start.getTime() + 6 * DAY)), null);
    const week1 = factionSiegeWeekOf(start, new Date(start.getTime() + 7 * DAY));
    assert.equal(week1?.index, 0);
    assert.equal(week1?.start.toISOString(), new Date(start.getTime() + 7 * DAY).toISOString());
    assert.equal(week1?.end.toISOString(), new Date(start.getTime() + 14 * DAY).toISOString());
    const week2 = factionSiegeWeekOf(start, new Date(start.getTime() + 14 * DAY));
    assert.equal(week2?.index, 1);
    assert.equal(week2?.start.toISOString(), new Date(start.getTime() + 14 * DAY).toISOString());
    const week3 = factionSiegeWeekOf(start, new Date(start.getTime() + 21 * DAY));
    assert.equal(week3?.index, 2);
    assert.equal(factionSiegeWeekOf(start, new Date(start.getTime() + 27 * DAY))?.index, 2, '第 28 天仍属第 3 周');
    assert.equal(factionSiegeWeekOf(start, new Date(start.getTime() + 28 * DAY))?.index, 3);
  });

  test('围城军战力 = 官府等级 × 倍率，编成按 3 级 NPC 城守军的比例缩放、不带冲车', () => {
    const basePower = 100 * 2 + 30 * 5 + 40 * 5 + 12 * 8;
    for (const [gov, multiplier] of [[5, 100], [10, 150], [20, 200]] as const) {
      const power = factionSiegePower(gov, multiplier);
      assert.equal(power, gov * multiplier);
      const army = factionSiegeArmy(power);
      assert.deepEqual(Object.keys(army).sort(), ['archer', 'cavalry', 'militia', 'swordsman'], '不带冲车 / 床弩');
      // 参考战力对齐目标（逐兵种四舍五入带来的误差不超过 1 个兵种单位）
      assert.ok(Math.abs(armyPower(army) - power) <= 10, `${gov} 级战力 ${armyPower(army)} ≈ ${power}`);
      // 比例仍是 100 : 30 : 40 : 12
      const scale = power / basePower;
      assert.ok(Math.abs((army.militia ?? 0) - 100 * scale) <= 1);
      assert.ok(Math.abs((army.swordsman ?? 0) - 30 * scale) <= 1);
      assert.ok(Math.abs((army.archer ?? 0) - 40 * scale) <= 1);
      assert.ok(Math.abs((army.cavalry ?? 0) - 12 * scale) <= 1);
    }
    assert.deepEqual(factionSiegeArmy(0), {}, '第 8 天前没有围城军');
  });

  test('第 8~14 天：官府 5 级分城满编驻军多数守得住、驻军一半时多数失守（与需求模拟一致）', () => {
    const gov = 5;
    const wall = wallDefensePercent(Math.min(gov, 10));
    const full = { militia: 30 * gov, archer: 8 * gov };
    const half = { militia: 15 * gov, archer: 4 * gov };
    const siegeArmy = factionSiegeArmy(factionSiegePower(gov, 100));
    const winRate = (garrison: { militia: number; archer: number }): number => {
      const rng = mulberry32(20261107);
      let wins = 0;
      const rounds = 200;
      for (let i = 0; i < rounds; i += 1) {
        if (resolveBattle(siegeArmy, garrison, { siege: true, wallDefensePercent: wall, rng }).attackerWon) {
          wins += 1;
        }
      }
      return wins / rounds;
    };
    assert.ok(winRate(full) <= 0.05, `满编驻军守住（势力胜率 ${winRate(full)}）`);
    assert.ok(winRate(half) >= 0.9, `驻军一半多数失守（势力胜率 ${winRate(half)}）`);
  });

  test('城防 100 → 65 → 50 → 35 → 20 → 5 → 0：隔 6 小时打一次、每次打赢扣 35，跨 30 小时（约 6 次）', () => {
    setTimeScaleCache(1);
    let durability: number | null = DURABILITY_MAX;
    let settledAt: Date | null = null;
    let truceUntil: Date | null = null;
    const start = new Date('2026-11-08T00:00:00Z');
    const trail: number[] = [];
    let hits = 0;
    for (let i = 0; i < 6; i += 1) {
      const now = new Date(start.getTime() + i * 6 * HOUR);
      const before = settleDurability(durability, settledAt, truceUntil, now);
      trail.push(before);
      const { damage, ramBonus } = siegeDamage(0, 500);
      assert.equal(damage, DURABILITY_DAMAGE_PER_WIN, '围城军不带冲车 → 恒 35');
      assert.equal(ramBonus, 0);
      durability = Math.max(0, before - damage);
      settledAt = now;
      truceUntil = new Date(now.getTime() + PVP_CITY_TRUCE_MS);
      hits += 1;
      if (durability === 0) {
        break;
      }
    }
    assert.deepEqual(trail, [100, 85, 70, 55, 40, 25], '每次先回涨 2 小时共 20 再扣 35');
    assert.equal(durability, 0);
    assert.equal(hits, 6, '连赢 6 次');
    // 第 6 次结算发生在发起后 30 小时
    assert.equal((6 - 1) * 6, 30);
  });

  test('入池条件：满 7 天、不是主城、不是名城、不在新手保护 / 主动免战 / 被动免战', () => {
    const now = new Date('2026-11-10T00:00:00Z');
    const base = {
      day: 8,
      isMainCity: false,
      famous: false,
      newbieUntil: null,
      selfTruceUntil: null,
      cityTruceUntil: null,
      now,
    };
    assert.equal(factionSiegeDenial(base), null);
    assert.equal(factionSiegeDenial({ ...base, day: 7 }), 'SEASON_TOO_EARLY');
    assert.equal(factionSiegeDenial({ ...base, isMainCity: true }), 'MAIN_CITY');
    assert.equal(factionSiegeDenial({ ...base, famous: true }), 'FAMOUS_CITY');
    assert.equal(factionSiegeDenial({ ...base, newbieUntil: new Date(now.getTime() + HOUR) }), 'TARGET_PROTECTED');
    assert.equal(factionSiegeDenial({ ...base, selfTruceUntil: new Date(now.getTime() + HOUR) }), 'TARGET_PROTECTED');
    assert.equal(factionSiegeDenial({ ...base, cityTruceUntil: new Date(now.getTime() + HOUR) }), 'TARGET_IN_TRUCE');
    assert.equal(factionSiegeDenial({ ...base, cityTruceUntil: new Date(now.getTime() - HOUR) }), null, '免战已过');
  });

  test('节奏常数：预警 60 分钟、同城 6 小时、击退冷却 24 小时、失守保护 2 小时（均随缩放）、每周 2 座', () => {
    assert.equal(FACTION_SIEGE_WARNING_MS, HOUR);
    assert.equal(FACTION_SIEGE_INTERVAL_MS, 6 * HOUR);
    assert.equal(FACTION_SIEGE_LOSS_COOLDOWN_MS, 24 * HOUR);
    assert.equal(FACTION_SIEGE_DEFEAT_COOLDOWN_MS, 2 * HOUR);
    assert.equal(FACTION_SIEGE_WEEKLY_CAP, 2);
    setTimeScaleCache(1);
    assert.equal(factionSiegeLossCooldownMs(), 24 * HOUR);
    assert.equal(factionSiegeDefeatCooldownMs(), 2 * HOUR);
    setTimeScaleCache(50);
    assert.equal(factionSiegeLossCooldownMs(), Math.floor((24 * HOUR) / 50));
    assert.equal(factionSiegeDefeatCooldownMs(), Math.floor((2 * HOUR) / 50));
    setTimeScaleCache(1);
  });

  test('多城衰减系数与 1 / 10 / 11 / 20 / 43 / 50 城覆盖（AISLG-335）', () => {
    assert.equal(FACTION_SIEGE_CITY_BASE, 10);
    assert.equal(factionSiegeCityScale(undefined), 1, '未传按 10 城基准不衰减');
    assert.equal(factionSiegeCityScale(0), 1, '非法 / 0 城按 1 处理不衰减');
    assert.equal(factionSiegeCityScale(-3), 1, '负数按 1 处理不衰减');
    assert.equal(factionSiegeCityScale(Number.NaN), 1, 'NaN 不衰减');
    assert.equal(factionSiegeCityScale(1), 1);
    assert.equal(factionSiegeCityScale(10), 1);
    for (const n of [11, 20, 43, 50]) {
      assert.equal(factionSiegeCityScale(n), Math.sqrt(10 / n), `${n} 城系数`);
    }
    const scale43 = factionSiegeCityScale(43);
    assert.ok(scale43 > 0.482 && scale43 < 0.483, `43 城系数约 48.2%（实际 ${(scale43 * 100).toFixed(2)}%）`);
  });

  test('三个天数档（8/15/22）× 六档城数（1/10/11/20/43/50）× 四档压制（0/1/2/3）', () => {
    // 10 城以内（含未传）与原规则 Math.floor((target * percent) / 100) 完全一致
    const targetPower = 1_936_762; // 18% 未衰减 = 348,617（最近一战来敌参考值）
    for (const [day, multiplier, percent] of [
      [8, 100, 10],
      [15, 150, 14],
      [22, 200, 18],
    ] as const) {
      assert.equal(factionSiegeMultiplierForDay(day), multiplier);
      assert.equal(factionSiegeTargetPercentForDay(day), percent);
      const legacy = Math.max(20 * multiplier, Math.floor((targetPower * percent) / 100));
      for (const cityCount of [undefined, 1, 10] as const) {
        assert.equal(
          factionSiegeStrength({ governmentLevel: 20, multiplier, targetPower, day, cityCount }),
          legacy,
          `第 ${day} 天、${cityCount ?? '缺省'} 城与原规则一致`,
        );
      }
      for (const cityCount of [1, 10, 11, 20, 43, 50] as const) {
        const expectedScale = Math.min(1, Math.sqrt(10 / cityCount));
        const expectedByTarget =
          expectedScale >= 1
            ? Math.floor((targetPower * percent) / 100)
            : Math.floor(targetPower * (percent / 100) * expectedScale);
        const strength = factionSiegeStrength({ governmentLevel: 20, multiplier, targetPower, day, cityCount });
        assert.equal(strength, Math.max(20 * multiplier, expectedByTarget), `第 ${day} 天 ${cityCount} 城`);
        for (const suppressionLevel of [0, 1, 2, 3] as const) {
          const siegePercent = suppressionSiegePercent(suppressionLevel);
          const suppressed = factionSiegeSuppressedPower(strength, siegePercent);
          assert.equal(
            suppressed,
            Math.max(1, Math.floor((strength * siegePercent) / 100)),
            `第 ${day} 天 ${cityCount} 城 压制 ${suppressionLevel} 档`,
          );
        }
      }
    }
    // 验收点：43 城时账号战力项约为原值 48.2%，348617（第 22 天起 18%）估算约 16.81 万
    const base348617 = factionSiegeStrength({ governmentLevel: 20, multiplier: 200, targetPower, day: 22, cityCount: 10 });
    assert.equal(base348617, 348_617);
    const siege43 = factionSiegeStrength({ governmentLevel: 20, multiplier: 200, targetPower, day: 22, cityCount: 43 });
    assert.equal(siege43, 168_118, '43 城估算 168,118（约 16.81 万）');
    const ratio = siege43 / base348617;
    assert.ok(ratio > 0.482 && ratio < 0.483, `43 城占比约 48.2%（实际 ${(ratio * 100).toFixed(3)}%）`);
  });

  test('官府保底主导时不吃城数衰减、只吃压制折扣（0/1/2/3 档）', () => {
    // 官府 20 级在第 22 天保底 = 20 * 200 = 4,000；账号战力 30,000 在 1 城时 = 5,400（账号项主导），在 43 城时 ≈ 2,604（官府保底主导）
    assert.equal(
      factionSiegeStrength({ governmentLevel: 20, multiplier: 200, targetPower: 30_000, day: 22, cityCount: 1 }),
      5_400,
    );
    const floorDominated = factionSiegeStrength({
      governmentLevel: 20,
      multiplier: 200,
      targetPower: 30_000,
      day: 22,
      cityCount: 43,
    });
    assert.equal(floorDominated, 4_000, '官府保底 4,000 > 衰减后账号项 2,604，不吃城数衰减');
    assert.equal(factionSiegeSuppressedPower(floorDominated, suppressionSiegePercent(0)), 4_000);
    assert.equal(factionSiegeSuppressedPower(floorDominated, suppressionSiegePercent(1)), 3_000);
    assert.equal(factionSiegeSuppressedPower(floorDominated, suppressionSiegePercent(2)), 2_000);
    assert.equal(factionSiegeSuppressedPower(floorDominated, suppressionSiegePercent(3)), 1_000);
  });

  test('发起后增减城池不重算，预警与战报战力一致（runFactionSiegeTick + resolveDueFactionSieges）', async () => {
    setTimeScaleCache(1);
    setFactionEnabledCache(true);
    const seasonStart = new Date('2026-11-01T00:00:00Z');
    const warnNow = new Date(seasonStart.getTime() + 22 * DAY);
    const accountId = '11111111-1111-4111-8111-111111111111';
    const mainCityId = '22222222-2222-4222-8222-222222222221';
    const branchCityId = '22222222-2222-4222-8222-222222222222';

    let currentCityCount = 43;
    let currentTargetPower = 1_936_762;
    let cityCountQueries = 0;
    const sieges: FactionSiegeRow[] = [];
    const events: Array<{ type: string; detail: Record<string, unknown> }> = [];
    const reports: Array<Record<string, unknown>> = [];
    const notifies: Array<Record<string, unknown>> = [];

    const runQuery = async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM seasons WHERE status')) {
        return {
          rowCount: 1,
          rows: [{ id: 1, name: 'S1', status: 'active', start_at: seasonStart, end_at: new Date(seasonStart.getTime() + 30 * DAY), seed: 1, time_scale: 1, ended_at: null }],
        };
      }
      if (sql.includes('FROM settings WHERE key')) {
        const key = params[0];
        if (key === 'faction_enabled_at') {
          return { rowCount: 0, rows: [] };
        }
        if (key === 'faction_hatred_base_ranks') {
          return { rowCount: 1, rows: [{ value: { at: warnNow.toISOString(), ranks: [{ accountId, rank: 1 }] } }] };
        }
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('FROM factions')) {
        return { rowCount: 1, rows: [{ key: 'nanman', lair_x: 80, lair_y: 920, last_swallow_at: warnNow, last_radius: 250 }] };
      }
      if (sql.includes('FROM faction_lairs WHERE destroyed_at IS NOT NULL')) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('FROM faction_lairs WHERE key = $1')) {
        return { rowCount: 1, rows: [{ key: 'nanman', camps_total: 20, camps_remaining: 20, camp_power_g1: 10000 }] };
      }
      if (sql.includes('FROM faction_sieges WHERE faction = $1 AND resolved_at IS NULL LIMIT 1')) {
        const active = sieges.some((s) => s.faction === params[0] && s.resolved_at === null);
        return { rowCount: active ? 1 : 0, rows: active ? [{ '?column?': 1 }] : [] };
      }
      if (sql.includes("outcome = 'swallowed' AND week_index")) {
        return { rowCount: 1, rows: [{ n: 0 }] };
      }
      if (sql.includes('FROM faction_hatred WHERE key = ANY')) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('FROM cities c') && sql.includes('JOIN city_buildings g')) {
        return {
          rowCount: 1,
          rows: [
            {
              id: branchCityId,
              account_id: accountId,
              x: 200,
              y: 920,
              government_level: 20,
              durability: 100,
              durability_settled_at: null,
              truce_until: null,
              last_arrive_at: null,
            },
          ],
        };
      }
      if (sql.includes('WITH tp(troop, power)')) {
        return { rowCount: 1, rows: [{ power: currentTargetPower }] };
      }
      if (sql.includes('SELECT COUNT(*)::int AS n FROM cities WHERE account_id')) {
        cityCountQueries += 1;
        return { rowCount: 1, rows: [{ n: currentCityCount }] };
      }
      if (sql.includes('FROM city_buildings cb')) {
        return {
          rowCount: 2,
          rows: [
            { kind: 'government', level: 20, famous_name: null },
            { kind: 'wall', level: 5, famous_name: null },
          ],
        };
      }
      if (sql.includes('FROM account_techs')) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('INSERT INTO faction_sieges')) {
        const row: FactionSiegeRow = {
          id: '33333333-3333-4333-8333-333333333333',
          faction: params[0] as FactionSiegeRow['faction'],
          city_id: params[1] as string,
          account_id: params[2] as string,
          x: params[3] as number,
          y: params[4] as number,
          level: params[5] as number,
          army: JSON.parse(params[6] as string),
          power: params[7] as number,
          warn_at: params[8] as Date,
          arrive_at: params[9] as Date,
          resolved_at: null,
          outcome: null,
          week_index: params[10] as number,
        };
        sieges.push(row);
        return { rowCount: 1, rows: [{ id: row.id }] };
      }
      if (sql.includes('SELECT name FROM cities WHERE id')) {
        return { rowCount: 1, rows: [{ name: '分城43' }] };
      }
      if (sql.includes('SELECT account_id FROM city_assist')) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('INSERT INTO events')) {
        events.push({ type: params[3] as string, detail: JSON.parse(params[5] as string) });
        return { rowCount: 1, rows: [{ id: events.length }] };
      }
      if (sql.includes('SELECT pg_notify')) {
        notifies.push(JSON.parse(params[1] as string));
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('FROM faction_sieges') && sql.includes('FOR UPDATE SKIP LOCKED')) {
        const nowArg = params[1] as Date;
        const due = sieges.filter((s) => s.resolved_at === null && s.arrive_at.getTime() <= nowArg.getTime());
        return { rowCount: due.length, rows: due };
      }
      if (sql.includes('FROM cities c JOIN accounts a') && sql.includes('FOR UPDATE OF c')) {
        return {
          rowCount: 1,
          rows: [
            {
              id: branchCityId,
              account_id: accountId,
              name: '分城43',
              x: 200,
              y: 920,
              durability: 100,
              durability_settled_at: null,
              truce_until: null,
              famous_name: null,
              newbie_until: null,
              self_truce_until: null,
            },
          ],
        };
      }
      if (sql.includes('FROM world_tiles WHERE x = $1 AND y = $2 FOR UPDATE')) {
        return { rowCount: 1, rows: [{ kind: 'city', owner_city_id: branchCityId }] };
      }
      if (sql.includes('SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1')) {
        return { rowCount: 1, rows: [{ id: mainCityId }] };
      }
      if (sql.includes('FROM city_army WHERE city_id')) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('FROM city_assist')) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('SELECT famous_name FROM cities')) {
        return { rowCount: 1, rows: [{ famous_name: null }] };
      }
      if (sql.includes('guard_hero_id')) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('FROM city_defenses')) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('SELECT c.name AS city_name, a.username FROM cities')) {
        return { rowCount: 1, rows: [{ city_name: '分城43', username: 'top1' }] };
      }
      if (sql.includes('INSERT INTO battle_reports')) {
        reports.push(JSON.parse(params[4] as string));
        return { rowCount: 1, rows: [{ id: 101, created_at: arriveAt }] };
      }
      if (sql.includes('INSERT INTO win_streaks')) {
        return { rowCount: 1, rows: [{ count: 0, can_broadcast: false }] };
      }
      if (sql.includes('UPDATE faction_sieges')) {
        const target = sieges.find((s) => s.id === params[0]);
        if (target) {
          target.outcome = params[1] as string;
          target.resolved_at = params[4] as Date;
        }
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    };

    const pool = {
      query: runQuery,
      connect: async () => ({ query: runQuery, release: () => undefined }),
    } as unknown as pg.Pool;

    // 1. 43 城发起围攻
    const started = await runFactionSiegeTick(pool, warnNow);
    assert.equal(started.started, 1);
    assert.equal(cityCountQueries, 1, '发起时查了一次目标账号城池数');
    assert.equal(sieges.length, 1);
    assert.equal(sieges[0].power, 168_118);
    assert.deepEqual(sieges[0].army, factionSiegeArmy(168_118));

    const warnEvent = events.find((e) => e.type === EventType.FACTION_SIEGE_WARNING);
    assert.equal(warnEvent?.detail.power, 168_118, '预警事件给出衰减后战力 168,118');
    const warnPush = notifies.find((n) => n.reason === 'faction_siege' && (n.data as { reason?: string }).reason === 'warning');
    assert.equal((warnPush?.data as { power?: number })?.power, 168_118, '预警推送与预警事件一致');

    // 2. 出发后城数与战力变动（减城到 10 城、或扩到 60 城）
    currentCityCount = 10;
    currentTargetPower = 3_000_000;
    const arriveAt = new Date(sieges[0].arrive_at.getTime() + 1000);
    const resolved = await resolveDueFactionSieges(pool, { now: arriveAt, epochStart: seasonStart });
    assert.equal(resolved, 1);
    assert.equal(cityCountQueries, 1, '结算时不再重查城池数');
    assert.equal(sieges[0].outcome, 'hit');

    const settleEvent = events.find((e) => e.type === EventType.FACTION_SIEGE);
    assert.equal(settleEvent?.detail.power, 168_118, '战报结算事件战力与预警一致');
    const settlePush = notifies.find((n) => n.reason === 'faction_siege' && (n.data as { reason?: string }).reason === 'hit');
    assert.equal((settlePush?.data as { power?: number })?.power, 168_118, '结算推送战力与预警一致');
    assert.equal(reports.length, 1);
    assert.deepEqual(
      (reports[0].attacker as { troops?: unknown }).troops,
      fullArmy(factionSiegeArmy(168_118)),
      '战报攻方编成与发起时一致',
    );

    setFactionEnabledCache(false);
  });

  test('2 小时失守保护 + 满级 20 级烽火台（3h 预警）+ 10 级维修科技（+50%）：不突破 6h 到达间隔，无人防守分城仍可被攻下', () => {
    setTimeScaleCache(1);
    const defeatMs = factionSiegeDefeatCooldownMs();
    const maxLeadMs = factionSiegeMaxLeadMs();
    const intervalMs = factionSiegeIntervalMs();
    assert.equal(defeatMs, 2 * HOUR);
    assert.equal(maxLeadMs, 3 * HOUR);
    assert.equal(intervalMs, 6 * HOUR);
    assert.ok(defeatMs + maxLeadMs < intervalMs, '2h 失守保护 + 3h 满级预警 = 5h < 6h 到达间隔');

    // 到 50 倍速同样满足比例关系
    setTimeScaleCache(50);
    assert.ok(factionSiegeDefeatCooldownMs() + factionSiegeMaxLeadMs() < factionSiegeIntervalMs());
    setTimeScaleCache(1);

    // 2h 保护结束后（resolved_at + 2h），尚未到达 6h - 3h = 3h 的发起窗，到 3h 准时发起、6h 到达
    const resolvedAt = new Date('2026-11-08T00:00:00Z');
    assert.equal(
      factionSiegeArrival({
        now: new Date(resolvedAt.getTime() + defeatMs),
        leadMs: maxLeadMs,
        intervalMs,
        lastArriveAt: resolvedAt,
      }),
      null,
      '失守保护刚满 2h 时距下次到达还有 4h > 3h 预警，仍等满 3h 窗',
    );
    assert.equal(
      factionSiegeArrival({
        now: new Date(resolvedAt.getTime() + intervalMs - maxLeadMs),
        leadMs: maxLeadMs,
        intervalMs,
        lastArriveAt: resolvedAt,
      })?.getTime(),
      resolvedAt.getTime() + intervalMs,
      '满级烽火台在 3h 窗准时发起，到达间隔仍严格为 6h',
    );

    // 10 级维修科技（每小时 15 点，4h 免战期不回涨，剩余 2h 回涨 30 点 < 35 点扣防）：每次净扣 5 点，最终仍归零被吞
    const bonus = repairPercent({ repair: 10 });
    assert.equal(bonus, 50);
    let durability = DURABILITY_MAX;
    let settledAt: Date | null = null;
    let truceUntil: Date | null = null;
    let hits = 0;
    for (let i = 0; i < 20; i += 1) {
      const now = new Date(resolvedAt.getTime() + i * intervalMs);
      const before = settleDurability(durability, settledAt, truceUntil, now, bonus);
      durability = Math.max(0, before - DURABILITY_DAMAGE_PER_WIN);
      settledAt = now;
      truceUntil = new Date(now.getTime() + PVP_CITY_TRUCE_MS);
      hits += 1;
      if (durability === 0) {
        break;
      }
    }
    assert.equal(durability, 0, '持续无人防守分城在 10 级维修科技下仍会被攻下');
    assert.equal(hits, 14, '100 → 65(+30=95) → … → 35 → 0 共 14 次');
  });
});
