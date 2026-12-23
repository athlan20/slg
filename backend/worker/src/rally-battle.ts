// 联盟集结合并进攻共用工具（v167，AISLG-348）：
// - 汇总参战队伍兵力、兵力加权科技乘数、发起人主将（仅发起人参战且带将时生效）；
// - 按同兵种比例分摊伤亡、按幸存负重比例分摊掠夺、按开战单位数分摊俘虏；
// - 给各参战方分别写战报、伤兵/俘虏入账、生成各自返程行军、发起人主将经验与重伤结算。

import type pg from 'pg';
import { EventType, type ArmyCounts, type InitiatorRole, type Resources, type TroopKind } from '../../common/src/protocol';
import { armyUnits, fullArmy, hasTroops, survivorsAfter } from '../../common/src/city-assist';
import {
  mergeRallyTroops,
  splitRallyCaptives,
  splitRallyLosses,
  splitRallyLoot,
  weightedRallyTechBonus,
  type RallyParty,
} from '../../common/src/alliance-rally';
import {
  computeMemberTravelSeconds,
  createRallyMemberReturnMarch,
  type RallyMemberRow,
  type RallyRow,
} from '../../common/src/alliance-rally-db';
import { armyPower, type BattleResult, type CombatTechBonus } from '../../common/src/battle';
import { splitBattleCasualties, woundedOf, type BattleCasualtiesSplit } from '../../common/src/battle-casualties';
import { recordPoolTroops } from '../../common/src/troop-pools-db';
import { combatTechBonus, carryingPercent, type TechLevels } from '../../common/src/tech';
import { loadTechLevels } from '../../common/src/tech-db';
import { armyCarryCapacity } from '../../common/src/troops';
import { battleBonusOf, grantHeroExp, loadHero, woundHero, type AccountHeroRow } from '../../common/src/hero-db';
import { WOUND_HOURS } from '../../common/src/hero';
import { scaledMs } from '../../common/src/time-scale';
import { emptyResources } from '../../common/src/loot-cap';
import { insertEvent } from '../../common/src/events';
import { heroBattleView, saveBattleReport, type BattleReportKind, type TileNotify } from './tick-shared';
import type { UniqueSkillFoe } from '../../common/src/hero-unique-skill';
import type { BattleHeroView } from '../../common/src/protocol-battle';
import type { HeroCombatBonus } from '../../common/src/battle-engine';

export interface RallyAttackSetup {
  members: RallyMemberRow[];
  parties: RallyParty[];
  leadMember: RallyMemberRow;
  merged: ArmyCounts;
  totalUnits: number;
  attackerTech: CombatTechBonus | null;
  techsByAccount: Map<string, TechLevels>;
  leadHero: AccountHeroRow | null;
  leadHeroEngine: HeroCombatBonus | null;
  leadHeroView: BattleHeroView | null;
}

/** 读取集结攻方全员编成、各自科技（按兵力加权）及发起人主将 */
export async function loadRallyAttackSetup(
  client: pg.PoolClient,
  rally: RallyRow,
  members: RallyMemberRow[],
  foe?: UniqueSkillFoe | null,
): Promise<RallyAttackSetup> {
  const parties: RallyParty[] = members.map((m) => ({
    id: m.id,
    accountId: m.account_id,
    fromCityId: m.from_city_id,
    troops: fullArmy(m.troops),
  }));
  const merged = mergeRallyTroops(parties);
  const totalUnits = armyUnits(merged);
  const leadMember = members.find((m) => m.account_id === rally.creator_id) ?? members[0];

  const techsByAccount = new Map<string, TechLevels>();
  const techEntries: Array<{ units: number; bonus: CombatTechBonus | null }> = [];
  for (const m of members) {
    let techs = techsByAccount.get(m.account_id);
    if (!techs) {
      techs = await loadTechLevels(client, m.account_id);
      techsByAccount.set(m.account_id, techs);
    }
    techEntries.push({ units: armyUnits(m.troops), bonus: combatTechBonus(techs) });
  }
  const attackerTech = weightedRallyTechBonus(techEntries);

  // 仅发起人参战且带将时作为攻方主将
  let leadHero: AccountHeroRow | null = null;
  let leadHeroEngine: HeroCombatBonus | null = null;
  let leadHeroView: BattleHeroView | null = null;
  const creatorMember = members.find((m) => m.account_id === rally.creator_id);
  if (creatorMember?.hero_id) {
    const hero = await loadHero(client, creatorMember.hero_id);
    if (hero) {
      leadHero = hero;
      leadHeroEngine = battleBonusOf(hero, totalUnits, foe);
      leadHeroView = heroBattleView(hero, totalUnits, foe);
    }
  }
  return {
    members,
    parties,
    leadMember,
    merged,
    totalUnits,
    attackerTech,
    techsByAccount,
    leadHero,
    leadHeroEngine,
    leadHeroView,
  };
}

export interface RallyMemberBattleOutcome {
  member: RallyMemberRow;
  losses: ArmyCounts;
  survivors: ArmyCounts;
  carry: number;
  loot: Resources;
  returningId: string | null;
  reportId: number;
}

/** 战后处理攻方成员：伤亡分摊、伤兵/俘虏入账、战报落库、主将结算 */
export async function settleRallyAttackerLossesAndLoot(
  client: pg.PoolClient,
  args: {
    rally: RallyRow;
    setup: RallyAttackSetup;
    result: BattleResult;
    kind: BattleReportKind;
    attackerName: string;
    defenderName: string;
    wallPercent: number;
    defenderHeroView: BattleHeroView | null;
    defenderIsNpc: boolean;
    totalLoot: Resources | null;
    notifies: TileNotify[];
    now: Date;
    /** 占领成功且幸存部队直接进城时为 true（不生成返程行军） */
    enterCityId?: string | null;
  },
): Promise<{
  casualties: BattleCasualtiesSplit;
  outcomes: RallyMemberBattleOutcome[];
}> {
  const { rally, setup, result, kind, attackerName, defenderName, wallPercent, defenderHeroView, defenderIsNpc, totalLoot, notifies, now } = args;
  const lossMap = splitRallyLosses(setup.parties, result.attacker.losses, setup.leadMember.id);
  const casualties = splitBattleCasualties(result, false, defenderIsNpc);

  const memberCarries: Array<{ id: string; carry: number }> = [];
  const memberUnits: Array<{ id: string; units: number }> = [];
  const survivorsById = new Map<string, ArmyCounts>();

  for (const m of setup.members) {
    const losses = lossMap.get(m.id) ?? fullArmy({});
    const survivors = survivorsAfter(m.troops, losses);
    survivorsById.set(m.id, survivors);
    const techs = setup.techsByAccount.get(m.account_id);
    const carry = techs ? armyCarryCapacity(survivors, carryingPercent(techs)) : armyCarryCapacity(survivors, 0);
    memberCarries.push({ id: m.id, carry });
    memberUnits.push({ id: m.id, units: armyUnits(m.troops) });
  }

  const lootMap =
    totalLoot && (totalLoot.gold > 0 || totalLoot.food > 0 || totalLoot.wood > 0 || totalLoot.stone > 0 || totalLoot.iron > 0)
      ? splitRallyLoot(memberCarries, totalLoot, setup.leadMember.id)
      : new Map<string, Resources>();
  const captiveMap =
    casualties.winner === 'attacker'
      ? splitRallyCaptives(memberUnits, casualties.captives, setup.leadMember.id)
      : new Map<string, ArmyCounts>();

  const outcomes: RallyMemberBattleOutcome[] = [];
  for (const m of setup.members) {
    const losses = lossMap.get(m.id) ?? fullArmy({});
    const survivors = survivorsById.get(m.id) ?? fullArmy({});
    const carry = memberCarries.find((c) => c.id === m.id)?.carry ?? 0;
    const loot = lootMap.get(m.id) ?? emptyResources();
    const hasLoot = loot.gold > 0 || loot.food > 0 || loot.wood > 0 || loot.stone > 0 || loot.iron > 0;

    // 伤兵 / 俘虏入各自出发城
    const cityExists = await client.query(`SELECT 1 FROM cities WHERE id = $1`, [m.from_city_id]);
    if (cityExists.rowCount) {
      await recordPoolTroops(client, m.from_city_id, 'wounded', woundedOf(losses));
      const captives = captiveMap.get(m.id);
      if (captives) {
        await recordPoolTroops(client, m.from_city_id, 'captive', captives);
      }
    }

    // 战报（每人一份；附 assistLosses 字段作为「我的那部分伤亡」明细）
    const reportId = await saveBattleReport(
      client,
      m.account_id,
      'attacker',
      result.attackerWon,
      kind,
      rally.x,
      rally.y,
      result,
      attackerName,
      defenderName,
      wallPercent,
      notifies,
      setup.leadHeroView,
      defenderHeroView,
      losses,
      null,
      casualties,
    );
    if (hasLoot) {
      await client.query(`UPDATE battle_reports SET detail = detail || $2::jsonb WHERE id = $1`, [
        reportId,
        JSON.stringify({ loot }),
      ]);
      const plunderFour = loot.food + loot.wood + loot.stone + loot.iron;
      if (plunderFour > 0) {
        await client.query(`UPDATE accounts SET plunder_total = plunder_total + $2 WHERE id = $1`, [
          m.account_id,
          plunderFour,
        ]);
      }
    }

    // 幸存部队返程（若占领成功，发起人部队留守新城，其余成员返程）
    let returningId: string | null = null;
    if (!args.enterCityId || m.id !== setup.leadMember.id) {
      if (hasTroops(survivors)) {
        const cargo = hasLoot ? loot : null;
        if (cargo) {
          const travel = await computeReturnTravel(client, rally, m, now);
          const ins = await client.query(
            `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at, cargo, hero_id)
             VALUES ($1, $2, $3, $4, $5::jsonb, 'return', 'marching', $6, now() + make_interval(secs => $7), $8::jsonb, $9)
             RETURNING id`,
            [m.account_id, m.from_city_id, rally.x, rally.y, JSON.stringify(survivors), m.initiator, travel, JSON.stringify(cargo), m.hero_id],
          );
          returningId = ins.rows[0].id as string;
        } else {
          returningId = await createRallyMemberReturnMarch(client, rally, m, now, survivors);
        }
      }
    }

    await insertEvent(client, {
      accountId: m.account_id,
      cityId: m.from_city_id,
      buildId: rally.id,
      type: EventType.MARCH_COMPLETED,
      initiator: (m.initiator === 'agent' ? 'agent' : 'player') as InitiatorRole,
      detail: {
        x: rally.x,
        y: rally.y,
        purpose: rally.task,
        rallyId: rally.id,
        outcome: result.attackerWon ? (rally.task === 'plunder' ? 'plunder_won' : 'battle_won') : 'battle_lost',
        troops: m.troops,
        losses,
        survivors,
        loot,
        carry,
        reportId,
        returning: returningId,
      },
    });
    outcomes.push({ member: m, losses, survivors, carry, loot, returningId, reportId });
  }

  // 主将经验 / 战败重伤结算
  if (setup.leadHero) {
    const creatorMember = setup.members.find((m) => m.account_id === rally.creator_id);
    if (creatorMember) {
      const gained = Math.floor(armyPower(result.defender.losses) * (result.attackerWon ? 1 : 0.5));
      const exp = await grantHeroExp(client, setup.leadHero.id, gained);
      if (!result.attackerWon) {
        const until = new Date(now.getTime() + scaledMs(WOUND_HOURS * 3_600_000));
        await woundHero(client, setup.leadHero.id, until);
      }
      if (exp?.leveledTo) {
        await insertEvent(client, {
          accountId: creatorMember.account_id,
          cityId: creatorMember.from_city_id,
          buildId: setup.leadHero.id,
          type: EventType.HERO_LEVEL_UP,
          initiator: null,
          detail: { heroId: setup.leadHero.id, heroName: setup.leadHero.name, level: exp.leveledTo },
        });
      }
    }
  }

  return { casualties, outcomes };
}

async function computeReturnTravel(
  client: pg.PoolClient,
  rally: RallyRow,
  member: RallyMemberRow,
  now: Date,
): Promise<number> {
  return computeMemberTravelSeconds(client, member, rally.x, rally.y, now);
}

/** 集结到达但目标失效（免战 / 盟友 / 易主 / 洛阳关闭等）：全员 aborted 原路返程 */
export async function abortRallyToReturn(
  client: pg.PoolClient,
  rally: RallyRow,
  members: RallyMemberRow[],
  cause: string,
  now: Date,
): Promise<string[]> {
  const affected: string[] = [];
  for (const m of members) {
    affected.push(m.account_id);
    const returningId = await createRallyMemberReturnMarch(client, rally, m, now);
    await insertEvent(client, {
      accountId: m.account_id,
      cityId: m.from_city_id,
      buildId: rally.id,
      type: EventType.MARCH_COMPLETED,
      initiator: (m.initiator === 'agent' ? 'agent' : 'player') as InitiatorRole,
      detail: {
        x: rally.x,
        y: rally.y,
        purpose: rally.task,
        rallyId: rally.id,
        outcome: 'aborted',
        cause,
        troops: m.troops,
        returning: returningId,
      },
    });
    await client.query(`DELETE FROM alliance_rally_members WHERE id = $1`, [m.id]);
  }
  await client.query(
    `UPDATE alliance_rallies SET status = 'resolved', resolved_at = now() WHERE id = $1`,
    [rally.id],
  );
  return affected;
}

/** 组装攻方联盟集结战报展示名 */
export async function loadRallyAttackerName(client: pg.PoolClient, rally: RallyRow, memberCount: number): Promise<string> {
  const res = await client.query(`SELECT name FROM alliances WHERE id = $1`, [rally.alliance_id]);
  const name = (res.rows[0] as { name: string } | undefined)?.name ?? '联盟';
  return `${name} 集结（${memberCount} 支队伍）`;
}

/** 集结打下的资源按各成员负重总和从池中装填（直接调用方做扣城与总池限制） */
export function totalRallyCarry(setup: RallyAttackSetup, result: BattleResult): number {
  const lossMap = splitRallyLosses(setup.parties, result.attacker.losses, setup.leadMember.id);
  let total = 0;
  for (const m of setup.members) {
    const losses = lossMap.get(m.id) ?? fullArmy({});
    const survivors = survivorsAfter(m.troops, losses);
    const techs = setup.techsByAccount.get(m.account_id);
    total += armyCarryCapacity(survivors, techs ? carryingPercent(techs) : 0);
  }
  return total;
}

/** 把全员幸存兵力合并（用于占领成功时作为新城驻军） */
export function rallyAllSurvivors(result: BattleResult): ArmyCounts {
  return fullArmy(result.attacker.survivors);
}

/** 守方协防战后通知辅助（避免空导入） */
export function hasAnyTroops(army: Partial<Record<TroopKind, number>>): boolean {
  return hasTroops(army);
}
