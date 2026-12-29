// 联盟集结到达 NPC 城（含固定 NPC 城）或势力老巢的战斗与结算（v167，AISLG-348）。
// - NPC 城 plunder：库存按负重装填并按各队负重比例分摊返程；
// - NPC 城 occupy：发起人满足资格则转为发起人分城（发起人幸存进城、其余返程）；
// - 势力老巢 plunder：按当前一营结算（残血保留 / 清空进入下一营 / 灭亡），歼灭奖励按参战单位数比例分摊或直接发给发起人。

import type pg from 'pg';
import { EventType, type InitiatorRole, type Resources } from '../../common/src/protocol';
import { insertEvent } from '../../common/src/events';
import { armyPower, resolveBattle, wallDefensePercent } from '../../common/src/battle';
import { inPlunderCooldown, loadByCarry, PLUNDERABLE_KEYS, type PlunderableKey } from '../../common/src/plunder';
import { famousEncounter, famousStage } from '../../common/src/famous-city';
import { checkOccupyNpcCity, npcCityOccupyKind } from '../../common/src/branch-city';
import { loadBranchStandingForOccupy, loadDiscardCooldownActive } from '../../common/src/branch-city-db';
import { loadFamousTenureState } from '../../common/src/famous-tenure-db';
import { loadFixedCityAt } from '../../common/src/fixed-city-db';
import { loadBuildingLevels } from '../../common/src/production';
import { FAMOUS_CITY_NOBILITY_INDEX } from '../../common/src/nobility';
import { loadNobilityIndex } from '../../common/src/nobility-db';
import { refreshLuoyangHolder } from '../../common/src/luoyang-db';
import { factionBannerOf, factionNameOf } from '../../common/src/faction';
import {
  FACTION_LAIR_CAMPS,
  FACTION_LAIR_WALL_PERCENT,
  factionLairCampLabel,
  factionLairCampNo,
  factionLairCurrentCampPower,
  factionLairGarrison,
  factionLairKillReward,
} from '../../common/src/faction-lair';
import { addFactionContribution, lockFactionLairRow, recoverLairRow } from '../../common/src/faction-lair-db';
import { addFactionHatred } from '../../common/src/faction-hatred-db';
import type { NpcCitySnapshot } from '../../common/src/world';
import type { TileRow } from '../../common/src/world-db';
import type { FactionKey } from '../../common/src/protocol-faction';
import { armyUnits, hasTroops } from '../../common/src/city-assist';
import { convertNpcCityToBranch } from './npc-occupy';
import { destroyFactionLair } from './faction-lair-destroy';
import { notifySuppressionChange } from './faction-suppression-notify';
import { creditLoot, npcFoeOf, type TileNotify } from './tick-shared';
import type { RallyMemberRow, RallyRow } from '../../common/src/alliance-rally-db';
import {
  abortRallyToReturn,
  loadRallyAttackerName,
  loadRallyAttackSetup,
  settleRallyAttackerLossesAndLoot,
  totalRallyCarry,
} from './rally-battle';
import { splitRallyLoot } from '../../common/src/alliance-rally';

export async function resolveRallyVsNpcCity(
  client: pg.PoolClient,
  rally: RallyRow,
  members: RallyMemberRow[],
  now: Date,
  notifies: TileNotify[],
): Promise<string[]> {
  const tileRes = await client.query(`SELECT * FROM world_tiles WHERE x = $1 AND y = $2 FOR UPDATE`, [rally.x, rally.y]);
  const tile = tileRes.rows[0] as TileRow | undefined;
  const npc = tile?.kind === 'npc_city' ? (tile.npc as NpcCitySnapshot | null) : null;
  if (!tile || !npc) {
    return abortRallyToReturn(client, rally, members, 'target_gone', now);
  }
  const fixed = await loadFixedCityAt(client, tile.x, tile.y);
  const famous = fixed ? undefined : npc.famous;
  const isOuter = famous !== undefined && famousStage(famous, now) === 'outer';
  const defender = famous ? famousEncounter(npc, now).garrison : npc.garrison;
  const wall = wallDefensePercent((npc.buildings?.wall as number | undefined) ?? 0);

  const setup = await loadRallyAttackSetup(client, rally, members, npcFoeOf(npc));
  const result = resolveBattle(setup.merged, defender, {
    wallDefensePercent: wall,
    siege: true,
    attackerHero: setup.leadHeroEngine,
    attackerTech: setup.attackerTech,
  });

  const attackerName = await loadRallyAttackerName(client, rally, members.length);
  const defenderName = fixed?.name ?? npc.famous?.name ?? `NPC 城池 Lv${tile.level}`;
  let totalLoot: Resources | null = null;
  let enterCityId: string | null = null;
  let occupied = false;

  if (result.attackerWon) {
    if (isOuter && famous) {
      // 名城外围清空：进入城守阶段，无战利品
      await client.query(`UPDATE world_tiles SET npc = $3::jsonb WHERE x = $1 AND y = $2`, [
        tile.x, tile.y, JSON.stringify({ ...npc, famous: { ...famous, outerClearedAt: now.toISOString() } }),
      ]);
    } else if (rally.task === 'plunder') {
      if (!inPlunderCooldown(tile.plundered_at, now, tile.kind)) {
        const pool: Partial<Record<PlunderableKey, number>> = {};
        for (const key of PLUNDERABLE_KEYS) pool[key] = Math.max(0, Math.floor(npc.stock[key] ?? 0));
        totalLoot = loadByCarry(totalRallyCarry(setup, result), pool);
        const stock: Resources = { ...npc.stock };
        for (const key of PLUNDERABLE_KEYS) stock[key] = Math.max(0, Math.floor((npc.stock[key] ?? 0) - totalLoot[key]));
        await client.query(
          `UPDATE world_tiles SET npc = $3::jsonb, plundered_at = $4 WHERE x = $1 AND y = $2`,
          [tile.x, tile.y, JSON.stringify({ ...npc, stock }), now],
        );
      } else {
        await client.query(`UPDATE world_tiles SET plundered_at = $3 WHERE x = $1 AND y = $2`, [tile.x, tile.y, now]);
      }
    } else {
      // occupy
      const occupyKind = npcCityOccupyKind(fixed !== null, npc);
      const occupiable = occupyKind === 'fixed' || occupyKind === 'ordinary';
      const creatorGov = (await loadBuildingLevels(client, setup.leadMember.from_city_id)).government;
      const nobilityOk = famous === undefined || (await loadNobilityIndex(client, rally.creator_id)) >= FAMOUS_CITY_NOBILITY_INDEX;
      const standing = await loadBranchStandingForOccupy(client, rally.creator_id, true);
      const famousTenure = famous !== undefined ? await loadFamousTenureState(client, rally.creator_id, famous.name, now) : undefined;
      const isSharedBranch = occupyKind === 'ordinary' || occupyKind === 'fixed';
      const denial = !occupiable
        ? 'NPC_CITY_NOT_OCCUPIABLE'
        : !nobilityOk
          ? 'NOBILITY_TOO_LOW'
          : checkOccupyNpcCity({
              mainGovernment: standing.mainGovernment,
              fromGovernment: Math.max(creatorGov, standing.mainGovernment),
              occupiable,
              sharedBranchCount: isSharedBranch ? standing.sharedBranchCount : undefined,
              totalHoldingCount: standing.totalHoldingCount,
              targetLevel: tile.level,
              discardCooldown: await loadDiscardCooldownActive(client, rally.creator_id, tile.x, tile.y),
              famous: famousTenure,
              now,
            });
      if (!denial) {
        occupied = true;
        enterCityId = 'pending';
      }
    }
  }

  const { outcomes } = await settleRallyAttackerLossesAndLoot(client, {
    rally, setup, result, kind: 'npc_city', attackerName, defenderName, wallPercent: wall,
    defenderHeroView: null, defenderIsNpc: true, totalLoot, notifies, now, enterCityId,
  });

  if (occupied) {
    const leadOutcome = outcomes.find((o) => o.member.id === setup.leadMember.id);
    const cityName = fixed?.name ?? npc.famous?.name ?? `分城(${tile.x},${tile.y})`;
    const npcForCity = fixed ? { ...npc, famous: undefined } : npc;
    const garrison = leadOutcome && hasTroops(leadOutcome.survivors) ? leadOutcome.survivors : {};
    const newCityId = await convertNpcCityToBranch(client, rally.creator_id, tile, npcForCity, garrison, cityName);
    await refreshLuoyangHolder(client);
    await insertEvent(client, {
      accountId: rally.creator_id,
      cityId: newCityId,
      type: EventType.NPC_CITY_OCCUPIED,
      initiator: (setup.leadMember.initiator === 'agent' ? 'agent' : 'player') as InitiatorRole,
      detail: { x: tile.x, y: tile.y, cityId: newCityId, name: cityName, buildings: npc.buildings ?? {}, stock: npc.stock ?? {} },
    });
    notifies.push({ reason: 'tile_changed', accountId: rally.creator_id, x: tile.x, y: tile.y, tileReason: 'npc_city_occupied' });
  }

  await client.query(`DELETE FROM alliance_rally_members WHERE rally_id = $1`, [rally.id]);
  await client.query(`UPDATE alliance_rallies SET status = 'resolved', resolved_at = now() WHERE id = $1`, [rally.id]);
  return members.map((m) => m.account_id);
}

export async function resolveRallyVsFactionLair(
  client: pg.PoolClient,
  rally: RallyRow,
  members: RallyMemberRow[],
  now: Date,
  notifies: TileNotify[],
): Promise<string[]> {
  const tileRes = await client.query(`SELECT * FROM world_tiles WHERE x = $1 AND y = $2 FOR UPDATE`, [rally.x, rally.y]);
  const tile = tileRes.rows[0] as TileRow | undefined;
  if (!tile?.faction_lair) {
    return abortRallyToReturn(client, rally, members, 'target_gone', now);
  }
  const key = tile.faction_lair as FactionKey;
  let lair = await lockFactionLairRow(client, key);
  if (!lair || lair.destroyed_at) {
    return abortRallyToReturn(client, rally, members, 'target_gone', now);
  }
  lair = await recoverLairRow(client, lair, now);
  const campsTotal = lair.camps_total || FACTION_LAIR_CAMPS;
  const campNo = factionLairCampNo(campsTotal, lair.camps_remaining);
  const campPower = factionLairCurrentCampPower(lair);
  const defender = lair.remaining ?? factionLairGarrison(campPower);

  const setup = await loadRallyAttackSetup(client, rally, members, { kind: 'faction_lair', faction: key });
  const result = resolveBattle(setup.merged, defender, {
    siege: true,
    wallDefensePercent: FACTION_LAIR_WALL_PERCENT,
    attackerHero: setup.leadHeroEngine,
    attackerTech: setup.attackerTech,
  });

  const killedPower = Math.floor(armyPower(result.defender.losses));
  const totalReward = factionLairKillReward(killedPower);
  const memberUnits = members.map((m) => ({ id: m.id, carry: armyUnits(m.troops) }));
  const rewardMap = killedPower > 0 ? splitRallyLoot(memberUnits, totalReward, setup.leadMember.id) : new Map<string, Resources>();
  if (killedPower > 0) {
    const totalUnits = Math.max(1, setup.totalUnits);
    for (const m of members) {
      const share = rewardMap.get(m.id);
      if (share && (await client.query(`SELECT 1 FROM cities WHERE id = $1`, [m.from_city_id])).rowCount) {
        await creditLoot(client, m.from_city_id, share);
      }
      const contrib = Math.floor((killedPower * armyUnits(m.troops)) / totalUnits);
      if (contrib > 0) {
        await addFactionContribution(client, key, m.account_id, contrib);
        await addFactionHatred(client, { key, accountId: m.account_id, power: contrib, now });
      }
    }
  }

  const attackerName = await loadRallyAttackerName(client, rally, members.length);
  const defenderName = factionLairCampLabel(factionNameOf(key), campNo);
  const { outcomes } = await settleRallyAttackerLossesAndLoot(client, {
    rally, setup, result, kind: 'faction_lair', attackerName, defenderName,
    wallPercent: FACTION_LAIR_WALL_PERCENT, defenderHeroView: null, defenderIsNpc: true,
    totalLoot: null, notifies, now,
  });

  let destroyed = false;
  let campsRemaining = lair.camps_remaining;
  if (result.attackerWon) {
    campsRemaining = Math.max(0, lair.camps_remaining - 1);
    destroyed = campsRemaining <= 0;
    await client.query(
      `UPDATE faction_lairs SET camps_remaining = $2, remaining = NULL, remaining_at = NULL, last_battle_at = $3 WHERE key = $1`,
      [key, campsRemaining, now],
    );
  } else {
    await client.query(
      `UPDATE faction_lairs SET remaining = $2::jsonb, remaining_at = $3, last_battle_at = $3 WHERE key = $1`,
      [key, JSON.stringify(result.defender.survivors), now],
    );
  }
  if (!destroyed) {
    const suppression = await notifySuppressionChange(client, { key, campsTotal, campsBefore: lair.camps_remaining, campsAfter: campsRemaining });
    if (suppression) notifies.push({ reason: 'server_broadcast', accountId: '', broadcast: suppression.broadcast });
  }
  const banner = factionBannerOf(key);
  for (const o of outcomes) {
    await insertEvent(client, {
      accountId: o.member.account_id,
      cityId: o.member.from_city_id,
      type: EventType.FACTION_LAIR_BATTLE,
      initiator: null,
      detail: {
        x: rally.x, y: rally.y, faction: banner, campNo, campsTotal, campsRemaining,
        killedPower, reward: rewardMap.get(o.member.id) ?? null, reportId: o.reportId,
        outcome: result.attackerWon ? 'won' : 'lost', destroyed,
      },
    });
  }
  if (destroyed) {
    await destroyFactionLair(client, { key, accountId: rally.creator_id, now, notifies });
  }

  await client.query(`DELETE FROM alliance_rally_members WHERE rally_id = $1`, [rally.id]);
  await client.query(`UPDATE alliance_rallies SET status = 'resolved', resolved_at = now() WHERE id = $1`, [rally.id]);
  return members.map((m) => m.account_id);
}
