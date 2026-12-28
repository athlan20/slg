// 联盟集结的目标校验（v167，AISLG-348）：创建与发车时复用同一套规则。
// 开放目标：他人玩家分城（含固定城 / 洛阳，plunder/occupy）、NPC 城（含固定 NPC 城，plunder/occupy）、势力老巢（仅 plunder）。
// 明确拒绝：他人主城、自己城池、野地（含他人野地）、已灭亡老巢、空坐标。

import type pg from 'pg';
import type { ErrorCode } from './protocol';
import type { RallyTargetKind, RallyTask } from './protocol-alliance-rally';
import type { TileRow } from './world-db';
import type { NpcCitySnapshot } from './world';
import { cannotAttack } from './alliance-db';
import { activeAt, inNewbieProtection, inTruce } from './protection';
import { isLuoyangName, luoyangWindowOpen, nextLuoyangOpen } from './luoyang';
import { famousStage } from './famous-city';
import { inPlunderCooldown } from './plunder';
import { checkOccupyNpcCity, npcCityOccupyKind, playerBranchOccupyTargetLevel } from './branch-city';
import { loadBranchStanding, loadDiscardCooldownActive } from './branch-city-db';
import { loadFamousTenureState } from './famous-tenure-db';
import { loadFixedCityAt, loadFixedCityByCityId } from './fixed-city-db';
import { loadBuildingLevels } from './production';
import { factionLairAttackable, isFactionLairTarget } from './faction-db';
import { factionNameOf } from './faction';
import { FAMOUS_CITY_NOBILITY_INDEX } from './nobility';
import { loadNobilityIndex } from './nobility-db';

export interface RallyTargetOk {
  ok: true;
  targetKind: RallyTargetKind;
  targetCityId: string | null;
  targetAccountId: string | null;
  targetName: string;
}

export interface RallyTargetErr {
  ok: false;
  code: ErrorCode;
  data?: Record<string, unknown>;
}

export type RallyTargetCheckResult = RallyTargetOk | RallyTargetErr;

/** 校验一个集结目标（creatorId 为发起人，也是 occupy 任务的默认接城人；occupyCheckCityId 为发起人主城或参战出发城） */
export async function checkRallyTarget(
  client: pg.PoolClient,
  args: {
    actorAccountId: string;
    creatorAccountId: string;
    occupyFromGovernment: number;
    x: number;
    y: number;
    task: RallyTask;
    now: Date;
    /** 仅创建 / 发车时检查己方主动免战 */
    checkSelfTruce?: boolean;
  },
): Promise<RallyTargetCheckResult> {
  const { actorAccountId, creatorAccountId, occupyFromGovernment, x, y, task, now } = args;
  const tileRes = await client.query(`SELECT * FROM world_tiles WHERE x = $1 AND y = $2`, [x, y]);
  const tile = tileRes.rows[0] as TileRow | undefined;
  if (!tile) {
    return { ok: false, code: 'RALLY_TARGET_INVALID' };
  }

  // 1. 势力老巢（仅 plunder，且本季未灭亡）
  if (isFactionLairTarget(tile)) {
    const alive = tile.faction_lair ? await factionLairAttackable(client, tile.faction_lair) : false;
    if (!alive) {
      return { ok: false, code: 'FACTION_LAIR_TARGET' };
    }
    if (task !== 'plunder') {
      return { ok: false, code: 'RALLY_TARGET_INVALID' };
    }
    const name = `${factionNameOf(tile.faction_lair as string)}老巢`;
    return { ok: true, targetKind: 'faction_lair', targetCityId: null, targetAccountId: null, targetName: name };
  }

  // 2. 野地一律拒绝（无论是否有人占领）
  if (tile.kind === 'wilderness') {
    return { ok: false, code: 'RALLY_TARGET_INVALID' };
  }

  // 3. NPC 城池（含固定 NPC 城）
  if (tile.kind === 'npc_city') {
    const npc = tile.npc as NpcCitySnapshot | null;
    if (!npc) {
      return { ok: false, code: 'RALLY_TARGET_INVALID' };
    }
    const fixed = await loadFixedCityAt(client, tile.x, tile.y);
    const famous = fixed ? undefined : npc.famous;
    const outerStage = famous !== undefined && famousStage(famous, now) === 'outer';
    if (task === 'occupy') {
      const occupyKind = npcCityOccupyKind(fixed !== null, npc);
      const occupiable = occupyKind === 'fixed' || occupyKind === 'ordinary';
      if (!occupiable) {
        return { ok: false, code: 'NPC_CITY_NOT_OCCUPIABLE' };
      }
      if (famous !== undefined && (await loadNobilityIndex(client, creatorAccountId)) < FAMOUS_CITY_NOBILITY_INDEX) {
        return { ok: false, code: 'NOBILITY_TOO_LOW' };
      }
      const standing = await loadBranchStanding(client, creatorAccountId);
      const famousTenure =
        famous !== undefined ? await loadFamousTenureState(client, creatorAccountId, famous.name, now) : undefined;
      const denial = checkOccupyNpcCity({
        mainGovernment: standing.mainGovernment,
        fromGovernment: Math.max(occupyFromGovernment, standing.mainGovernment),
        occupiable,
        ordinaryCount: occupyKind === 'ordinary' ? standing.ordinaryCount : undefined,
        targetLevel: tile.level,
        discardCooldown: await loadDiscardCooldownActive(client, creatorAccountId, tile.x, tile.y),
        famous: famousTenure,
        now,
      });
      if (denial) {
        return {
          ok: false,
          code: denial,
          ...(denial === 'FAMOUS_BANNED' && famousTenure?.bannedUntil
            ? {
                data: {
                  bannedUntil: famousTenure.bannedUntil.toISOString(),
                  retryAfterSeconds: Math.max(1, Math.ceil((famousTenure.bannedUntil.getTime() - now.getTime()) / 1000)),
                },
              }
            : {}),
        };
      }
    } else if (!outerStage && inPlunderCooldown(tile.plundered_at, now, tile.kind)) {
      const untilMs = new Date(tile.plundered_at!).getTime() + 24 * 3600_000;
      return {
        ok: false,
        code: 'PLUNDER_COOLDOWN',
        data: { retryAfterSeconds: Math.max(1, Math.ceil((untilMs - now.getTime()) / 1000)) },
      };
    }
    const targetName = fixed?.name ?? npc.famous?.name ?? `NPC 城池 Lv${tile.level}`;
    return { ok: true, targetKind: 'npc_city', targetCityId: null, targetAccountId: null, targetName };
  }

  // 4. 玩家城池（仅他人分城，拒绝自己城池与他方主城）
  if (tile.kind !== 'city' || !tile.owner_city_id) {
    return { ok: false, code: 'RALLY_TARGET_INVALID' };
  }
  const cityRes = await client.query(
    `SELECT c.id, c.name, c.account_id, c.truce_until, c.famous_name,
            a.username, a.newbie_until, a.self_truce_until,
            CASE WHEN a.item_truce_city_id = c.id THEN a.item_truce_until END AS item_truce_until,
            c.id = (SELECT id FROM cities WHERE account_id = c.account_id ORDER BY created_at, id LIMIT 1) AS is_main
     FROM cities c JOIN accounts a ON a.id = c.account_id
     WHERE c.id = $1`,
    [tile.owner_city_id],
  );
  if (!cityRes.rowCount) {
    return { ok: false, code: 'RALLY_TARGET_INVALID' };
  }
  const city = cityRes.rows[0] as {
    id: string; name: string; account_id: string; truce_until: Date | null; famous_name: string | null;
    username: string; newbie_until: Date | null; self_truce_until: Date | null;
    item_truce_until: Date | null; is_main: boolean;
  };
  if (city.account_id === actorAccountId || city.account_id === creatorAccountId || city.is_main) {
    return { ok: false, code: 'RALLY_TARGET_INVALID' };
  }
  if (await cannotAttack(client, creatorAccountId, city.account_id)) {
    return { ok: false, code: 'ALLY_NOT_ATTACKABLE' };
  }
  const luoyang = isLuoyangName(city.famous_name);
  if (luoyang && !luoyangWindowOpen(now)) {
    const nextOpen = nextLuoyangOpen(now);
    return {
      ok: false,
      code: 'LUOYANG_CLOSED',
      data: {
        nextOpenAt: nextOpen.toISOString(),
        retryAfterSeconds: Math.max(1, Math.ceil((nextOpen.getTime() - now.getTime()) / 1000)),
      },
    };
  }
  if (inNewbieProtection(city.newbie_until, now)) {
    const until = activeAt(city.newbie_until, now);
    return {
      ok: false,
      code: 'NEWBIE_PROTECTED',
      ...(until ? { data: { until: until.toISOString(), retryAfterSeconds: Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000)) } } : {}),
    };
  }
  if (city.item_truce_until && city.item_truce_until > now) {
    return {
      ok: false,
      code: 'TARGET_IN_TRUCE',
      data: {
        until: city.item_truce_until.toISOString(),
        retryAfterSeconds: Math.max(1, Math.ceil((city.item_truce_until.getTime() - now.getTime()) / 1000)),
      },
    };
  }
  if (luoyang && city.self_truce_until && city.self_truce_until > now) {
    return {
      ok: false,
      code: 'TARGET_IN_TRUCE',
      data: {
        until: city.self_truce_until.toISOString(),
        retryAfterSeconds: Math.max(1, Math.ceil((city.self_truce_until.getTime() - now.getTime()) / 1000)),
      },
    };
  }
  if (!luoyang && inTruce(city.truce_until, city.self_truce_until, now)) {
    const until = city.truce_until && city.truce_until > now ? city.truce_until : city.self_truce_until;
    return {
      ok: false,
      code: 'TARGET_IN_TRUCE',
      ...(until ? { data: { until: until.toISOString(), retryAfterSeconds: Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000)) } } : {}),
    };
  }
  if (args.checkSelfTruce) {
    const selfRes = await client.query(`SELECT self_truce_until FROM accounts WHERE id = $1`, [actorAccountId]);
    const selfTruce = (selfRes.rows[0] as { self_truce_until: Date | null } | undefined)?.self_truce_until ?? null;
    const selfAt = activeAt(selfTruce, now);
    if (selfAt) {
      return {
        ok: false,
        code: 'SELF_TRUCE_ACTIVE',
        data: { until: selfAt.toISOString(), retryAfterSeconds: Math.max(1, Math.ceil((selfAt.getTime() - now.getTime()) / 1000)) },
      };
    }
  }
  if (task === 'occupy') {
    const standing = await loadBranchStanding(client, creatorAccountId);
    const targetLevel = (await loadBuildingLevels(client, city.id)).government;
    const fixed = (await loadFixedCityByCityId(client, city.id)) !== null;
    const famousTenure =
      !fixed && city.famous_name !== null
        ? await loadFamousTenureState(client, creatorAccountId, city.famous_name, now)
        : undefined;
    const denial = checkOccupyNpcCity({
      mainGovernment: standing.mainGovernment,
      fromGovernment: Math.max(occupyFromGovernment, standing.mainGovernment),
      targetLevel: playerBranchOccupyTargetLevel(targetLevel),
      ordinaryCount: !fixed && city.famous_name === null ? standing.ordinaryCount : undefined,
      famous: famousTenure,
      now,
    });
    if (denial) {
      return {
        ok: false,
        code: denial,
        ...(denial === 'FAMOUS_BANNED' && famousTenure?.bannedUntil
          ? {
              data: {
                bannedUntil: famousTenure.bannedUntil.toISOString(),
                retryAfterSeconds: Math.max(1, Math.ceil((famousTenure.bannedUntil.getTime() - now.getTime()) / 1000)),
              },
            }
          : {}),
      };
    }
  }
  return {
    ok: true,
    targetKind: 'player_branch',
    targetCityId: city.id,
    targetAccountId: city.account_id,
    targetName: `${city.username} · ${city.name}`,
  };
}
