// 玩家占领玩家分城的结算（v40，AISLG-124「玩家对抗（三）」）。从 plunder-tick 拆出：
// purpose='occupy' 且目标为他人分城（主城发起时已被拒）时由 resolveOccupyArrival 委托。
// 设计：
// - 守城战与掠夺同口径（城墙 + 城防科技 + 箭塔 + 守方城守 + 攻方随队武将）；
// - 打赢（守军全灭）不掠夺资源：按 settleDurability 结算回涨后扣城防伤害
//   （基础 35 + 冲车占比加成最多 +15），城防 > 0 时只降值并进入 4 小时被动免战
//   （免战期内不回涨，结束后每小时回涨 10——占一座分城至少打 3 次隔 8 小时）；
// - 城防归零且攻方名额仍有空：当场换主（transferCityOwnership）；名额没了照打、
//   只降城防值不换主（occupied=false / denial=TERRITORY_LIMIT）；城防是城自己的，
//   补刀者得城；打输：守方续占、攻方残部返程；
// - 换主事务（单函数，锁序沿用 cities → world_tiles）：建筑（含等级）与剩余资源
//   归新主人、城防回满并进入 6 小时保护；排队中的建造 / 征兵 / 该城的研究与酒馆
//   候选作废不退资源；城守卸任（武将仍归原主人）；该城野地全部变无主、驻军回
//   原主人主城；该城在外的部队改从原主人主城返程；原主人指向该城的在途运输 /
//   调兵到达时按既有失效路径原路返回；针对该城的 NPC 袭击作废；原主人失城通知、
//   新主人得城通知、全服播报一条；名城加成（famous_name）跟着城走。

import pg from 'pg';
import { EventType, type InitiatorRole, type TroopKind } from '../../common/src/protocol';
import { insertEvent } from '../../common/src/events';
import { armyPower, pvpWallDefensePercent, resolveBattle } from '../../common/src/battle';
import { combatTechBonus, defenseExtraPercent, repairPercent } from '../../common/src/tech';
import { loadTechLevels } from '../../common/src/tech-db';
import { consumeCityDefenses, loadCityDefenses } from '../../common/src/city-defense-db';
import { applyDefenseBattle, loadDefenseSetup, recordDefensePoolCasualties } from './assist-defense';
import { towerStats } from '../../common/src/building-effects';
import { loadFamousName } from '../../common/src/famous-effects-db';
import { famousTowerPercent, famousWallExtraPercent } from '../../common/src/famous-effects';
import { loadBuildingLevels } from '../../common/src/production';
import { checkOccupyNpcCity } from '../../common/src/branch-city';
import { loadBranchStandingForOccupy } from '../../common/src/branch-city-db';
import { famousTenureMs } from '../../common/src/famous-tenure';
import { loadFamousTenureState } from '../../common/src/famous-tenure-db';
import { loadFixedCityByCityId } from '../../common/src/fixed-city-db';
import { detachCityFromOwner } from './city-detach';
import {
  CITY_CONQUEST_PROTECTION_MS,
  DURABILITY_MAX,
  PVP_CITY_TRUCE_MS,
  inNewbieProtection,
  inTruce,
  siegeDamage,
  settleDurability,
} from '../../common/src/protection';
import { scaledMs } from '../../common/src/time-scale';
import { insertServerBroadcast, recordWinStreak } from '../../common/src/server-broadcast';
import { battleBonusOf, loadCityGuard } from '../../common/src/hero-db';
import { armyTotal } from '../../common/src/hero';
import type { TileRow } from '../../common/src/world-db';
import {
  completeMarchEvent,
  createReturnMarch,
  heroBattleView,
  loadMarchHeroBonus,
  markMarchArrived,
  saveBattleReport,
  settleMarchHero,
  troopsEnterCity,
  type MarchRow,
  type TileNotify,
  abortForAlly,
} from './tick-shared';
import { cannotAttack } from '../../common/src/alliance-db';
import { isLuoyangName, luoyangWindowOpen } from '../../common/src/luoyang';
import { refreshLuoyangHolder } from '../../common/src/luoyang-db';
import { recordPoolTroops } from '../../common/src/troop-pools-db';
import { captureAfterPvpBattle } from './pvp-capture';
import { recordPvpMerit } from './pvp-merit-record';
import { abortConquest, grantGuardExp, loadNaming } from './pvp-conquer-helpers';

/** 事务内统一时间源 */
async function dbNow(client: pg.PoolClient): Promise<Date> {
  const res = await client.query(`SELECT now() AS now`);
  return res.rows[0].now as Date;
}

/** 攻城到达结算：tile 为 kind='city' 且城主非本账号（plunder-tick 已判定）。
 *  目标城与守方主城已由 world-tick 的 settleConquestTargets 在地块加锁前锁定并结算生产。 */
export async function resolvePvpConquestArrival(
  client: pg.PoolClient,
  march: MarchRow,
  troops: Partial<Record<TroopKind, number>>,
  tile: TileRow,
  settled: { row: { x: number | null; y: number | null } | null },
  notifies: TileNotify[],
): Promise<void> {
  const now = await dbNow(client);
  const cityRes = await client.query(
    `SELECT c.id, c.account_id, c.truce_until, c.famous_name, a.newbie_until, a.self_truce_until,
            c.id = (SELECT id FROM cities WHERE account_id = c.account_id ORDER BY created_at, id LIMIT 1) AS is_main
     FROM cities c JOIN accounts a ON a.id = c.account_id
     WHERE c.id = $1 AND c.x = $2 AND c.y = $3`,
    [tile.owner_city_id, tile.x, tile.y],
  );
  const city = cityRes.rows[0] as
    | { id: string; account_id: string; truce_until: Date | null; famous_name: string | null; newbie_until: Date | null; self_truce_until: Date | null; is_main: boolean }
    | undefined;
  if (!city || city.account_id === march.account_id) {
    // 城已删（重置）或发起后转为本账号分城：目标失效，原路返回
    await abortConquest(client, march, troops, settled, notifies, 'target_gone', null);
    return;
  }
  // 在途期间可能对调主城；主城永不可被占领。
  if (city.is_main) {
    await abortConquest(client, march, troops, settled, notifies, 'TASK_INVALID_FOR_TARGET', null);
    return;
  }
  // v67（AISLG-182）：出发后目标才成为盟友（同一联盟）：不开战，原路返回
  if (await cannotAttack(client, march.account_id, city.account_id)) {
    await abortForAlly(client, march, troops, settled, notifies);
    return;
  }
  // v79（AISLG-200）：洛阳只在周六 21:00–23:00 可攻打；窗口关闭则扑空返程
  const luoyang = isLuoyangName(city.famous_name);
  if (luoyang && !luoyangWindowOpen(now)) {
    await abortConquest(client, march, troops, settled, notifies, 'LUOYANG_CLOSED', null);
    return;
  }
  // 锁内复核保护 / 免战（与掠夺同规则：新手保护 / 被动免战 / 主动免战）
  if (inNewbieProtection(city.newbie_until, now)) {
    await abortConquest(client, march, troops, settled, notifies, 'NEWBIE_PROTECTED', city.newbie_until);
    return;
  }
  if (luoyang && city.self_truce_until && city.self_truce_until > now) {
    await abortConquest(client, march, troops, settled, notifies, 'TARGET_IN_TRUCE', city.self_truce_until);
    return;
  }
  if (!luoyang && inTruce(city.truce_until, city.self_truce_until, now)) {
    const until = city.truce_until && city.truce_until > now ? city.truce_until : city.self_truce_until;
    await abortConquest(client, march, troops, settled, notifies, 'TARGET_IN_TRUCE', until);
    return;
  }

  // 守城战（与掠夺玩家城同口径）
  const levels = await loadBuildingLevels(client, city.id);
  // v74（AISLG-194）：城主驻军 + 协防部队合并成守方参战
  const setup = await loadDefenseSetup(client, city.id, city.account_id, (accountId) => loadTechLevels(client, accountId));
  const garrison = setup.hostArmy;
  // v62（AISLG-166）：守方名城（洛阳）城墙额外减伤、长安箭塔伤害
  const famousName = await loadFamousName(client, city.id);
  const defenderTechs = await loadTechLevels(client, city.account_id);
  const wall = pvpWallDefensePercent(levels.wall ?? 0, defenseExtraPercent(defenderTechs) + famousWallExtraPercent(famousName));
  const guard = await loadCityGuard(client, city.id);
  const garrisonTotal = Object.values(garrison).reduce((sum, n) => sum + (n ?? 0), 0);
  const guardBonus = battleBonusOf(guard, setup.hostUnits);
  const hero = await loadMarchHeroBonus(client, march, armyTotal(troops));
  const defenses = await loadCityDefenses(client, city.id);
  const result = resolveBattle(troops, setup.merged, {
    wallDefensePercent: wall,
    siege: true,
    tower: towerStats(levels.arrow_tower ?? 0, famousTowerPercent(famousName)),
    attackerHero: hero?.engine ?? null,
    defenderHero: guardBonus,
    defenderHeroScale: setup.heroScale,
    attackerTech: combatTechBonus(await loadTechLevels(client, march.account_id)),
    defenderTech: setup.defenderTech,
    defenses,
  });
  // v73（AISLG-193）：器械消耗与城防值结算在同一事务；战报由下方双方视角落库
  await consumeCityDefenses(client, city.id, result.defenseUse);

  const attackerNaming = await loadNaming(client, march.from_city_id);
  const defenderNaming = await loadNaming(client, city.id);
  const attackerName = attackerNaming ? `${attackerNaming.username} · ${attackerNaming.cityName}` : '出征部队';
  const assistNote = setup.parties.length > 0 ? ` · 协防 ${setup.parties.length} 支` : '';
  const defenderName = defenderNaming
    ? `${defenderNaming.username} 的守军（${defenderNaming.cityName}${guard ? ` · 城守 ${guard.name}` : ''}${assistNote}）`
    : `守军${assistNote}`;
  const guardView = guard ? heroBattleView(guard, setup.hostUnits) : null;
  // v74：协防拆分（守方幸存者回写）；v85（AISLG-212）：伤兵 / 俘虏入账——攻方（胜时含
  // 俘虏）进出发城；守方城主份额进本城、协防份额进派出城（共用 recordDefensePoolCasualties）
  const assistLosses = await applyDefenseBattle(client, city.id, setup, result, notifies);
  const conquestCasualties = await recordDefensePoolCasualties(client, city.id, setup, result, assistLosses, false);
  await recordPoolTroops(client, march.from_city_id, 'wounded', conquestCasualties.attacker.wounded);
  if (conquestCasualties.winner === 'attacker') {
    await recordPoolTroops(client, march.from_city_id, 'captive', conquestCasualties.captives);
  }
  const attackerReportId = await saveBattleReport(
    client, march.account_id, 'attacker', result.attackerWon, 'pvp_conquest',
    tile.x, tile.y, result, attackerName, defenderName, wall, notifies, hero?.report ?? null, guardView,
    null, null, conquestCasualties,
  );
  const defenderReportId = await saveBattleReport(
    client, city.account_id, 'defender', !result.attackerWon, 'pvp_conquest',
    tile.x, tile.y, result, attackerName, defenderName, wall, notifies, hero?.report ?? null, guardView,
    null, null, conquestCasualties,
  );
  // v74：协防方各收到一份战报（assistLosses 给出自己那部分损失）
  for (const party of assistLosses) {
    await saveBattleReport(
      client, party.accountId, 'defender', !result.attackerWon, 'pvp_conquest',
      tile.x, tile.y, result, attackerName, defenderName, wall, notifies, hero?.report ?? null, guardView, party.losses,
      null, conquestCasualties,
    );
  }
  const heroSettle = await settleMarchHero(client, march, result, notifies);
  // 守方城守经验（守不住减半；与守城战同口径）
  if (guard) {
    const gained = Math.floor(armyPower(result.attacker.losses) * (result.attackerWon ? 0.5 : 1));
    const exp = await grantGuardExp(client, city.account_id, city.id, guard.id, guard.name, gained);
    notifies.push({
      reason: 'hero_state', accountId: city.account_id,
      data: { reason: 'exp_gained', heroId: guard.id, exp },
    });
  }

  // v94（AISLG-228）：玩家打玩家的被俘判定（攻方败 → 随队名将；守城失守 → 城守名将）
  await captureAfterPvpBattle(client, {
    march, attackerWon: result.attackerWon, defenderAccountId: city.account_id,
    cityId: city.id, guardHeroId: guard?.id ?? null, notifies,
  });

  const attackerPower = armyPower(troops);
  const defenderPower = armyPower(setup.merged);
  const base = {
    troops,
    losses: result.attacker.losses,
    survivors: result.attacker.survivors,
    rounds: result.rounds,
    endReason: result.endReason,
    attackerPower,
    defenderPower,
    reportId: attackerReportId,
    target: { username: defenderNaming?.username ?? null, cityId: city.id, cityName: defenderNaming?.cityName ?? null },
    ...(heroSettle ? { heroExp: heroSettle } : {}),
  };

  if (!result.attackerWon) {
    await recordWinStreak(client, march.account_id, false, {});
    const streak = await recordWinStreak(client, city.account_id, true, {
      username: defenderNaming?.username ?? null,
      cityName: defenderNaming?.cityName ?? null,
    });
    if (streak) {
      notifies.push({ reason: 'server_broadcast', accountId: '', broadcast: streak });
    }
    await markMarchArrived(client, march.id);
    const retreating = await createReturnMarch(client, march, result.attacker.survivors, settled, march.initiator);
    await completeMarchEvent(client, march, 'battle_lost', { ...base, returning: retreating });
    notifies.push({ reason: 'march_resolved', accountId: march.account_id, marchId: march.id });
    return;
  }

  // 攻方胜利：连胜计攻方、清零守方
  const streakBroadcast = await recordWinStreak(client, march.account_id, true, {
    username: attackerNaming?.username ?? null,
    cityName: attackerNaming?.cityName ?? null,
  });
  if (streakBroadcast) {
    notifies.push({ reason: 'server_broadcast', accountId: '', broadcast: streakBroadcast });
  }
  await recordWinStreak(client, city.account_id, false, {});

  // 城防结算：先惰性回涨再扣伤害（冲车按幸存占比加成）；占领不掠夺资源
  const durabilityRow = await client.query(
    `SELECT durability, durability_settled_at, truce_until, famous_name FROM cities WHERE id = $1`,
    [city.id],
  );
  const dRow = durabilityRow.rows[0] as { durability: number | null; durability_settled_at: Date | null; truce_until: Date | null; famous_name: string | null };
  const luoyangDurability = isLuoyangName(dRow.famous_name);
  const before = luoyangDurability
    ? Math.max(0, Math.min(100, Number(dRow.durability ?? 100)))
    : settleDurability(dRow.durability, dRow.durability_settled_at, dRow.truce_until, now, repairPercent(defenderTechs));
  let survivorTotal = 0;
  let ramCount = 0;
  for (const [kind, count] of Object.entries(result.attacker.survivors)) {
    survivorTotal += count ?? 0;
    if (kind === 'siege_ram') {
      ramCount += count ?? 0;
    }
  }
  const { damage, ramBonus } = siegeDamage(ramCount, survivorTotal);
  const after = Math.max(0, before - damage);

  // 到达复核攻方名额（发起后可能经他城占领 / 失守变化）：名额没了照打、只降城防值
  const fromLevels = await loadBuildingLevels(client, march.from_city_id);
  const targetLevel = (await loadBuildingLevels(client, city.id)).government;
  // v143（AISLG-316）：固定城不走旧名城限制，也不再有分城数量上限
  const fixed = (await loadFixedCityByCityId(client, city.id)) !== null;
  const ordinary = !fixed && city.famous_name === null;
  const standing = await loadBranchStandingForOccupy(client, march.account_id, ordinary);
  // v111（AISLG-259）：目标是旧名城时另核「每账号最多 1 座」与「到期封禁 48 小时」（发起后可能已占 / 刚被封）
  const famousTenure = !fixed && city.famous_name
    ? await loadFamousTenureState(client, march.account_id, city.famous_name, now)
    : undefined;
  const denial = checkOccupyNpcCity({
    mainGovernment: standing.mainGovernment,
    fromGovernment: fromLevels.government,
    targetLevel,
    ordinaryCount: ordinary ? standing.ordinaryCount : undefined,
    famous: famousTenure,
    now,
  });
  // v129（AISLG-302）：战功榜——攻方胜利即结算；城防归零且有名额（会换主）才算夺城（+50）
  await recordPvpMerit(client, {
    attackerAccountId: march.account_id, defenderAccountId: city.account_id,
    attackerCityId: march.from_city_id, defenderCityId: city.id,
    rounds: result.rounds, captured: after <= 0 && !denial, attackerReportId, now,
  });

  if (after > 0) {
    // 只降城防值：写新值与结算时刻，城进入 4 小时被动免战（免战期内不回涨）
    // v79（AISLG-200）：洛阳没有被动免战（窗口外由开放窗口拦截）
    const truceUntil = luoyangDurability ? null : new Date(now.getTime() + scaledMs(PVP_CITY_TRUCE_MS));
    await client.query(
      `UPDATE cities SET durability = $2, durability_settled_at = $3, truce_until = $4 WHERE id = $1`,
      [city.id, after, now, truceUntil],
    );
    await markMarchArrived(client, march.id);
    const returning = await createReturnMarch(client, march, result.attacker.survivors, settled, march.initiator);
    await completeMarchEvent(client, march, 'battle_won', {
      ...base,
      occupied: false,
      ...(denial ? { denial } : {}),
      conquest: { before, damage, ramBonus, after, protectedUntil: truceUntil ? truceUntil.toISOString() : null },
      returning,
    });
    await insertEvent(client, {
      accountId: city.account_id,
      cityId: city.id,
      type: EventType.PVP_RAID,
      initiator: null,
      detail: {
        x: tile.x, y: tile.y, target: 'city',
        outcome: 'garrison_lost',
        attacker: { username: attackerNaming?.username ?? null, cityId: march.from_city_id, cityName: attackerNaming?.cityName ?? null },
        conquest: { before, damage, ramBonus, after, protectedUntil: truceUntil ? truceUntil.toISOString() : null },
        losses: result.defender.losses,
        rounds: result.rounds,
        attackerPower, defenderPower,
        reportId: defenderReportId,
      },
    });
    notifies.push({ reason: 'march_resolved', accountId: march.account_id, marchId: march.id });
    notifies.push({ reason: 'tile_changed', accountId: city.account_id, x: tile.x, y: tile.y, tileReason: 'city_durability_hit' });
    return;
  }

  // 城防归零：名额没了只降到 0（下一次可打时回涨后仍为 0 起），有名额当场换主
  await markMarchArrived(client, march.id);
  if (denial) {
    const truceUntil = luoyangDurability ? null : new Date(now.getTime() + scaledMs(PVP_CITY_TRUCE_MS));
    await client.query(
      `UPDATE cities SET durability = 0, durability_settled_at = $2, truce_until = $3 WHERE id = $1`,
      [city.id, now, truceUntil],
    );
    const returning = await createReturnMarch(client, march, result.attacker.survivors, settled, march.initiator);
    await completeMarchEvent(client, march, 'battle_won', {
      ...base,
      occupied: false,
      denial,
      conquest: { before, damage, ramBonus, after: 0, protectedUntil: truceUntil ? truceUntil.toISOString() : null },
      returning,
    });
    await insertEvent(client, {
      accountId: city.account_id,
      cityId: city.id,
      type: EventType.PVP_RAID,
      initiator: null,
      detail: {
        x: tile.x, y: tile.y, target: 'city',
        outcome: 'garrison_lost',
        attacker: { username: attackerNaming?.username ?? null, cityId: march.from_city_id, cityName: attackerNaming?.cityName ?? null },
        conquest: { before, damage, ramBonus, after: 0, protectedUntil: truceUntil ? truceUntil.toISOString() : null },
        losses: result.defender.losses,
        rounds: result.rounds,
        attackerPower, defenderPower,
        reportId: defenderReportId,
      },
    });
    notifies.push({ reason: 'march_resolved', accountId: march.account_id, marchId: march.id });
    return;
  }

  // ---- 换主 ----
  const conquest = await transferCityOwnership(client, march, city.id, result.attacker.survivors, tile, now, notifies);
  await completeMarchEvent(client, march, 'battle_won', {
    ...base,
    occupied: true,
    conquest: {
      before, damage, ramBonus, after: 0,
      durability: DURABILITY_MAX,
      protectedUntil: conquest.protectedUntil.toISOString(),
      transferred: true,
    },
  });
  notifies.push({ reason: 'march_resolved', accountId: march.account_id, marchId: march.id });
  notifies.push({ reason: 'tile_changed', accountId: march.account_id, x: tile.x, y: tile.y, tileReason: 'city_conquered' });
  notifies.push({ reason: 'tile_changed', accountId: city.account_id, x: tile.x, y: tile.y, tileReason: 'city_conquered' });
}

/** 换主事务（调用方事务内）：资产移交 + 清理 + 双方通知 + 全服播报。
 *  前置：目标城与守方主城已在地块加锁前由 settleConquestTargets 锁定。 */
async function transferCityOwnership(
  client: pg.PoolClient,
  march: MarchRow,
  cityId: string,
  survivors: Partial<Record<TroopKind, number>>,
  tile: TileRow,
  now: Date,
  notifies: TileNotify[],
): Promise<{ protectedUntil: Date }> {
  const cityRes = await client.query(
    `SELECT c.account_id, c.name, a.username FROM cities c JOIN accounts a ON a.id = c.account_id WHERE c.id = $1`,
    [cityId],
  );
  const cityRow = cityRes.rows[0] as { account_id: string; name: string; username: string };
  const prevOwnerAccountId = cityRow.account_id;
  const mainRes = await client.query(
    `SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at, id LIMIT 1`,
    [prevOwnerAccountId],
  );
  const prevOwnerMainCityId = (mainRes.rows[0] as { id: string }).id;
  const attackerNaming = await loadNaming(client, march.from_city_id);
  const attackerUsername = attackerNaming?.username ?? null;

  // 该城脱离原主人：名下野地变无主（驻军回主城）、在外部队改从主城返程、队列 / NPC 袭击 / 围攻作废
  //（v111 AISLG-259 起与名城任期届满共用同一函数 city-detach.ts）
  await detachCityFromOwner(client, {
    cityId,
    mainCityId: prevOwnerMainCityId,
    prevOwnerAccountId,
    cityName: cityRow.name,
    x: tile.x,
    y: tile.y,
    cause: 'conquest',
    attackerUsername,
    keepMarchId: march.id,
    notifies,
  });

  // 城行：换主 + 城守卸任（武将仍归原主人）+ 城防回满 + 6 小时保护；建筑 / 资源 / 名城名保留
  // v111（AISLG-259）：名城易主后任期重新从 7 天算（提醒阶段归 0），原主人不受到期封禁限制
  const protectedUntil = new Date(now.getTime() + scaledMs(CITY_CONQUEST_PROTECTION_MS));
  await client.query(
    `UPDATE cities SET account_id = $2, guard_hero_id = NULL, durability = $3, durability_settled_at = $4,
            created_at = GREATEST(clock_timestamp(), (SELECT max(created_at) FROM cities WHERE account_id = $2) + interval '1 millisecond'),
            truce_until = $5, settled_at = $6, mutiny_next_at = NULL, starve_warned_at = NULL,
            famous_expires_at = CASE WHEN famous_name IS NULL THEN NULL ELSE $7::timestamptz END,
            famous_warn_stage = 0
     WHERE id = $1`,
    [cityId, march.account_id, DURABILITY_MAX, now, protectedUntil, now, new Date(now.getTime() + famousTenureMs())],
  );
  // 攻方幸存部队进城驻守
  await troopsEnterCity(client, cityId, survivors);
  // v79（AISLG-200）：洛阳易主后刷新洛阳之主联盟缓存（旧政令立即失效）
  await refreshLuoyangHolder(client);
  // v74（AISLG-194）：占领要求守方全灭，协防部队已在守城战里随城覆灭（assist_returned cause=wiped），这里无需再遣返

  // 原主人失城 / 新主人得城 + 全服播报（必达）
  await insertEvent(client, {
    accountId: prevOwnerAccountId,
    cityId: prevOwnerMainCityId,
    type: EventType.CITY_CONQUERED,
    initiator: null,
    detail: {
      outcome: 'lost',
      cityId, cityName: cityRow.name, x: tile.x, y: tile.y,
      attacker: { username: attackerUsername },
    },
  });
  await insertEvent(client, {
    accountId: march.account_id,
    cityId,
    type: EventType.CITY_CONQUERED,
    initiator: march.initiator as InitiatorRole,
    detail: {
      outcome: 'gained',
      cityId, cityName: cityRow.name, x: tile.x, y: tile.y,
      from: { username: cityRow.username },
      protectedUntil: protectedUntil.toISOString(),
      durability: DURABILITY_MAX,
    },
  });
  const broadcast = await insertServerBroadcast(client, 'city_conquered', {
    username: attackerUsername,
    cityName: cityRow.name,
    from: cityRow.username,
    x: tile.x,
    y: tile.y,
  }, { force: true });
  if (broadcast) {
    notifies.push({ reason: 'server_broadcast', accountId: '', broadcast });
  }
  return { protectedUntil };
}
