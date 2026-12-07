// 攻破老巢的纯规则（v101，AISLG-241；v106，AISLG-247 改为 20 营由弱到强；v121，AISLG-273 整体调弱）：
// 20 营、两个锚点与营序号的战力公式、编成比例、歼灭奖励 / 声望、灭亡榜单（黄巾之乱同名次的 3 倍）、
// 72 小时恢复（v130 AISLG-296 由 24 小时放宽）、每天刷新后的残血比例。
// 事务流程见 faction-lair-flow.test.ts（需 TEST_DATABASE_URL）。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  FACTION_LAIR_G1_PERCENT,
  FACTION_LAIR_G20_PERCENT,
  FACTION_LAIR_CAMPS,
  FACTION_LAIR_DESTROY_TIERS,
  FACTION_LAIR_MIN_CAMP_POWER,
  FACTION_LAIR_R20_RANK,
  FACTION_LAIR_R3_RANK,
  FACTION_LAIR_RECOVER_MS,
  FACTION_LAIR_WALL_PERCENT,
  factionLairAnchorPower,
  factionLairCampNo,
  factionLairCampPowerAt,
  factionLairCurrentCampPower,
  factionLairDestroyReward,
  factionLairGarrison,
  factionLairRecoveredCamps,
  factionLairRecoverMs,
  factionLairRemainingPercent,
  factionLairScoutGarrison,
  factionLairKillReward,
  rescaledLairRemaining,
} from '../common/src/faction-lair';
import { factionSiegeArmy } from '../common/src/faction-siege';
import { YT_REWARD_TIERS } from '../common/src/yellow-turban';
import { armyPower } from '../common/src/battle';
import { setTimeScaleCache } from '../common/src/time-scale';

describe('攻破老巢的纯规则（无需数据库）', () => {
  test('老巢共 20 营，城墙减伤 50%，每营战力下限 3,000，锚点排名第 20 / 第 3 名，系数 0.30 / 0.25', () => {
    assert.equal(FACTION_LAIR_CAMPS, 20);
    assert.equal(FACTION_LAIR_WALL_PERCENT, 50, '城墙减伤保持不变（模拟显示卡人的是锚点，不是城墙）');
    assert.equal(FACTION_LAIR_MIN_CAMP_POWER, 3_000);
    assert.equal(FACTION_LAIR_R20_RANK, 20);
    assert.equal(FACTION_LAIR_R3_RANK, 3);
    assert.equal(FACTION_LAIR_G1_PERCENT, 30);
    assert.equal(FACTION_LAIR_G20_PERCENT, 25);
  });

  test('两个锚点：G1 = max(3,000, R20 × 0.30)、G20 = max(G1, R3 × 0.25)', () => {
    // 需求验收：线上快照 R20 = 15,550、R3 = 451,194 → G1 = 4,665、G20 = 112,799
    const anchors = factionLairAnchorPower(15_550, 451_194);
    assert.equal(anchors.g1, 4_665);
    assert.equal(anchors.g20, 112_799);
    // 结果四舍五入到整数：15,550 × 0.30 = 4,665；451,194 × 0.25 = 112,798.5 → 112,799（向下取整会差 1）
    assert.deepEqual(factionLairAnchorPower(100_000, 200_000), { g1: 30_000, g20: 50_000 });
    // 全服无兵：两个锚点都是下限 3,000
    assert.deepEqual(factionLairAnchorPower(0, 0), { g1: 3_000, g20: 3_000 });
    assert.deepEqual(factionLairAnchorPower(Number.NaN, Number.NaN), { g1: 3_000, g20: 3_000 });
    // R3 < R20（榜单异常 / 只有一两个人有兵）：G20 不低于 G1，不会出现后一营比前一营弱
    assert.deepEqual(factionLairAnchorPower(50_000, 10_000), { g1: 15_000, g20: 15_000 });
    // 低于下限的小榜单：都是 3,000（乘法取整后也不低于下限）
    assert.deepEqual(factionLairAnchorPower(1_000, 2_000), { g1: 3_000, g20: 3_000 });
  });

  test('第 k 营战力 Gk = G1 × (G20 ÷ G1)^((k−1) ÷ 19)，向下取整，第 1 营最弱、第 20 营最强', () => {
    const { g1, g20 } = factionLairAnchorPower(15_550, 451_194);
    assert.equal(factionLairCampPowerAt(g1, g20, 1), 4_665, '第 1 营 = G1');
    assert.equal(factionLairCampPowerAt(g1, g20, 20), 112_799, '第 20 营 = G20');
    // 需求给的新各营战力：3 营 6,523；5 营 9,122；10 营 21,094；15 营 48,779
    assert.equal(factionLairCampPowerAt(g1, g20, 3), 6_523);
    assert.equal(factionLairCampPowerAt(g1, g20, 5), 9_122);
    assert.equal(factionLairCampPowerAt(g1, g20, 10), 21_094);
    assert.equal(factionLairCampPowerAt(g1, g20, 15), 48_779);
    // 单调递增、20 营各不相同（锚点拉开时）
    const powers = Array.from({ length: FACTION_LAIR_CAMPS }, (_, index) => factionLairCampPowerAt(g1, g20, index + 1));
    for (let index = 1; index < powers.length; index += 1) {
      assert.ok(powers[index] > powers[index - 1], `第 ${index + 1} 营应比第 ${index} 营强`);
    }
    // 两个锚点相同时（开季 / 旧库回填）：20 营同一强度，等于下限
    for (let campNo = 1; campNo <= FACTION_LAIR_CAMPS; campNo += 1) {
      assert.equal(factionLairCampPowerAt(3_000, 3_000, campNo), 3_000);
    }
    // 营序号越界按 1 / 20 夹住；G20 < G1 时按 G1 兜底
    assert.equal(factionLairCampPowerAt(g1, g20, 0), g1);
    assert.equal(factionLairCampPowerAt(g1, g20, 99), g20);
    assert.equal(factionLairCampPowerAt(120_000, 30_000, 20), 120_000);
  });

  test('当前营战力按剩余营数取 Gk：20 营全在是第 1 营，只剩 1 营是第 20 营', () => {
    const row = (campsRemaining: number) => ({
      camps_total: 20,
      camps_remaining: campsRemaining,
      camp_power_g1: 4_665,
      camp_power_g20: 112_799,
    });
    assert.equal(factionLairCurrentCampPower(row(20)), 4_665);
    assert.equal(factionLairCurrentCampPower(row(19)), 5_516);
    assert.equal(factionLairCurrentCampPower(row(1)), 112_799);
    assert.equal(factionLairCampNo(20, 19), 2);
  });

  test('编成按 义兵 100 : 刀盾 30 : 弓箭 40 : 轻骑 12 缩放（与势力围城军同一比例）', () => {
    const power = 250_000;
    const army = factionLairGarrison(power);
    assert.deepEqual(army, factionSiegeArmy(power));
    const militia = army.militia as number;
    assert.ok(militia > 0);
    assert.equal(army.swordsman, Math.max(1, Math.round((30 * power) / armyPower({ militia: 100, swordsman: 30, archer: 40, cavalry: 12 }))));
    // 不带冲车 / 运输 / 斥候
    for (const kind of ['siege_ram', 'porter', 'scout'] as const) {
      assert.equal(army[kind], undefined, kind);
    }
  });

  test('歼灭奖励：每 1 点守军战力金币 4、木粮石铁各 20（AISLG-273 翻倍；打输也按歼灭数发）', () => {
    const reward = factionLairKillReward(1234);
    assert.deepEqual(reward, { gold: 4936, wood: 24680, food: 24680, stone: 24680, iron: 24680 });
    // 1 点战力：金币 4、四种资源各 20
    assert.deepEqual(factionLairKillReward(1), { gold: 4, wood: 20, food: 20, stone: 20, iron: 20 });
    assert.deepEqual(factionLairKillReward(0), { gold: 0, wood: 0, food: 0, stone: 0, iron: 0 });
  });

  test('灭亡榜单 = 黄巾之乱同名次的 3 倍（第 1 / 2~3 / 4~10 / 其余参与者）', () => {
    const yt = (rank: number): (typeof YT_REWARD_TIERS)[number] =>
      YT_REWARD_TIERS.find((tier) => rank <= tier.maxRank) as (typeof YT_REWARD_TIERS)[number];
    for (const rank of [1, 2, 3, 4, 10, 11, 250]) {
      const lair = factionLairDestroyReward(rank).reward;
      const base = yt(rank).reward;
      assert.equal(lair.gold, base.gold * 3, `rank ${rank} gold`);
      for (const key of ['wood', 'food', 'stone', 'iron'] as const) {
        assert.equal(lair[key], base[key] * 3, `rank ${rank} ${key}`);
      }
    }
    // 需求表的数值：第 1 名 18,000 + 各 90,000；2~3 名 12,000 + 各 60,000；4~10 名 7,500 + 各 36,000；其余 2,400 + 各 9,000
    assert.deepEqual(factionLairDestroyReward(1).reward, { gold: 18000, wood: 90000, food: 90000, stone: 90000, iron: 90000 });
    assert.deepEqual(factionLairDestroyReward(2).reward, { gold: 12000, wood: 60000, food: 60000, stone: 60000, iron: 60000 });
    assert.deepEqual(factionLairDestroyReward(10).reward, { gold: 7500, wood: 36000, food: 36000, stone: 36000, iron: 36000 });
    assert.deepEqual(factionLairDestroyReward(11).reward, { gold: 2400, wood: 9000, food: 9000, stone: 9000, iron: 9000 });
    assert.equal(FACTION_LAIR_DESTROY_TIERS.length, 4);
  });

  test('当前营剩余百分比与营号：20 营全在打第 1 营，只剩 1 营打第 20 营', () => {
    const power = 100_000;
    const full = factionLairGarrison(power);
    assert.equal(factionLairRemainingPercent(null, power), 100);
    assert.equal(factionLairRemainingPercent(full, power), 100);
    const half = Object.fromEntries(Object.entries(full).map(([kind, count]) => [kind, Math.floor((count as number) / 2)]));
    const percent = factionLairRemainingPercent(half, power);
    assert.ok(percent > 45 && percent < 55, `half = ${percent}`);
    assert.equal(factionLairCampNo(20, 20), 1);
    assert.equal(factionLairCampNo(20, 19), 2);
    assert.equal(factionLairCampNo(20, 1), 20);
  });

  test('侦察老巢看到的是当前营守军：满营给当前营的满编、打输给残血、废墟给空编队', () => {
    const lair = (campsRemaining: number, remaining: Record<string, number> | null, destroyed: Date | null = null) => ({
      camps_total: 20,
      camps_remaining: campsRemaining,
      remaining,
      camp_power_g1: 4_665,
      camp_power_g20: 112_799,
      destroyed_at: destroyed,
    });
    // 20 营全在 → 第 1 营（最弱）；只剩 1 营 → 第 20 营（最强）
    assert.deepEqual(factionLairScoutGarrison(lair(20, null)), factionLairGarrison(4_665));
    assert.deepEqual(factionLairScoutGarrison(lair(1, null)), factionLairGarrison(112_799));
    const half = { militia: 10 };
    assert.deepEqual(factionLairScoutGarrison(lair(20, half)), half);
    assert.deepEqual(factionLairScoutGarrison(lair(20, half, new Date())), {});
    assert.deepEqual(factionLairScoutGarrison(null), {});
  });

  test('72 小时没人进攻恢复 1 营（71 小时不恢复）：从最后一次战斗算起，从没打过不恢复，最多回到 20 营', () => {
    const now = new Date('2026-11-20T00:00:00Z');
    const hour = 60 * 60 * 1000;
    const idle = (hours: number): Date => new Date(now.getTime() - hours * hour);
    // 从没被打过：不恢复
    assert.equal(factionLairRecoveredCamps({ campsRemaining: 15, campsTotal: 20, lastBattleAt: null, now, recoverMs: FACTION_LAIR_RECOVER_MS }), 0);
    // 基准时长为 72 小时（v130，AISLG-296 由 24 小时放宽）
    assert.equal(FACTION_LAIR_RECOVER_MS, 72 * hour);
    // 71 小时：还差一点，不恢复
    assert.equal(factionLairRecoveredCamps({ campsRemaining: 15, campsTotal: 20, lastBattleAt: idle(71), now, recoverMs: FACTION_LAIR_RECOVER_MS }), 0);
    // 满 72 小时：恢复 1 营
    assert.equal(factionLairRecoveredCamps({ campsRemaining: 15, campsTotal: 20, lastBattleAt: idle(72), now, recoverMs: FACTION_LAIR_RECOVER_MS }), 1);
    // 144 小时：恢复 2 营；但不超过总数
    assert.equal(factionLairRecoveredCamps({ campsRemaining: 3, campsTotal: 20, lastBattleAt: idle(144), now, recoverMs: FACTION_LAIR_RECOVER_MS }), 2);
    assert.equal(factionLairRecoveredCamps({ campsRemaining: 19, campsTotal: 20, lastBattleAt: idle(1440), now, recoverMs: FACTION_LAIR_RECOVER_MS }), 1);
    // 已满营：不恢复
    assert.equal(factionLairRecoveredCamps({ campsRemaining: 20, campsTotal: 20, lastBattleAt: idle(720), now, recoverMs: FACTION_LAIR_RECOVER_MS }), 0);
    // 按时间缩放后的口径：倍速 2 时基准 72 小时 = 实时 36 小时（默认 recoverMs 走 factionLairRecoverMs）
    setTimeScaleCache(2);
    try {
      const scaled = factionLairRecoverMs();
      assert.equal(scaled, 36 * hour);
      assert.equal(factionLairRecoveredCamps({ campsRemaining: 15, campsTotal: 20, lastBattleAt: idle(35), now }), 0);
      assert.equal(factionLairRecoveredCamps({ campsRemaining: 15, campsTotal: 20, lastBattleAt: idle(36), now }), 1);
    } finally {
      setTimeScaleCache(1);
    }
  });

  test('每天刷新后当前营保留残血比例（按新满编战力缩放），残血极小也至少留 1 人', () => {
    const oldPower = 100_000;
    const newPower = 200_000;
    const fullOld = factionLairGarrison(oldPower);
    const half = Object.fromEntries(Object.entries(fullOld).map(([kind, count]) => [kind, Math.floor((count as number) / 2)]));
    const scaled = rescaledLairRemaining(half, oldPower, newPower) as Record<string, number>;
    const ratio = armyPower(scaled) / armyPower(factionLairGarrison(newPower));
    assert.ok(ratio > 0.45 && ratio < 0.55, `ratio = ${ratio}`);
    // 满营仍是满营
    assert.equal(rescaledLairRemaining(null, oldPower, newPower), null);
    // 只剩 1 名义兵：缩放到新战力后至少保留 1 名
    const last = rescaledLairRemaining({ militia: 1 }, oldPower, newPower) as Record<string, number>;
    assert.ok(armyPower(last) > 0);
  });
});
