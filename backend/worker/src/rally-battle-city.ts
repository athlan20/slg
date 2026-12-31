// 联盟集结到达他人分城的战斗与结算（v167，AISLG-348）：
// - 锁内复核目标状态（仍在、非主城、非盟友、非新手保护/免战、洛阳窗口）；失效则全员 aborted 原路返程；
// - 攻方合并为单场战斗（各方科技加权、发起人带将为主将、冲车按合并总兵力/总人口计算破墙与城防伤害）；
// - 守方沿用 city_assist 合并参战模型（城墙 + 城防科技 + 箭塔 + 城守 + 器械 + 协防）；
// - 掠夺任务：按幸存负重总和从 pvpPlunderPool 装填，再按各队幸存负重比例分摊随残部返程；
// - 占领任务：未换主时扣城防、分档免战、带走 50% 阶段性掠夺按负重比例分摊返程；归零且发起人有资格则易主给 creator_id（发起人幸存进城、其余返程）。

import type pg from 'pg';
import { EventType, type InitiatorRole, type TroopKind } from '../../common/src/protocol';
import { insertEvent } from '../../common/src/events';
import { armyPower, pvpWallDefensePercent, resolveBattle } from '../../common/src/battle';
import { defenseExtraPercent, repairPercent } from '../../common/src/tech';
import { loadTechLevels } from '../../common/src/tech-db';
import { consumeCityDefenses, loadCityDefenses } from '../../common/src/city-defense-db';
import { applyDefenseBattle, loadDefenseSetup, recordDefensePoolCasualties } from './assist-defense';
import { towerStats } from '../../common/src/building-effects';
import { loadFamousName } from '../../common/src/famous-effects-db';
import { famousTowerPercent, famousWallExtraPercent, famousWarehousePercent } from '../../common/src/famous-effects';
import { loadBuildingLevels } from '../../common/src/production';
import { loadByCarry } from '../../common/src/plunder';
import {
  CITY_CONQUEST_PROTECTION_MS,
  DURABILITY_MAX,
  PVP_CITY_TRUCE_MS,
  conquestTruceMs,
  inNewbieProtection,
  inTruce,
  pvpConquestPartialPlunderPool,
  pvpPlunderPool,
  settleDurability,
  siegeDamage,
} from '../../common/src/protection';
import { scaledMs } from '../../common/src/time-scale';
import { battleBonusOf, loadCityGuard } from '../../common/src/hero-db';
import { cannotAttack } from '../../common/src/alliance-db';
import { isLuoyangName, luoyangWindowOpen } from '../../common/src/luoyang';
import { refreshLuoyangHolder } from '../../common/src/luoyang-db';
import { checkOccupyPlayerBranch } from '../../common/src/branch-city';
import { loadBranchStandingForOccupy } from '../../common/src/branch-city-db';
import { famousTenureMs } from '../../common/src/famous-tenure';
import { loadFamousTenureState } from '../../common/src/famous-tenure-db';
import { loadFixedCityByCityId } from '../../common/src/fixed-city-db';
import { lootFirePercentOf } from '../../common/src/stratagem-db';
import { insertServerBroadcast } from '../../common/src/server-broadcast';
import { detachCityFromOwner } from './city-detach';
import { grantGuardExp, recordConquestLootReports, recordConquestProtection } from './pvp-conquer-helpers';
import { heroBattleView, saveBattleReport, troopsEnterCity, type TileNotify } from './tick-shared';
import type { RallyMemberRow, RallyRow } from '../../common/src/alliance-rally-db';
import {
  abortRallyToReturn,
  loadRallyAttackerName,
  loadRallyAttackSetup,
  settleRallyAttackerLossesAndLoot,
  totalRallyCarry,
} from './rally-battle';
import { hasTroops } from '../../common/src/city-assist';

export async function resolveRallyVsPlayerBranch(
  client: pg.PoolClient,
  rally: RallyRow,
  members: RallyMemberRow[],
  now: Date,
  notifies: TileNotify[],
): Promise<string[]> {
  // AISLG-375：先无锁定位目标城与守方主城并按 id 升序加锁，再锁 world_tiles，
  // 保持 global cities(id ASC) → world_tiles 锁序，避免与出征 / 行军批次死锁。
  const peekRes = await client.query<{ id: string; main_id: string | null }>(
    `SELECT c.id,
            (SELECT c2.id FROM cities c2 WHERE c2.account_id = c.account_id ORDER BY c2.created_at, c2.id LIMIT 1) AS main_id
     FROM world_tiles t JOIN cities c ON c.id = t.owner_city_id
     WHERE t.x = $1 AND t.y = $2 AND t.kind = 'city'`,
    [rally.x, rally.y],
  );
  const peek = peekRes.rows[0];
  if (!peek) {
    return abortRallyToReturn(client, rally, members, 'target_gone', now);
  }
  const prelockIds = [...new Set([peek.id, ...(peek.main_id ? [peek.main_id] : [])])];
  await client.query(`SELECT id FROM cities WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [prelockIds]);

  const tileRes = await client.query(`SELECT * FROM world_tiles WHERE x = $1 AND y = $2 FOR UPDATE`, [rally.x, rally.y]);
  const tile = tileRes.rows[0] as { kind: string; owner_city_id: string | null } | undefined;
  if (!tile || tile.kind !== 'city' || !tile.owner_city_id) {
    return abortRallyToReturn(client, rally, members, 'target_gone', now);
  }
  if (tile.owner_city_id !== peek.id) {
    // 预锁与地块加锁之间发生易主：不反向补锁新城市，按 owner_changed 返程。
    return abortRallyToReturn(client, rally, members, 'owner_changed', now);
  }
  const cityRes = await client.query(
    `SELECT c.id, c.name, c.account_id, c.truce_until, c.famous_name,
            c.gold, c.wood, c.food, c.stone, c.iron,
            c.durability, c.durability_settled_at,
            a.username, a.newbie_until, a.self_truce_until,
            CASE WHEN a.item_truce_city_id = c.id THEN a.item_truce_until END AS item_truce_until,
            c.id = (SELECT id FROM cities WHERE account_id = c.account_id ORDER BY created_at, id LIMIT 1) AS is_main
     FROM cities c JOIN accounts a ON a.id = c.account_id
     WHERE c.id = $1 AND c.x = $2 AND c.y = $3 FOR UPDATE OF c`,
    [tile.owner_city_id, rally.x, rally.y],
  );
  const city = cityRes.rows[0] as
    | {
        id: string; name: string; account_id: string; truce_until: Date | null; famous_name: string | null;
        gold: number; wood: number; food: number; stone: number; iron: number;
        durability: number | null; durability_settled_at: Date | null;
        username: string; newbie_until: Date | null; self_truce_until: Date | null;
        item_truce_until: Date | null; is_main: boolean;
      }
    | undefined;
  if (!city || city.is_main || city.account_id === rally.creator_id) {
    return abortRallyToReturn(client, rally, members, 'target_gone', now);
  }
  if (rally.target_city_id && city.id !== rally.target_city_id) {
    return abortRallyToReturn(client, rally, members, 'owner_changed', now);
  }
  if (await cannotAttack(client, rally.creator_id, city.account_id)) {
    return abortRallyToReturn(client, rally, members, 'ALLY_NOT_ATTACKABLE', now);
  }
  const luoyang = isLuoyangName(city.famous_name);
  if (luoyang && !luoyangWindowOpen(now)) {
    return abortRallyToReturn(client, rally, members, 'LUOYANG_CLOSED', now);
  }
  if (inNewbieProtection(city.newbie_until, now)) {
    return abortRallyToReturn(client, rally, members, 'NEWBIE_PROTECTED', now);
  }
  if (city.item_truce_until && city.item_truce_until > now) {
    return abortRallyToReturn(client, rally, members, 'TARGET_IN_TRUCE', now);
  }
  if (luoyang && city.self_truce_until && city.self_truce_until > now) {
    return abortRallyToReturn(client, rally, members, 'TARGET_IN_TRUCE', now);
  }
  if (!luoyang && inTruce(city.truce_until, city.self_truce_until, now)) {
    return abortRallyToReturn(client, rally, members, 'TARGET_IN_TRUCE', now);
  }

  // 组装攻守双方
  const setup = await loadRallyAttackSetup(client, rally, members);
  const defSetup = await loadDefenseSetup(client, city.id, city.account_id, (id) => loadTechLevels(client, id));
  const defLevels = await loadBuildingLevels(client, city.id);
  const defTechs = await loadTechLevels(client, city.account_id);
  const famousName = await loadFamousName(client, city.id);
  const wall = pvpWallDefensePercent(defLevels.wall ?? 0, defenseExtraPercent(defTechs) + famousWallExtraPercent(famousName));
  const guard = await loadCityGuard(client, city.id);
  const guardBonus = battleBonusOf(guard, defSetup.hostUnits);
  const guardView = guard ? heroBattleView(guard, defSetup.hostUnits) : null;
  const defenses = await loadCityDefenses(client, city.id);

  const result = resolveBattle(setup.merged, defSetup.merged, {
    wallDefensePercent: wall,
    siege: true,
    tower: towerStats(defLevels.arrow_tower ?? 0, famousTowerPercent(famousName)),
    attackerHero: setup.leadHeroEngine,
    defenderHero: guardBonus,
    defenderHeroScale: defSetup.heroScale,
    attackerTech: setup.attackerTech,
    defenderTech: defSetup.defenderTech,
    defenses,
  });
  await consumeCityDefenses(client, city.id, result.defenseUse);

  const attackerName = await loadRallyAttackerName(client, rally, members.length);
  const assistNote = defSetup.parties.length > 0 ? ` · 协防 ${defSetup.parties.length} 支` : '';
  const defenderName = `${city.username} 的守军（${city.name}${guard ? ` · 城守 ${guard.name}` : ''}${assistNote}）`;
  const kind = rally.task === 'occupy' ? 'pvp_conquest' : 'pvp_raid';

  // 守方伤亡回写与伤兵/俘虏池
  const assistLosses = await applyDefenseBattle(client, city.id, defSetup, result, notifies);
  const defCasualties = await recordDefensePoolCasualties(client, city.id, defSetup, result, assistLosses, false);
  const defenderReportId = await saveBattleReport(
    client, city.account_id, 'defender', !result.attackerWon, kind,
    rally.x, rally.y, result, attackerName, defenderName, wall, notifies, setup.leadHeroView, guardView,
    null, null, defCasualties,
  );
  for (const party of assistLosses) {
    await saveBattleReport(
      client, party.accountId, 'defender', !result.attackerWon, kind,
      rally.x, rally.y, result, attackerName, defenderName, wall, notifies, setup.leadHeroView, guardView,
      party.losses, null, defCasualties,
    );
  }
  if (guard) {
    const gained = Math.floor(armyPower(result.attacker.losses) * (result.attackerWon ? 0.5 : 1));
    await grantGuardExp(client, city.account_id, city.id, guard.id, guard.name, gained);
  }

  // 计算掠夺池（胜利且掠夺，或胜利且占领未换主）
  const creatorLevels = await loadBuildingLevels(client, setup.leadMember.from_city_id);
  const lootFire = await lootFirePercentOf(client, city.id, now);
  const resources = {
    gold: Number(city.gold), wood: Number(city.wood), food: Number(city.food),
    stone: Number(city.stone), iron: Number(city.iron),
  };
  let totalLoot = null as { gold: number; wood: number; food: number; stone: number; iron: number } | null;
  let enterCityId: string | null = null;
  let truceUntil: Date | null = null;
  let conquestDetail: Record<string, unknown> | null = null;
  let denial: string | null = null;

  if (result.attackerWon) {
    if (rally.task === 'plunder') {
      const pool = pvpPlunderPool(resources, defLevels.warehouse ?? 0, creatorLevels.government, defLevels.government, famousWarehousePercent(famousName) - lootFire);
      totalLoot = loadByCarry(totalRallyCarry(setup, result), pool);
      truceUntil = luoyang ? null : new Date(now.getTime() + scaledMs(PVP_CITY_TRUCE_MS));
      await client.query(
        `UPDATE cities SET gold = gold - $2, wood = wood - $3, food = food - $4, stone = stone - $5, iron = iron - $6, truce_until = $7 WHERE id = $1`,
        [city.id, totalLoot.gold, totalLoot.wood, totalLoot.food, totalLoot.stone, totalLoot.iron, truceUntil],
      );
    } else {
      // occupy：按合并幸存冲车占比扣城防值
      const before = luoyang
        ? Math.max(0, Math.min(100, Number(city.durability ?? 100)))
        : settleDurability(city.durability, city.durability_settled_at, city.truce_until, now, repairPercent(defTechs));
      let survivorTotal = 0;
      let ramCount = 0;
      for (const [k, c] of Object.entries(result.attacker.survivors)) {
        survivorTotal += c ?? 0;
        if (k === 'siege_ram') ramCount += c ?? 0;
      }
      const { damage, ramBonus } = siegeDamage(ramCount, survivorTotal);
      const after = Math.max(0, before - damage);

      const fixed = (await loadFixedCityByCityId(client, city.id)) !== null;
      const isSharedBranch = fixed || city.famous_name === null;
      const standing = await loadBranchStandingForOccupy(client, rally.creator_id, true);
      const famousTenure = !fixed && city.famous_name
        ? await loadFamousTenureState(client, rally.creator_id, city.famous_name, now)
        : undefined;
      // AISLG-369 / AISLG-370：玩家分城不比较官府等级、不要求主城官府 ≥ 3，顾问锁内复核 60 分城共用上限、500 合计上限与旧名城资格
      denial = checkOccupyPlayerBranch({
        sharedBranchCount: isSharedBranch ? standing.sharedBranchCount : undefined,
        totalHoldingCount: standing.totalHoldingCount,
        famous: famousTenure,
        now,
      });

      if (after <= 0 && !denial) {
        enterCityId = city.id;
        const protectedUntil = new Date(now.getTime() + scaledMs(CITY_CONQUEST_PROTECTION_MS));
        conquestDetail = { before, damage, ramBonus, after: 0, durability: DURABILITY_MAX, protectedUntil: protectedUntil.toISOString(), transferred: true };
        truceUntil = protectedUntil;
      } else {
        const partialPool = pvpConquestPartialPlunderPool(resources, defLevels.warehouse ?? 0, creatorLevels.government, defLevels.government, famousWarehousePercent(famousName) - lootFire);
        totalLoot = loadByCarry(totalRallyCarry(setup, result), partialPool);
        truceUntil = luoyang ? null : new Date(now.getTime() + scaledMs(conquestTruceMs(defLevels.government)));
        await client.query(
          `UPDATE cities SET durability = $2, durability_settled_at = $3, truce_until = $4,
                  gold = gold - $5, wood = wood - $6, food = food - $7, stone = stone - $8, iron = iron - $9
           WHERE id = $1`,
          [city.id, after, now, truceUntil, totalLoot.gold, totalLoot.wood, totalLoot.food, totalLoot.stone, totalLoot.iron],
        );
        conquestDetail = { before, damage, ramBonus, after, protectedUntil: truceUntil?.toISOString() ?? null, ...(denial ? { denial } : {}) };
      }
    }
  }

  // 攻方战损分摊、伤兵俘虏、战报与返程
  const { outcomes } = await settleRallyAttackerLossesAndLoot(client, {
    rally, setup, result, kind, attackerName, defenderName, wallPercent: wall,
    defenderHeroView: guardView, defenderIsNpc: false, totalLoot, notifies, now, enterCityId,
  });

  if (kind === 'pvp_conquest' && result.attackerWon) {
    const allReportIds = [defenderReportId, ...outcomes.map((o) => o.reportId)];
    await recordConquestProtection(client, allReportIds, truceUntil?.toISOString() ?? null);
    if (totalLoot) {
      await recordConquestLootReports(client, allReportIds, totalLoot);
    }
  }

  // 若易主：把城过户给发起人，发起人幸存部队进城驻守（其他成员已在 settleRallyAttackerLossesAndLoot 返程）
  if (enterCityId) {
    const leadOutcome = outcomes.find((o) => o.member.id === setup.leadMember.id);
    const mainRes = await client.query(`SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at, id LIMIT 1`, [city.account_id]);
    const prevMainId = (mainRes.rows[0] as { id: string }).id;
    const creatorNameRes = await client.query(`SELECT username FROM accounts WHERE id = $1`, [rally.creator_id]);
    const creatorName = (creatorNameRes.rows[0] as { username: string } | undefined)?.username ?? null;
    await detachCityFromOwner(client, {
      cityId: city.id,
      mainCityId: prevMainId,
      prevOwnerAccountId: city.account_id,
      cityName: city.name,
      x: rally.x,
      y: rally.y,
      cause: 'conquest',
      attackerUsername: creatorName,
      keepMarchId: null,
      notifies,
    });
    const protectedUntil = truceUntil!;
    await client.query(
      `UPDATE cities SET account_id = $2, guard_hero_id = NULL, durability = $3, durability_settled_at = $4,
              created_at = GREATEST(clock_timestamp(), (SELECT max(created_at) FROM cities WHERE account_id = $2) + interval '1 millisecond'),
              truce_until = $5, settled_at = $6, mutiny_next_at = NULL, starve_warned_at = NULL,
              famous_expires_at = CASE WHEN famous_name IS NULL THEN NULL ELSE $7::timestamptz END,
              famous_warn_stage = 0
       WHERE id = $1`,
      [city.id, rally.creator_id, DURABILITY_MAX, now, protectedUntil, now, new Date(now.getTime() + famousTenureMs())],
    );
    if (leadOutcome && hasTroops(leadOutcome.survivors)) {
      await troopsEnterCity(client, city.id, leadOutcome.survivors);
    }
    await refreshLuoyangHolder(client);
    await insertEvent(client, {
      accountId: city.account_id, cityId: prevMainId, type: EventType.CITY_CONQUERED, initiator: null,
      detail: { outcome: 'lost', cityId: city.id, cityName: city.name, x: rally.x, y: rally.y, attacker: { username: creatorName } },
    });
    await insertEvent(client, {
      accountId: rally.creator_id, cityId: city.id, type: EventType.CITY_CONQUERED, initiator: (setup.leadMember.initiator === 'agent' ? 'agent' : 'player') as InitiatorRole,
      detail: { outcome: 'gained', cityId: city.id, cityName: city.name, x: rally.x, y: rally.y, from: { username: city.username }, protectedUntil: protectedUntil.toISOString(), durability: DURABILITY_MAX },
    });
    const broadcast = await insertServerBroadcast(client, 'city_conquered', {
      username: creatorName, cityName: city.name, from: city.username, x: rally.x, y: rally.y,
    }, { force: true });
    if (broadcast) notifies.push({ reason: 'server_broadcast', accountId: '', broadcast });
    notifies.push({ reason: 'tile_changed', accountId: rally.creator_id, x: rally.x, y: rally.y, tileReason: 'city_conquered' });
    notifies.push({ reason: 'tile_changed', accountId: city.account_id, x: rally.x, y: rally.y, tileReason: 'city_conquered' });
  } else if (result.attackerWon && conquestDetail) {
    notifies.push({ reason: 'tile_changed', accountId: city.account_id, x: rally.x, y: rally.y, tileReason: 'city_durability_hit' });
  }

  // 守方事件记录
  await insertEvent(client, {
    accountId: city.account_id,
    cityId: city.id,
    type: EventType.PVP_RAID,
    initiator: null,
    detail: {
      x: rally.x, y: rally.y, target: 'city', cityName: city.name,
      outcome: result.attackerWon ? 'garrison_lost' : 'repelled',
      attacker: { username: attackerName, cityId: setup.leadMember.from_city_id, cityName: '' },
      ...(totalLoot ? { loot: totalLoot } : {}),
      ...(conquestDetail ? { conquest: conquestDetail } : {}),
      ...(truceUntil ? { truceUntil: truceUntil.toISOString() } : {}),
      losses: result.defender.losses,
      rounds: result.rounds,
      reportId: defenderReportId,
    },
  });

  // 清理集结成员并标记 resolved
  await client.query(`DELETE FROM alliance_rally_members WHERE rally_id = $1`, [rally.id]);
  await client.query(`UPDATE alliance_rallies SET status = 'resolved', resolved_at = now() WHERE id = $1`, [rally.id]);
  return [city.account_id, ...members.map((m) => m.account_id)];
}
