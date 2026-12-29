// 势力围攻分城的定时器（AISLG-240，v100）：
// - 发起：每家势力在本季满 7 天后、同一时间最多围 1 座城。目标选择（v116，AISLG-264）：先按仇恨挑
//   （仇恨 > 0 的账号排在前面，不要求在势力范围内，见 faction-hatred-db.ts），没有仇恨候选时回落到
//   「范围内离老巢最近的玩家分城」（主城 / 名城 / 保护中 / 免战中的不入池）；同一账号同一时间只被 1 家围。
//   每次提前 60 分钟（× 烽火台加成）发预警；
// - 围城军强度（v116；AISLG-335 超过 10 城按城数平方根衰减账号战力项）：
//   max（官府等级 × 倍率，floor(目标账号当前战力 × k × min(1, sqrt(10 / 城数)))），再乘压制档比例；
// - 每周上限：第 8、15、22 天起算的一周里，每家最多吞下 2 座玩家分城（v107 / AISLG-249：老巢被打掉 15 营
//   以上的 3 档降为 1 座）；
// - 到达结算不在这里：见 faction-siege-battle.ts（守城战 + 城防值 + 吞城）。
// 参照 faction-tick / npc-raid-timer 的链式 setTimeout + season-busy：换季进行中不发起（世界即将清空）。
// faction_enabled 关闭时整个模块不动作，行为与上线前完全一致。

import { checkoutSettlement } from './settlement-client';
import pg from 'pg';
import { EventType } from '../../common/src/protocol';
import { beaconLeadMultiplier, warningIntel } from '../../common/src/building-effects';
import { factionBannerOf, factionDayAt, factionRadiusAt, factionDefOf, type FactionDef } from '../../common/src/faction';
import { getFactionEnabled } from '../../common/src/faction-config';
import { loadFactionRows } from '../../common/src/faction-db';
import { loadFactionEpochStart } from '../../common/src/faction-start';
import { FACTION_LAIR_CAMPS, FACTION_LAIR_MIN_CAMP_POWER } from '../../common/src/faction-lair';
import { destroyedFactionKeys, loadFactionLairRow } from '../../common/src/faction-lair-db';
import {
  factionSiegeArmy,
  factionSiegeArrival,
  factionSiegeDefeatCooldownMs,
  factionSiegeIntervalMs,
  factionSiegeLossCooldownMs,
  factionSiegeMaxLeadMs,
  factionSiegeMultiplierForDay,
  factionSiegeStrength,
  factionSiegeSuppressedPower,
  factionSiegeWarningMs,
  factionSiegeWeekOf,
  factionSiegeWeeklyCap,
} from '../../common/src/faction-siege';
import { suppressionLevel, suppressionSiegePercent } from '../../common/src/faction-suppression';
import { countWeekSwallows, hasActiveSiege, insertSiege } from '../../common/src/faction-siege-db';
import { pickSiegeTarget, type SiegeCandidate } from '../../common/src/faction-siege-target-db';
import { pickHatredSiegeTarget } from '../../common/src/faction-hatred-db';
import { accountServerPower } from '../../common/src/faction-lair-rank-db';
import { insertEvent } from '../../common/src/events';
import { loadBuildingLevels } from '../../common/src/production';
import { repairPercent } from '../../common/src/tech';
import { loadTechLevels } from '../../common/src/tech-db';
import { settleDurability } from '../../common/src/protection';
import { getCurrentSeason } from '../../common/src/season-db';
import { NOTIFY_CHANNEL } from '../../common/src/db';
import { isSeasonResetting, trackWorkerJob } from './season-busy';
import { resolveDueFactionSieges } from './faction-siege-battle';

export interface FactionSiegeTickResult {
  /** 本次发起的围攻数 */
  started: number;
  /** 本次结算（含作废）的围攻数 */
  resolved: number;
}

/** 一家当前的围攻决策（导出便于测试直接断言，不发起了就返回 null） */
export interface SiegeStartPlan {
  def: FactionDef;
  radius: number;
  multiplier: number;
  weekIndex: number;
  swallows: number;
  /** 这家当前的压制档（v107，AISLG-249：由剩余营数现算，决定每周上限与围城军战力） */
  suppressionLevel: number;
  /** 势力第几天（v116，AISLG-264：决定围城军强度的「目标战力 × k」里的 k） */
  day: number;
  /** 老巢第 1 营当前战力（v116：基础仇恨的基准；没有老巢行按下限 3,000） */
  g1: number;
}

/** 是否现在该给这家发起围攻（不含目标是否存在）：满 7 天、没在围、本周没吞满 */
export async function planSiegeStart(
  q: pg.Pool | pg.PoolClient,
  args: { def: FactionDef; day: number; radius: number; weekIndex: number | null },
): Promise<SiegeStartPlan | null> {
  if (args.weekIndex === null) {
    return null;
  }
  const multiplier = factionSiegeMultiplierForDay(args.day);
  if (multiplier <= 0) {
    return null;
  }
  if (await hasActiveSiege(q, args.def.key)) {
    return null;
  }
  // v107（AISLG-249）：压制档由老巢的剩余营数现算（没有老巢行按满营 = 0 档），3 档每周上限降为 1 座
  const lair = await loadFactionLairRow(q, args.def.key);
  const level = lair ? suppressionLevel(lair.camps_total || FACTION_LAIR_CAMPS, lair.camps_remaining) : 0;
  const swallows = await countWeekSwallows(q, args.def.key, args.weekIndex);
  if (swallows >= factionSiegeWeeklyCap(level)) {
    return null;
  }
  return {
    def: args.def,
    radius: args.radius,
    multiplier,
    weekIndex: args.weekIndex,
    swallows,
    suppressionLevel: level,
    day: args.day,
    // v116（AISLG-264）：基础仇恨的基准是老巢第 1 营的战力（没有老巢行时按下限算，仍有仇恨可选）
    g1: lair ? lair.camp_power_g1 : FACTION_LAIR_MIN_CAMP_POWER,
  };
}

/**
 * 一次完整的围攻 tick：先结算到期的，再给每家到点的势力发起一次（每条路线各自事务）。
 * now 可注入（测试直接调，不必等真实钟点）。
 */
export async function runFactionSiegeTick(pool: pg.Pool, now: Date = new Date()): Promise<FactionSiegeTickResult> {
  const result: FactionSiegeTickResult = { started: 0, resolved: 0 };
  // 开关关闭时与上线前完全一致：不围城、不结算、不读任何势力数据
  if (!getFactionEnabled()) {
    return result;
  }
  const season = await getCurrentSeason(pool);
  if (!season) {
    return result;
  }
  // v102（AISLG-243）：天数 / 半径 / 围攻起算日与周界都从「势力起点」算（max(本季开始时间, 势力启用时间)），
  // 当季启用时从启用当天算第 1 天：满 7 天才开始围攻、之后每周 +50 格
  const epochStart = await loadFactionEpochStart(pool, season.startAt);
  const day = factionDayAt(epochStart, now);
  const radius = factionRadiusAt(epochStart, now);
  const week = factionSiegeWeekOf(epochStart, now);

  result.resolved = await resolveDueFactionSieges(pool, { now, epochStart });
  if (!week) {
    return result;
  }
  const rows = await loadFactionRows(pool);
  // v101（AISLG-241）：本季已灭亡的势力不再发起围攻（在途的已在灭亡时作废）
  const destroyed = await destroyedFactionKeys(pool);
  for (const row of rows) {
    if (destroyed.has(row.key)) {
      continue;
    }
    const def = factionDefOf(row.key);
    if (!def) {
      // 数据库里的脏势力标识按「没有这家」处理：不当旗号、不围攻（AISLG-241 的灭亡逻辑另说）
      continue;
    }
    const plan = await planSiegeStart(pool, { def, day, radius, weekIndex: week.index });
    if (!plan) {
      continue;
    }
    const started = await startOneSiege(pool, plan, now, season.startAt);
    if (started) {
      result.started += 1;
    }
  }
  return result;
}

/** 给一家发起一次围攻（选目标 → 落库 → 预警事件与推送）；没目标返回 false */
async function startOneSiege(pool: pg.Pool, plan: SiegeStartPlan, now: Date, seasonStart: Date): Promise<boolean> {
  const settlement = await checkoutSettlement(pool, 'siege_start');
  const client = settlement.client;
  try {
    await client.query('BEGIN');
    // v116（AISLG-264）选目标有两条路：先按仇恨挑（不要求在势力范围内），
    // 没有仇恨候选（没人有仇恨）时才回落到范围内离老巢最近的分城（v100 现状）
    const hatred = await pickHatredSiegeTarget(client, {
      faction: plan.def.key,
      lair: plan.def.lair,
      g1: plan.g1,
      intervalMs: factionSiegeIntervalMs(),
      maxLeadMs: factionSiegeMaxLeadMs(),
      lossCooldownMs: factionSiegeLossCooldownMs(),
      defeatCooldownMs: factionSiegeDefeatCooldownMs(),
      now,
      seasonStart,
    });
    const target: SiegeCandidate | null =
      hatred?.candidate ??
      (await pickSiegeTarget(client, {
        faction: plan.def.key,
        lair: plan.def.lair,
        radius: plan.radius,
        // 同城两次到达至少隔 6 小时；守方守住后 24 小时、失守（hit / swallowed）后 2 小时全账号跨势力不发起
        intervalMs: factionSiegeIntervalMs(),
        maxLeadMs: factionSiegeMaxLeadMs(),
        lossCooldownMs: factionSiegeLossCooldownMs(),
        defeatCooldownMs: factionSiegeDefeatCooldownMs(),
        now,
      }));
    if (!target) {
      await settlement.commit();
      return false;
    }
    const byHatred = !!hatred;
    // v116（AISLG-264）围城军强度 = max（官府等级 × 周倍率，账号战力项），
    // AISLG-335 起账号战力项超过 10 城按 sqrt(10 / 持城总数) 衰减；
    // v107（AISLG-249）再乘压制档比例，向下取整、不低于 1。
    // 发起这一刻定，已出发的围城军不受之后增减城池或升 / 降档影响（预警 / 战报里的 power 就是这个实际值）
    const targetPower = await accountServerPower(client, target.accountId);
    const cityCountRes = await client.query(`SELECT COUNT(*)::int AS n FROM cities WHERE account_id = $1`, [
      target.accountId,
    ]);
    const cityCount = (cityCountRes.rows[0] as { n: number } | undefined)?.n ?? 1;
    const power = factionSiegeSuppressedPower(
      factionSiegeStrength({
        governmentLevel: target.governmentLevel,
        multiplier: plan.multiplier,
        targetPower,
        day: plan.day,
        cityCount,
      }),
      suppressionSiegePercent(plan.suppressionLevel),
    );
    const army = factionSiegeArmy(power);
    // 预警提前量 = 60 分钟（随缩放）× 烽火台加成；敌情详细度也按烽火台等级分档（与来袭预警同一套）
    const beacon = (await loadBuildingLevels(client, target.cityId)).beacon;
    const leadMs = Math.max(1000, Math.round(factionSiegeWarningMs() * beaconLeadMultiplier(beacon)));
    const arriveAt = factionSiegeArrival({
      now,
      leadMs,
      intervalMs: factionSiegeIntervalMs(),
      lastArriveAt: target.lastArriveAt,
    });
    // 还没到这座城的发起时刻，或到达时还在被动免战：这一轮先不发起，下个 tick 再看
    if (!arriveAt || (target.truceUntil && target.truceUntil.getTime() > arriveAt.getTime())) {
      await settlement.commit();
      return false;
    }
    // 预警里给「当前城防值」：按惰性回涨口径算到预警时刻（免战期内不回涨、维修科技加成照吃）
    const techs = await loadTechLevels(client, target.accountId);
    const durability = settleDurability(
      target.durability,
      target.durabilitySettledAt,
      target.truceUntil,
      now,
      repairPercent(techs),
    );
    const siegeId = await insertSiege(client, {
      faction: plan.def.key,
      cityId: target.cityId,
      accountId: target.accountId,
      x: target.x,
      y: target.y,
      level: target.governmentLevel,
      army,
      power,
      warnAt: now,
      arriveAt,
      weekIndex: plan.weekIndex,
    });
    const cityRes = await client.query(`SELECT name FROM cities WHERE id = $1`, [target.cityId]);
    const cityName = (cityRes.rows[0] as { name: string } | undefined)?.name ?? null;
    const detail = {
      siegeId,
      faction: factionBannerOf(plan.def.key),
      cityId: target.cityId,
      cityName,
      x: target.x,
      y: target.y,
      level: target.governmentLevel,
      power,
      durability,
      beaconLevel: beacon,
      ...warningIntel(army, beacon),
      arriveAt: arriveAt.toISOString(),
      // v116（AISLG-264）：这次围攻是否由仇恨选中，方便玩家 / Agent 判断（false = 回落为范围内最近）
      byHatred,
    };
    const recipients = await insertWarningEvents(client, target.cityId, target.accountId, detail);
    await settlement.commit();
    for (const accountId of recipients) {
      const payload = { reason: 'faction_siege', accountId, data: { reason: 'warning', ...detail } };
      await client.query('SELECT pg_notify($1, $2)', [NOTIFY_CHANNEL, JSON.stringify(payload)]);
    }
    return true;
  } catch (err) {
    await settlement.failed(err);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 预警事件：被围城的主人 + 城里驻扎的协防方（v74 口径：协防方同样收到来袭预警）。
 * 返回全部收件账号（推送按它逐个发）。
 */
async function insertWarningEvents(
  client: pg.PoolClient,
  cityId: string,
  accountId: string,
  detail: Record<string, unknown>,
): Promise<string[]> {
  await insertEvent(client, {
    accountId,
    cityId,
    type: EventType.FACTION_SIEGE_WARNING,
    initiator: null,
    detail,
  });
  const assistRes = await client.query(
    `SELECT account_id FROM city_assist WHERE city_id = $1 AND account_id <> $2`,
    [cityId, accountId],
  );
  const recipients = [accountId];
  for (const assist of assistRes.rows as Array<{ account_id: string }>) {
    recipients.push(assist.account_id);
    await insertEvent(client, {
      accountId: assist.account_id,
      cityId,
      type: EventType.FACTION_SIEGE_WARNING,
      initiator: null,
      detail,
    });
  }
  return recipients;
}

/** 两次检查之间的最长间隔（真实时间毫秒）：围攻节奏是小时级，盯太紧没意义 */
const MAX_CHECK_MS = 60_000;
const MIN_CHECK_MS = 5_000;

/** 下一次该检查的时刻隔多久（毫秒）：按同城最小间隔的四分之一估，钳到 5 秒 ~ 60 秒 */
function checkDelayMs(): number {
  return Math.min(MAX_CHECK_MS, Math.max(MIN_CHECK_MS, Math.floor(factionSiegeIntervalMs() / 4)));
}

/** 启动围攻定时器；返回停止函数（进程退出时调用） */
export function startFactionSiegeTimer(pool: pg.Pool): () => void {
  let timer: NodeJS.Timeout | null = null;
  const schedule = (): void => {
    timer = setTimeout(() => {
      // 换季进行中不发起围攻（世界即将清空），顺延再试
      if (isSeasonResetting()) {
        schedule();
        return;
      }
      void trackWorkerJob(
        runFactionSiegeTick(pool)
          .then((tick) => {
            if (tick.started > 0 || tick.resolved > 0) {
              console.log(`faction siege: started ${tick.started}, resolved ${tick.resolved}`);
            }
          })
          .catch((err) => {
            console.error('worker faction siege tick failed:', err instanceof Error ? err.message : err);
          })
          .finally(schedule),
      );
    }, checkDelayMs());
  };
  schedule();
  return () => {
    if (timer !== null) {
      clearTimeout(timer);
    }
  };
}
