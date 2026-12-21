// Worker 的 NPC 城池占领结算（v24，AISLG-58）：MARCH task='occupy' 且目标为 NPC 城池时，
// 到达后按攻城战（守方据墙）结算；胜利且仍满足分城资格（官府门槛 / 分城名额 / 目标
// 等级——发起时初核过，到达时在锁内复核）则 NPC 城转为本账号分城：接收其建筑与
// 剩余库存，幸存部队进城驻守（city_army，分城可独立建造 / 征兵 / 出兵）。
// 不满足资格时与野地占领超限同形态：不转城、幸存部队返程，事件记录 occupied=false 与
// denial。战败与目标失效的处理与掠夺一致。设计上不掠夺（库存随城整体移交）。
// 名城（AISLG-56）：外围阶段先清外围（famous-outer.ts）；城守阶段打城守，转城后以名城
// 命名并带独占加成标记（cities.famous_name）。
// v111（AISLG-259 名城轮换）：占下名城时写任期到期时刻（cities.famous_expires_at，7 天按缩放）；
// 到达复核除分城资格外还核「每账号最多 1 座名城」与「到期封禁 48 小时」（famous-tenure.ts）。
// 调用方（world-tick）已按锁序锁出征城并锁定目标地块，本文件内不再锁 cities。

import pg from 'pg';
import { EventType, RESOURCE_KEYS, type InitiatorRole, type Resources, type TroopKind } from '../../common/src/protocol';
import { insertEvent } from '../../common/src/events';
import { armyPower, resolveBattle, wallDefensePercent } from '../../common/src/battle';
import { splitBattleCasualties } from '../../common/src/battle-casualties';
import { recordPoolTroops } from '../../common/src/troop-pools-db';
import { combatTechBonus } from '../../common/src/tech';
import { loadTechLevels } from '../../common/src/tech-db';
import { checkOccupyNpcCity, npcCityOccupyKind } from '../../common/src/branch-city';
import { famousStage } from '../../common/src/famous-city';
import { famousTenureMs } from '../../common/src/famous-tenure';
import { loadFamousTenureState } from '../../common/src/famous-tenure-db';
import { FAMOUS_CITY_NOBILITY_INDEX } from '../../common/src/nobility';
import { loadNobilityIndex } from '../../common/src/nobility-db';
import { refreshLuoyangHolder } from '../../common/src/luoyang-db';
import { DURABILITY_MAX } from '../../common/src/protection';
import { loadBranchStandingForOccupy, loadDiscardCooldownActive } from '../../common/src/branch-city-db';
import { loadFixedCityAt } from '../../common/src/fixed-city-db';
import { loadBuildingLevels } from '../../common/src/production';
import { INITIAL_POPULATION } from '../../common/src/rules';
import { recordWinStreak, type ServerBroadcastCreated } from '../../common/src/server-broadcast';
import type { NpcCitySnapshot } from '../../common/src/world';
import type { TileRow } from '../../common/src/world-db';
import {
  abortMarchToReturn,
  completeMarchEvent,
  createReturnMarch,
  loadCityNaming,
  markMarchArrived,
  troopsEnterCity,
  type MarchRow,
  type TileNotify,
  loadMarchHeroBonus,
  npcFoeOf,
  settleMarchHero,
} from './tick-shared';
import { saveBattleReport } from './battle-tick';
import { armyTotal, famousHeroForCity } from '../../common/src/hero';
import { resolveFamousOuterArrival } from './famous-outer';
import { grantFamousHeroWithBroadcast } from './hero-grant';

/** NPC 城转分城：建城行、继承建筑、移交库存、地块转 city 并写入驻军；返回新城 id。
 *  v36（AISLG-115）：带 notifies 时，占领的是名城且绑定名将未被他人获得 → 授予占领者（全服播报） */
export async function convertNpcCityToBranch(
  client: pg.PoolClient,
  accountId: string,
  tile: TileRow,
  npc: NpcCitySnapshot,
  garrison: Partial<Record<TroopKind, number>>,
  cityName: string,
  notifies?: TileNotify[],
): Promise<string> {
  const stock: Resources = { gold: 0, wood: 0, food: 0, stone: 0, iron: 0 };
  for (const key of RESOURCE_KEYS) {
    stock[key] = Math.max(0, Math.floor(npc.stock?.[key] ?? 0));
  }
  // v111（AISLG-259）：名城写任期到期时刻（基准 7 天 ÷ 全局时间缩放），提醒阶段从 0 起
  const ins = await client.query(
    `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron, population, x, y, famous_name, durability,
                         durability_settled_at, origin_level, famous_expires_at, famous_warn_stage)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), $13,
             CASE WHEN $11::text IS NULL THEN NULL ELSE now() + make_interval(secs => $14) END, 0)
     RETURNING id`,
    [accountId, cityName, stock.gold, stock.wood, stock.food, stock.stone, stock.iron, INITIAL_POPULATION, tile.x, tile.y, npc.famous?.name ?? null, DURABILITY_MAX, tile.level, famousTenureMs() / 1000],
  );
  const cityId = ins.rows[0].id as string;
  // v36（AISLG-115）：名城首占发绑定名将（全服唯一；已被他人获得或本账号名将满 3 名则跳过）
  if (npc.famous && notifies) {
    const def = famousHeroForCity(npc.famous.name);
    if (def) {
      const broadcasts: ServerBroadcastCreated[] = [];
      await grantFamousHeroWithBroadcast(client, accountId, def, notifies, broadcasts);
      // 全服播报：提交后经 pg_notify 推给在线玩家（与连胜播报同通道）
      for (const broadcast of broadcasts) {
        notifies.push({ reason: 'server_broadcast', accountId: '', broadcast });
      }
    }
  }
  for (const [kind, level] of Object.entries(npc.buildings ?? {})) {
    if ((level ?? 0) > 0) {
      await client.query(`INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, $2, $3)`, [cityId, kind, level]);
    }
  }
  await troopsEnterCity(client, cityId, garrison);
  await client.query(
    `UPDATE world_tiles SET kind = 'city', level = 0, owner_city_id = $3, npc = NULL WHERE x = $1 AND y = $2`,
    [tile.x, tile.y, cityId],
  );
  return cityId;
}

export async function resolveNpcOccupyArrival(
  client: pg.PoolClient,
  march: MarchRow,
  troops: Partial<Record<TroopKind, number>>,
  tile: TileRow,
  settled: { row: { x: number | null; y: number | null } | null },
  notifies: TileNotify[],
): Promise<void> {
  const npc = tile.npc as NpcCitySnapshot | null;
  if (!npc) {
    await abortMarchToReturn(client, march, troops, settled, notifies);
    return;
  }
  // v143（AISLG-316）：固定城优先——固定城不走旧名城的两阶段 / 任期 / 爵位限制。
  const fixed = await loadFixedCityAt(client, tile.x, tile.y);
  const famous = fixed ? undefined : npc.famous;
  if (famous && famousStage(famous, new Date()) === 'outer') {
    await resolveFamousOuterArrival(client, march, troops, tile, settled, notifies);
    return;
  }
  const occupyKind = npcCityOccupyKind(fixed !== null, npc);
  const occupiable = occupyKind === 'fixed' || occupyKind === 'ordinary';
  const wall = wallDefensePercent((npc.buildings?.wall as number | undefined) ?? 0);
  // v36（AISLG-114）：随队武将加成（按部队规模折算）
  // v120（AISLG-272）：占领势力城时触发唯一名将的条件部分（普通 NPC 城 / 名城不触发）
  const hero = await loadMarchHeroBonus(client, march, armyTotal(troops), npcFoeOf(npc));
  // v105（AISLG-246）：战损折算在 resolveBattle 内统一处理（所有战斗、攻守对称）
  const result = resolveBattle(troops, npc.garrison, {
    wallDefensePercent: wall,
    siege: true,
    attackerHero: hero?.engine ?? null,
    attackerTech: combatTechBonus(await loadTechLevels(client, march.account_id)),
  });
  const naming = await loadCityNaming(client, march.from_city_id);
  const attackerName = naming ? `${naming.username} · ${naming.cityName}` : '出征部队';
  // v85（AISLG-212）：占领 NPC 城（含名城城守阶段）——攻方伤兵与俘虏（胜时从守军损失抓 10%）进出发城
  const occupyCasualties = splitBattleCasualties(result, false, true);
  await recordPoolTroops(client, march.from_city_id, 'wounded', occupyCasualties.attacker.wounded);
  if (occupyCasualties.winner === 'attacker') {
    await recordPoolTroops(client, march.from_city_id, 'captive', occupyCasualties.captives);
  }
  const reportId = await saveBattleReport(
    client, march.account_id, 'attacker', result.attackerWon,
    'npc_city', tile.x, tile.y, result, attackerName, fixed ? fixed.name : `NPC 城池 Lv${tile.level}`, wall, notifies, hero?.report ?? null,
    null, null, null, occupyCasualties,
  );
  const heroSettle = await settleMarchHero(client, march, result, notifies);
  const base = {
    troops,
    losses: result.attacker.losses,
    survivors: result.attacker.survivors,
    rounds: result.rounds,
    endReason: result.endReason,
    attackerPower: armyPower(troops),
    defenderPower: armyPower(npc.garrison),
    reportId,
    ...(heroSettle ? { heroExp: heroSettle } : {}),
  };

  if (!result.attackerWon) {
    await recordWinStreak(client, march.account_id, false, {});
    await markMarchArrived(client, march.id);
    const retreating = await createReturnMarch(client, march, result.attacker.survivors, settled, march.initiator);
    await completeMarchEvent(client, march, 'battle_lost', { ...base, returning: retreating });
    notifies.push({ reason: 'march_resolved', accountId: march.account_id, marchId: march.id });
    return;
  }

  const streak = await recordWinStreak(client, march.account_id, true, {
    username: naming?.username ?? null,
    cityName: naming?.cityName ?? null,
  });
  if (streak) {
    notifies.push({ reason: 'server_broadcast', accountId: '', broadcast: streak });
  }

  // 到达复核分城资格（发起后主城官府 / 分城数可能变化）
  // v76（AISLG-197）：名城还要求「大夫」及以上爵位（发起后可能已升爵 / 降级）
  const nobilityDenial =
    famous !== undefined && (await loadNobilityIndex(client, march.account_id)) < FAMOUS_CITY_NOBILITY_INDEX
      ? 'NOBILITY_TOO_LOW'
      : null;
  const standing = await loadBranchStandingForOccupy(client, march.account_id, occupyKind === 'ordinary');
  const fromLevels = await loadBuildingLevels(client, march.from_city_id);
  // v111（AISLG-259）：旧名城另核「每账号最多 1 座」与「到期封禁 48 小时」（发起后可能已占 / 刚被封）
  const famousTenure =
    famous !== undefined ? await loadFamousTenureState(client, march.account_id, famous.name, new Date()) : undefined;
  // 目标可能在出征后变化；普通名额在锁内复核，固定城不受限制。
  const denial =
    (!occupiable ? 'NPC_CITY_NOT_OCCUPIABLE' : null) ??
    nobilityDenial ??
    checkOccupyNpcCity({
      mainGovernment: standing.mainGovernment,
      fromGovernment: fromLevels.government,
      occupiable,
      ordinaryCount: occupyKind === 'ordinary' ? standing.ordinaryCount : undefined,
      targetLevel: tile.level,
      discardCooldown: await loadDiscardCooldownActive(client, march.account_id, tile.x, tile.y),
      famous: famousTenure,
    });
  await markMarchArrived(client, march.id);
  if (denial) {
    const returning = await createReturnMarch(client, march, result.attacker.survivors, settled, march.initiator);
    await completeMarchEvent(client, march, 'battle_won', {
      ...base,
      occupied: false,
      denial,
      branchCount: standing.branchCount,
      ordinaryCount: standing.ordinaryCount,
      mainGovernment: standing.mainGovernment,
      returning,
    });
    notifies.push({ reason: 'march_resolved', accountId: march.account_id, marchId: march.id });
    return;
  }

  const cityName = fixed?.name ?? npc.famous?.name ?? `分城(${tile.x},${tile.y})`;
  // 固定城即使坐标上叠了旧名城快照，也不继承 famous_name / 任期 / 名将奖励
  const npcForCity = fixed ? { ...npc, famous: undefined } : npc;
  const newCityId = await convertNpcCityToBranch(client, march.account_id, tile, npcForCity, result.attacker.survivors, cityName, notifies);
  // v79（AISLG-200）：占领洛阳后刷新洛阳之主
  await refreshLuoyangHolder(client);
  await completeMarchEvent(client, march, 'battle_won', { ...base, occupied: true, cityId: newCityId });
  await insertEvent(client, {
    accountId: march.account_id,
    cityId: newCityId,
    type: EventType.NPC_CITY_OCCUPIED,
    initiator: march.initiator as InitiatorRole,
    detail: {
      x: tile.x, y: tile.y, cityId: newCityId, name: cityName,
      buildings: npc.buildings ?? {}, stock: npc.stock ?? {}, reportId,
    },
  });
  notifies.push({ reason: 'march_resolved', accountId: march.account_id, marchId: march.id });
  notifies.push({ reason: 'tile_changed', accountId: march.account_id, x: tile.x, y: tile.y, tileReason: 'npc_city_occupied' });
}
