// BATCH_MARCH（同城批量出征，op 180，v176，AISLG-393）：
// - 复用同城串行队列 runInCityMarchQueue 与 lockCityForMarch（AISLG-391）；
// - 整批目标坐标去重并按 (x, y) 升序 1 条 SQL 锁 world_tiles，彻底消除交叉死锁；
// - 辅助校验数据 O(1) 条 SQL 批量预加载，内存按提交顺序逐项演算；
// - 合法项汇总后 1 条 UPDATE city_army（仅归零时 1 条 DELETE）+ 1 条多行 INSERT marches + 1 条多行 INSERT events；
// - 需要城池快照的失败项在 COMMIT/ROLLBACK 与释放写连接及队列后，仅走只读池 loadMarchErrorCity 回查一次。

import { randomUUID } from 'node:crypto';
import { EventType, Op, TROOP_KINDS, type InitiatorRole, type TroopKind } from '../../common/src/protocol';
import type { BatchMarchItemResult, ParsedBatchMarchItem } from '../../common/src/batch-march';
import { canDeployMore } from '../../common/src/building-effects';
import { decreeMarchSpeedPercent } from '../../common/src/luoyang';
import { marchingPercent } from '../../common/src/tech';
import { inWorld, marchTravelSeconds } from '../../common/src/world';
import { addMetric, phase } from '../../common/src/perf';
import { currentCityId } from './city-scope';
import { cityMarchQueueKey, runInCityMarchQueue } from './city-action-queue';
import type { ConnInfo } from './connections';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import { lockCityForMarch } from './march-city-lock';
import { loadMarchErrorCity } from './march-error-city';
import { readPoolOf } from './pool-config';
import { marchView, type MarchRow } from './views';
import {
  batchCellVisibility,
  checkHeroFromPreload,
  loadBatchMarchAux,
  lockTilesOrdered,
  tileKey,
} from './batch-march-preload';
import {
  DUPLICATE_TARGET_MESSAGE,
  evaluateBatchTarget,
  isMoveLockAllowedForBatch,
  ITEM_NEEDS_CITY_STATE,
  makeBatchItemFail,
  type ItemVerdict,
} from './batch-march-eval';

interface PendingInsert {
  index: number;
  id: string;
  item: ParsedBatchMarchItem;
  purpose: 'plunder' | 'occupy';
  arriveAt: Date;
  heroId: string | null;
  heroName: string | null;
  fogDenied: boolean;
  moveLockedPve: boolean;
}

export async function handleBatchMarch(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  items: ParsedBatchMarchItem[],
): Promise<void> {
  const accountId = conn.accountId as string;
  const role = conn.role as InitiatorRole;
  addMetric('batch_size', items.length);

  const results: BatchMarchItemResult[] = new Array(items.length);
  let needsCityState = false;
  let errorCityId: string | undefined;
  let insertedMarches: MarchRow[] = [];
  let acceptedCount = 0;

  await runInCityMarchQueue(cityMarchQueueKey(accountId, currentCityId()), async () => {
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      // 1. 锁序：cities → world_tiles(x, y ASC) → account_heroes(id ASC)
      const snap = await phase('city_ms', () => lockCityForMarch(client, accountId));
      if (!snap || snap.x === null || snap.y === null) {
        await client.query('ROLLBACK');
        respondError(ctx.registry, conn, op, seq, 'INTERNAL');
        results.length = 0;
        return;
      }
      const dbNow = snap.dbNow;
      if (snap.ambushLeftSeconds !== null) {
        await client.query('ROLLBACK');
        respondError(ctx.registry, conn, op, seq, 'CITY_AMBUSHED', { retryAfterSeconds: snap.ambushLeftSeconds });
        results.length = 0;
        return;
      }

      // 2. 去重按 (x, y) 升序 1 条 SQL 批量锁回 world_tiles
      const inBoundsCoords = items.filter((it) => inWorld(it.x, it.y)).map((it) => ({ x: it.x, y: it.y }));
      const tiles = await lockTilesOrdered(client, inBoundsCoords);

      // 3. O(1) 条 SQL 批量预加载辅助校验数据
      const heroIds = items.map((it) => it.heroId).filter((id): id is string => id !== null);
      const hasOccupy = items.some((it) => it.task === 'occupy');
      const aux = await phase('aux_ms', () =>
        loadBatchMarchAux(
          client, accountId, snap.cityId, tiles, heroIds, dbNow,
          snap.techs.scouting ?? 0, snap.moveLock !== null, hasOccupy,
        ),
      );

      // 4. 内存按提交顺序逐项演算
      const runningArmy: Record<TroopKind, number> = { ...snap.army };
      const totalDeduct: Partial<Record<TroopKind, number>> = {};
      let runningDeploy = snap.deployCount;
      let runningSharedBranch = aux.sharedBranchCount;
      let runningTotalHolding = aux.totalHoldingCount;
      let runningCityWild = aux.cityWildernessCount;
      const usedTargets = new Set<string>();
      const usedHeroes = new Set<string>();
      const pendingInserts: PendingInsert[] = [];

      const decreeSpeed = decreeMarchSpeedPercent(snap.activeDecree?.kind ?? null, snap.activeDecree?.until ?? null, dbNow);
      const marchBonus = marchingPercent(snap.techs) + decreeSpeed;
      const moveLock = snap.moveLock;
      const cardUntil = snap.itemTruceUntil;

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (!canDeployMore(runningDeploy, snap.levels.parade_ground, snap.levels.government)) {
          results[i] = makeBatchItemFail(i, { ok: false, error: 'DEPLOY_LIMIT' });
          needsCityState = true;
          errorCityId = snap.cityId;
          continue;
        }
        const key = tileKey(item.x, item.y);
        if (usedTargets.has(key)) {
          results[i] = makeBatchItemFail(i, { ok: false, error: 'TARGET_NOT_ATTACKABLE', message: DUPLICATE_TARGET_MESSAGE });
          continue;
        }

        const tile = inWorld(item.x, item.y) ? (tiles.get(key) ?? null) : null;
        const visibility = inWorld(item.x, item.y) ? batchCellVisibility(aux, tile, item.x, item.y) : 'visible';
        const lockDenied = moveLock !== null && !isMoveLockAllowedForBatch(aux, tile);
        const rawVerdict = lockDenied
          ? null
          : evaluateBatchTarget(
              tile, item, aux, snap.levels.government,
              runningSharedBranch, runningTotalHolding, runningCityWild, dbNow,
            );
        const fogDenied =
          inWorld(item.x, item.y) &&
          (rawVerdict === null || !rawVerdict.ok) &&
          (visibility === 'unknown' || (moveLock !== null && visibility === 'explored'));

        if (lockDenied && !fogDenied) {
          results[i] = makeBatchItemFail(i, {
            ok: false,
            error: 'MOVE_CITY_ATTACK_LOCK',
            retryAfterSeconds: moveLock!.retryAfterSeconds,
            moveLockUntil: moveLock!.moveLockUntil,
          });
          continue;
        }
        if (
          !fogDenied && cardUntil && tile?.owner_city_id &&
          (tile.kind === 'city' || tile.kind === 'wilderness') &&
          !aux.ownedCityIds.has(tile.owner_city_id)
        ) {
          results[i] = makeBatchItemFail(i, {
            ok: false,
            error: 'SELF_TRUCE_ACTIVE',
            until: cardUntil.toISOString(),
            retryAfterSeconds: Math.max(1, Math.ceil((cardUntil.getTime() - dbNow.getTime()) / 1000)),
          });
          continue;
        }

        let verdict: ItemVerdict;
        if (fogDenied) {
          verdict = { ok: true, purpose: item.task, targetKind: 'fog_blind' };
        } else if (!rawVerdict || !rawVerdict.ok) {
          const err = rawVerdict ?? { ok: false as const, error: 'TARGET_NOT_ATTACKABLE' as const };
          results[i] = makeBatchItemFail(i, err);
          if (ITEM_NEEDS_CITY_STATE.has(err.error)) {
            needsCityState = true;
            errorCityId = snap.cityId;
          }
          continue;
        } else {
          verdict = rawVerdict;
        }

        let heroId: string | null = null;
        let heroName: string | null = null;
        if (item.heroId) {
          if (usedHeroes.has(item.heroId)) {
            results[i] = makeBatchItemFail(i, { ok: false, error: 'HERO_BUSY' });
            needsCityState = true;
            errorCityId = snap.cityId;
            continue;
          }
          const heroCheck = checkHeroFromPreload(aux, accountId, item.heroId);
          if (!heroCheck.ok) {
            results[i] = makeBatchItemFail(i, { ok: false, error: heroCheck.code });
            needsCityState = true;
            errorCityId = snap.cityId;
            continue;
          }
          heroId = heroCheck.hero.id;
          heroName = heroCheck.hero.name;
        }

        let enoughTroops = true;
        for (const kind of TROOP_KINDS) {
          if ((item.troops[kind] ?? 0) > (runningArmy[kind] ?? 0)) {
            enoughTroops = false;
            break;
          }
        }
        if (!enoughTroops) {
          results[i] = makeBatchItemFail(i, { ok: false, error: 'INSUFFICIENT_TROOPS' });
          needsCityState = true;
          errorCityId = snap.cityId;
          continue;
        }

        for (const kind of TROOP_KINDS) {
          const want = item.troops[kind] ?? 0;
          if (want > 0) {
            runningArmy[kind] -= want;
            totalDeduct[kind] = (totalDeduct[kind] ?? 0) + want;
          }
        }
        runningDeploy += 1;
        usedTargets.add(key);
        if (item.heroId) usedHeroes.add(item.heroId);
        if (verdict.purpose === 'occupy' && verdict.targetKind === 'wilderness') {
          runningCityWild += 1;
          runningTotalHolding += 1;
        } else if (verdict.purpose === 'occupy' && verdict.targetKind === 'npc_city') {
          runningSharedBranch += 1;
          runningTotalHolding += 1;
        }

        const travel = marchTravelSeconds(snap.x, snap.y, item.x, item.y, item.troops, marchBonus);
        pendingInserts.push({
          index: i,
          id: randomUUID(),
          item,
          purpose: verdict.purpose,
          arriveAt: new Date(dbNow.getTime() + travel * 1000),
          heroId,
          heroName,
          fogDenied,
          moveLockedPve: moveLock !== null,
        });
      }

      acceptedCount = pendingInserts.length;
      if (acceptedCount === 0) {
        await client.query('ROLLBACK');
        return;
      }

      // 5. 批量写库：1 条 UPDATE city_army（仅归零时 1 条 DELETE）+ 1 条 INSERT marches + 1 条 INSERT events
      const deductEntries = Object.entries(totalDeduct).filter(([, cnt]) => (cnt ?? 0) > 0) as Array<[string, number]>;
      if (deductEntries.length > 0) {
        const upd = await client.query<{ count: number | string }>(
          `UPDATE city_army ca
           SET count = ca.count - v.cnt, updated_at = now()
           FROM unnest($2::text[], $3::int[]) AS v(troop, cnt)
           WHERE ca.city_id = $1 AND ca.troop = v.troop
           RETURNING ca.count`,
          [snap.cityId, deductEntries.map(([k]) => k), deductEntries.map(([, c]) => c)],
        );
        if (upd.rows.some((r) => Number(r.count) <= 0)) {
          await client.query(`DELETE FROM city_army WHERE city_id = $1 AND count <= 0`, [snap.cityId]);
        }
      }

      const marchPayload = pendingInserts.map((p) => ({
        id: p.id,
        account_id: accountId,
        from_city_id: snap.cityId,
        x: p.item.x,
        y: p.item.y,
        troops: p.item.troops,
        purpose: p.purpose,
        initiator: role,
        arrive_at: p.arriveAt.toISOString(),
        hero_id: p.heroId,
        fog_denied: p.fogDenied,
        move_locked_pve: p.moveLockedPve,
      }));
      const insRes = await phase('insert_ms', () =>
        client.query<MarchRow>(
          `INSERT INTO marches (id, account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at, hero_id, fog_denied, move_locked_pve)
           SELECT r.id, r.account_id, r.from_city_id, r.x, r.y, r.troops, r.purpose, 'marching', r.initiator, r.arrive_at, r.hero_id, r.fog_denied, r.move_locked_pve
           FROM jsonb_to_recordset($1::jsonb) AS r(
             id uuid, account_id uuid, from_city_id uuid, x int, y int, troops jsonb,
             purpose text, initiator text, arrive_at timestamptz, hero_id uuid,
             fog_denied boolean, move_locked_pve boolean
           )
           RETURNING *`,
          [JSON.stringify(marchPayload)],
        ),
      );
      const insertedById = new Map(insRes.rows.map((row) => [row.id, row]));

      const eventPayload = pendingInserts.map((p) => {
        const march = insertedById.get(p.id)!;
        return {
          account_id: accountId,
          city_id: snap.cityId,
          build_id: march.id,
          type: EventType.MARCH_STARTED,
          initiator: role,
          detail: {
            x: p.item.x,
            y: p.item.y,
            troops: p.item.troops,
            purpose: p.purpose,
            task: p.item.task,
            targetCityId: null,
            arriveAt: march.arrive_at.toISOString(),
            ...(p.heroId ? { heroId: p.heroId, heroName: p.heroName } : {}),
          },
        };
      });
      await client.query(
        `INSERT INTO events (account_id, city_id, build_id, type, initiator, detail)
         SELECT r.account_id, r.city_id, r.build_id, r.type, r.initiator, r.detail
         FROM jsonb_to_recordset($1::jsonb) AS r(
           account_id uuid, city_id uuid, build_id uuid, type text, initiator text, detail jsonb
         )`,
        [JSON.stringify(eventPayload)],
      );

      await client.query('COMMIT');
      insertedMarches = pendingInserts.map((p) => insertedById.get(p.id)!);
      for (const p of pendingInserts) {
        results[p.index] = { index: p.index, ok: true, march: marchView(insertedById.get(p.id)!) };
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  if (results.length === 0) {
    return;
  }

  addMetric('ok_count', acceptedCount);
  addMetric('fail_count', items.length - acceptedCount);

  const cityState = needsCityState ? await loadMarchErrorCity(readPoolOf(ctx), accountId, errorCityId) : undefined;
  await phase('response_ms', async () => {
    respondOk(ctx.registry, conn, op, seq, {
      results,
      ...(cityState ? { city: cityState } : {}),
    });
    for (const march of insertedMarches) {
      ctx.registry.broadcast(
        accountId,
        { op: Op.PUSH_MARCH_STATE, push: true, data: { reason: 'march_started', march: marchView(march) } },
        conn,
      );
    }
  });
}
