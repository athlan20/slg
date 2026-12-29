import { marchStage, marchInternal } from './march-diagnostics';
import { phase } from '../../common/src/perf';
// 世界地图协议的处理逻辑：GET_WORLD_MAP / GET_TILE / MARCH（v12 起）。RECALL_GARRISON 见 handlers-recall.ts。
// 协议分发见 handlers.ts。共同约定：
// - 出征与召回在事务内先锁城池行（cities → world_tiles 的全局锁序，与 Worker 一致）、
//   懒结算生产（产量含野地加成）后按最新状态校验；
// - 出征目标本期限野地（无主或本账号占领）与 NPC 城池；玩家城池与他人占领地块随
//   「玩家对抗」阶段开放，当前返回 TARGET_NOT_ATTACKABLE；
// - v16 出征任务（MARCH.task，缺省 plunder）：野地掠夺 / 占领（占领上限 = 官府等级，
//   发起时初核 TERRITORY_LIMIT，Worker 到达复核）；NPC 城掠夺或占领（v24 AISLG-58：
//   占领变分城，资格见 common/src/branch-city.ts）；掠夺冷却（野地 18 / NPC 城 24 小时）（plundered_at，
//   发起时校验 PLUNDER_COOLDOWN，Worker 到达在锁内复核）。
// - v24：城池类协议可选 data.cityId 指定出发城（分发层经 city-scope 带入快照加锁）。

import pg from 'pg';
import {
  Op,
  EventType,
  RESOURCE_KEYS,
  TROOP_KINDS,
  type InitiatorRole,
  type MarchTask,
  type Resources,
  type TroopKind,
} from '../../common/src/protocol';
import { insertEvent } from '../../common/src/events';
import {
  WORLD_SIZE,
  DEFAULT_MAP_WINDOW,
  MAX_MAP_WINDOW,
  clampMapWindow,
  inWorld,
  marchTravelSeconds,
} from '../../common/src/world';
import { plunderCooldownMs } from '../../common/src/plunder';
import type { TileRow } from '../../common/src/world-db';
import { readIntInRange, respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';
import { loadFogTileDetail, loadFogWindow, withFogRequest } from './fog-view';
import { loadVisibleMarches } from './fog-enemy-marches';
import { loadMarchErrorCity } from './march-error-city';
import { marchView, type MarchRow } from './views';
import { lockCityForMarch } from './march-city-lock';
import { readPoolOf } from './pool-config';
import { currentCityId } from './city-scope';
import { cityMarchQueueKey, runInCityMarchQueue } from './city-action-queue';
import { canDeployMore, stationPercent } from '../../common/src/building-effects';
import { famousMarchPercent } from '../../common/src/famous-effects';
import { checkHeroMarchable } from './handlers-hero';
import type { AccountHeroRow } from '../../common/src/hero-db';
import { cargoOverCapacity } from '../../common/src/transport';
import { loadActiveDecree } from '../../common/src/luoyang-db';
import { decreeMarchSpeedPercent } from '../../common/src/luoyang';
import { carryingPercent, marchingPercent } from '../../common/src/tech';
import { resolveIntercept, resolveMarchTarget } from './march-target';
import { breakNewbieProtection, insertAttackWarning, pushAttackWarning } from './pvp';
import { blindEligibleTask, cellVisibility } from './fog-march';
import { getFogEnabled } from '../../common/src/fog-config';
import { moveAttackAllowed } from './move-city-march';
import { cityDispatchBlockedSeconds } from './stratagem-target';

/** 出征目标校验拒绝时，仅本城状态相关限制才需要附带城池快照（AISLG-323）：
 *  目标冷却 / 保护 / 不可攻类拒绝跳过二次 loadCityState，避免高频空打放大写池拥堵。 */
const CITY_STATE_TARGET_REJECTS = new Set([
  'TERRITORY_LIMIT', 'TERRITORY_TOTAL_LIMIT',
  'GOVERNMENT_TOO_LOW',
  'BRANCH_LIMIT',
  'TARGET_LEVEL_TOO_HIGH',
  'FAMOUS_LIMIT',
]);

export function marchTargetRejectNeedsCityState(reason: string | undefined): boolean {
  return reason !== undefined && CITY_STATE_TARGET_REJECTS.has(reason);
}

/**
 * 窗口式地图查询的窗口解析（GET_WORLD_MAP / GET_VISIBLE_MARCHES 共用）：
 * w/h 越界视为未提供（取缺省），不钳制放大（v17）；x/y 缺省按主城居中折算，再按世界边界钳制。
 */
export async function resolveMapWindow(
  pool: pg.Pool,
  accountId: string,
  data: Record<string, unknown> | undefined,
): Promise<{ x: number; y: number; w: number; h: number }> {
  const width = readIntInRange(data, 'w', 1, MAX_MAP_WINDOW, DEFAULT_MAP_WINDOW);
  const height = readIntInRange(data, 'h', 1, MAX_MAP_WINDOW, DEFAULT_MAP_WINDOW);
  const originX = Number.isInteger(data?.x) ? (data?.x as number) : undefined;
  const originY = Number.isInteger(data?.y) ? (data?.y as number) : undefined;
  if (originX !== undefined && originY !== undefined) {
    return clampMapWindow(originX, originY, width, height);
  }
  const city = await pool.query(
    `SELECT x, y FROM cities WHERE account_id = $1 ORDER BY created_at LIMIT 1`,
    [accountId],
  );
  const row = city.rows[0] as { x: number | null; y: number | null } | undefined;
  const center = Math.floor(WORLD_SIZE / 2);
  const cx = row?.x ?? center;
  const cy = row?.y ?? center;
  return clampMapWindow(cx - Math.floor(width / 2), cy - Math.floor(height / 2), width, height);
}

/** GET_WORLD_MAP：窗口式地图查询；缺省以主城为中心 DEFAULT_MAP_WINDOW×DEFAULT_MAP_WINDOW */
export async function handleGetWorldMap(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const pool = readPoolOf(ctx);
  const window = await resolveMapWindow(pool, conn.accountId as string, data);
  // v92（AISLG-224）：战争迷雾裁剪（开关关闭时原样返回，fog = visible）
  const tiles = await loadFogWindow(pool, conn.accountId as string, window.x, window.y, window.w, window.h);
  respondOk(ctx.registry, conn, op, seq, {
    size: WORLD_SIZE,
    x: window.x,
    y: window.y,
    w: window.w,
    h: window.h,
    // v97（AISLG-232）：界面上要说明「望楼在迷雾关闭时不产生视野效果」，这里给出开关的当前值
    fogEnabled: getFogEnabled(),
    tiles,
  });
}

/**
 * GET_VISIBLE_MARCHES（op 152，v96，AISLG-230）：窗口内、查看者实时视野里的他人部队。
 * 玩家与 Agent 同一接口、同一套裁剪（只认登录账号，不看 role）；fog_enabled 关闭时返回空数组，
 * 不报错、不碰任何迷雾表（与 GET_WORLD_MAP 同口径）。
 */
export async function handleGetVisibleMarches(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const accountId = conn.accountId as string;
  if (!getFogEnabled()) {
    respondOk(ctx.registry, conn, op, seq, { serverTime: new Date().toISOString(), marches: [] });
    return;
  }
  const pool = readPoolOf(ctx);
  const window = await resolveMapWindow(pool, accountId, data);
  const payload = await withFogRequest(pool, accountId, async (req) => {
    const marches = await loadVisibleMarches(req.client, {
      accountId,
      sources: req.sources,
      window,
      now: req.now,
    });
    return { serverTime: req.now.toISOString(), marches };
  });
  respondOk(ctx.registry, conn, op, seq, payload);
}

/** GET_TILE：单格详情（野地收益预览 / NPC 城池驻军与库存） */
export async function handleGetTile(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const x = data?.x;
  const y = data?.y;
  if (!inWorld(x as number, y as number)) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  // v92（AISLG-224）：未探索的格返回 TILE_UNEXPLORED（不泄露任何地块信息）
  const result = await loadFogTileDetail(readPoolOf(ctx), conn.accountId as string, x as number, y as number);
  if (result.kind === 'missing') {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  if (result.kind === 'unexplored') {
    respondError(ctx.registry, conn, op, seq, 'TILE_UNEXPLORED');
    return;
  }
  respondOk(ctx.registry, conn, op, seq, { tile: result.detail });
}

/** MARCH：从主城派出部队（扣减城内驻军），到达后由 Worker 结算（v16：task 缺省 plunder） */
export async function handleMarch(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  x: number,
  y: number,
  troops: Partial<Record<TroopKind, number>>,
  task: MarchTask,
  cargo: Resources | null = null,
  targetId: string | null = null,
  heroId: string | null = null,
): Promise<void> {
  const accountId = conn.accountId as string;
  const role = conn.role as InitiatorRole;
  await runInCityMarchQueue(cityMarchQueueKey(accountId, currentCityId()), async () => {
  marchStage('connect');
  const client = await ctx.pool.connect();
  try {
    marchStage('begin');
    await client.query('BEGIN');
    // 锁序：cities → world_tiles（与 Worker 一致，避免死锁环）
    marchStage('city');
    const snap = await lockCityForMarch(client, accountId);
    marchStage('city');
    if (!snap) {
      await client.query('ROLLBACK');
      marchInternal('city_missing');
      respondError(ctx.registry, conn, op, seq, 'INTERNAL');
      return;
    }
    if (snap.x === null || snap.y === null) {
      // 主城没有地块坐标属世界分配异常（世界占满的占位边界），无法计算行军
      await client.query('ROLLBACK');
      marchInternal('coordinates_missing');
      respondError(ctx.registry, conn, op, seq, 'INTERNAL');
      return;
    }
    marchStage('check');
    const dbNow = snap.dbNow;
    const card = await client.query(
      `SELECT item_truce_until FROM accounts WHERE id = $1 AND item_truce_city_id = $2 AND item_truce_until > clock_timestamp()`,
      [accountId, snap.cityId],
    );
    const cardUntil: Date | undefined = card.rows[0]?.item_truce_until;
    // v86（AISLG-211）：中了十面埋伏的城不能派出任何部队（出征 / 调兵 / 运输 / 侦察 / 协防；召回不受影响）
    const ambushLeft = await cityDispatchBlockedSeconds(client, snap.cityId, dbNow);
    if (ambushLeft !== null) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'CITY_AMBUSHED', { retryAfterSeconds: ambushLeft });
      return;
    }
    // v30（AISLG-80）：本城在外部队数已达校场等级 → 拒绝新的出征（已在外的不受影响）
    // v117（AISLG-269）：上限 = max(1, min(校场等级, 官府等级))，v130（AISLG-297）：扩大 5 倍（保底 5 支）
    if (!canDeployMore(snap.deployCount, snap.levels.parade_ground, snap.levels.government)) {
      await client.query('ROLLBACK');
      const cityState = await loadMarchErrorCity(client, accountId);
      respondError(ctx.registry, conn, op, seq, 'DEPLOY_LIMIT', cityState ? { city: cityState } : undefined);
      return;
    }
    // 截击的坐标只用于校验移动路线，不读取该格的归属。
    marchStage('target');
    const tileRes = targetId ? null : await client.query(`SELECT * FROM world_tiles WHERE x = $1 AND y = $2 FOR UPDATE`, [x, y]);
    const tile = (tileRes?.rows[0] ?? null) as TileRow | null;
    const moveLock = snap.moveLock;
    const fogEligible = !targetId && blindEligibleTask(task) && inWorld(x, y);
    const lockDenied = moveLock && !targetId && !(await moveAttackAllowed(client, accountId, tile, task));
    let target = lockDenied
      ? { purpose: null }
      : targetId
        ? await phase('target_ms', () => resolveIntercept(client, targetId, x, y, dbNow))
        : await phase('target_ms', () => resolveMarchTarget(client, accountId, snap.cityId, tile, task, snap.levels.government, dbNow));
    const visibility = !target.purpose && fogEligible ? await phase('visibility_ms', () => cellVisibility(client, accountId, x, y, dbNow)) : 'visible';
    const fogDenied = visibility === 'unknown' || (moveLock !== null && visibility === 'explored');
    if (lockDenied && !fogDenied) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'MOVE_CITY_ATTACK_LOCK', moveLock);
      return;
    }
    if (!fogDenied && cardUntil && (target.pvp || target.purpose === 'transfer' || target.purpose === 'transport' || target.purpose === 'assist' ||
      (!targetId && tile?.owner_city_id && (tile.kind === 'city' || tile.kind === 'wilderness') &&
       !(await client.query('SELECT 1 FROM cities WHERE id = $1 AND account_id = $2', [tile.owner_city_id, accountId])).rowCount))) {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, 'SELF_TRUCE_ACTIVE', {
        until: cardUntil.toISOString(),
        retryAfterSeconds: Math.max(1, Math.ceil((cardUntil.getTime() - dbNow.getTime()) / 1000)),
      });
      return;
    }
    if (fogDenied) {
      // 盲打被拒也照常出发，不带 PvP 标记。到达时安全返程。
      target = { purpose: task };
    }
    if (!target.purpose) {
      await client.query('ROLLBACK');
      const cityState = marchTargetRejectNeedsCityState(target.reason)
        ? await loadMarchErrorCity(client, accountId)
        : null;
      // v22（AISLG-43）：掠夺冷却附 retryAfterSeconds（冷却截止 − 当前时刻，客户端睡满即重发）
      const cooldownLeft =
        target.reason === 'PLUNDER_COOLDOWN' && tile?.plundered_at
          ? {
              retryAfterSeconds: Math.max(
                1,
                Math.ceil((new Date(tile.plundered_at).getTime() + plunderCooldownMs(tile.kind) - dbNow.getTime()) / 1000),
              ),
            }
          : undefined;
      // v38（AISLG-122）/ v39（AISLG-123）：保护 / 免战类拒绝附 until 与 retryAfterSeconds
      //（NEWBIE_PROTECTED / TARGET_IN_TRUCE / SELF_TRUCE_ACTIVE / TILE_PROTECTED），告诉进攻方原因与剩余时间
      const protectionLeft =
        target.protectedUntil &&
        (target.reason === 'NEWBIE_PROTECTED' || target.reason === 'TARGET_IN_TRUCE' || target.reason === 'SELF_TRUCE_ACTIVE' || target.reason === 'TILE_PROTECTED')
          ? {
              until: target.protectedUntil.toISOString(),
              retryAfterSeconds: Math.max(1, Math.ceil((target.protectedUntil.getTime() - dbNow.getTime()) / 1000)),
            }
          : undefined;
      // v111（AISLG-259）：名城到期封禁中——给出封禁截止（bannedUntil）与剩余秒数，客户端据此提示「到某时再来占」
      const famousBan =
        target.reason === 'FAMOUS_BANNED' && target.bannedUntil
          ? {
              bannedUntil: target.bannedUntil.toISOString(),
              retryAfterSeconds: Math.max(1, Math.ceil((target.bannedUntil.getTime() - dbNow.getTime()) / 1000)),
            }
          : undefined;
      const data = { ...(cityState ? { city: cityState } : {}), ...cooldownLeft, ...protectionLeft, ...(target.nobility ? { nobility: target.nobility } : {}), ...(target.luoyangNextOpenAt ? { nextOpenAt: target.luoyangNextOpenAt.toISOString(), retryAfterSeconds: Math.max(1, Math.ceil((target.luoyangNextOpenAt.getTime() - dbNow.getTime()) / 1000)) } : {}), ...(famousBan ?? {}) };
      respondError(ctx.registry, conn, op, seq, target.reason ?? 'TARGET_NOT_ATTACKABLE', Object.keys(data).length ? data : undefined);
      return;
    }
    // v36（AISLG-114）：随队武将校验（属于本账号、未重伤 / 欠饷 / 随行、未任城守）
    let marchHero: AccountHeroRow | null = null;
    if (heroId) {
      marchStage('hero');
      const verdict = await phase('hero_ms', () => checkHeroMarchable(client, accountId, heroId));
      if (!verdict.ok) {
        await client.query('ROLLBACK');
        const cityState = await loadMarchErrorCity(client, accountId);
        respondError(ctx.registry, conn, op, seq, verdict.code, cityState ? { city: cityState } : undefined);
        return;
      }
      marchHero = verdict.hero;
    }
    marchStage('army');
    // 城内驻军逐兵种校验并扣减
    for (const kind of TROOP_KINDS) {
      const want = troops[kind] ?? 0;
      if (want > (snap.army[kind] ?? 0)) {
        await client.query('ROLLBACK');
        const cityState = await loadMarchErrorCity(client, accountId);
        respondError(ctx.registry, conn, op, seq, 'INSUFFICIENT_TROOPS', cityState ? { city: cityState } : undefined);
        return;
      }
    }
    // v26（AISLG-79）运输：货物不超编队负重、出发城资源够付，发起即从出发城扣除
    if (cargo) {
      const verdict = cargoOverCapacity(cargo, troops, carryingPercent(snap.techs))
        ? 'CARGO_OVER_CAPACITY'
        : RESOURCE_KEYS.some((key) => cargo[key] > snap.resources[key])
          ? 'INSUFFICIENT_RESOURCES'
          : null;
      if (verdict) {
        await client.query('ROLLBACK');
        const cityState = await loadMarchErrorCity(client, accountId);
        respondError(ctx.registry, conn, op, seq, verdict, cityState ? { city: cityState } : undefined);
        return;
      }
      await client.query(
        `UPDATE cities SET gold = gold - $2, wood = wood - $3, food = food - $4, stone = stone - $5, iron = iron - $6
         WHERE id = $1`,
        [snap.cityId, cargo.gold, cargo.wood, cargo.food, cargo.stone, cargo.iron],
      );
    }
    const deductEntries = Object.entries(troops).filter(([, count]) => (count ?? 0) > 0) as Array<[string, number]>;
    if (deductEntries.length > 0) {
      await client.query(
        `UPDATE city_army ca
         SET count = ca.count - v.cnt, updated_at = now()
         FROM unnest($2::text[], $3::int[]) AS v(troop, cnt)
         WHERE ca.city_id = $1 AND ca.troop = v.troop`,
        [snap.cityId, deductEntries.map(([kind]) => kind), deductEntries.map(([, count]) => count)],
      );
      await client.query(`DELETE FROM city_army WHERE city_id = $1 AND count <= 0`, [snap.cityId]);
    }
    // 行军时长按编队最慢兵种折算（v13：斥候 ×2、轻骑兵 ×1.5，其余基准）
    // v30（AISLG-83）：驿站只加速自己城池之间的调兵 / 运输（出发城驿站等级，每级 +10%）
    // v62（AISLG-166）：出发城为许昌时，自己城池之间的调兵 / 运输行军速度另 +20%（与驿站加算）
    const selfCityMarch = target.purpose === 'transfer' || target.purpose === 'transport';
    const selfCityBonus = selfCityMarch ? stationPercent(snap.levels.post_station) + famousMarchPercent(snap.effectName) : 0;
    const decree = await loadActiveDecree(client, accountId);
    const decreeSpeed = decreeMarchSpeedPercent(decree?.kind ?? null, decree?.until ?? null, new Date());
    const travel = marchTravelSeconds(snap.x, snap.y, x, y, troops, marchingPercent(snap.techs) + selfCityBonus + decreeSpeed);
    const arriveMs = dbNow.getTime() + travel * 1000;
    // v35（AISLG-112）：截击「到了先埋伏」——目标路线与时刻表固定，出发即可算出接战时刻 =
    // max(到达时刻, 目标进入选定格相邻范围的时刻)，Worker 按该时刻结算；提前到达的部队
    // 原地埋伏（记 ambush_at）。到达时目标已走出范围（太晚）不顺延，照旧扑空
    let engageMs = arriveMs;
    let ambushMs: number | null = null;
    if (target.purpose === 'intercept' && target.interceptWindow && arriveMs < target.interceptWindow.to) {
      engageMs = Math.max(arriveMs, target.interceptWindow.from);
      ambushMs = arriveMs < target.interceptWindow.from ? arriveMs : null;
    }
    marchStage('insert');
    const ins = await client.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, arrive_at, cargo, target_id, ambush_at, hero_id, fog_denied, move_locked_pve)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'marching', $7, $8, $9::jsonb, $10, $11, $12, $13, $14)
       RETURNING *`,
      [
        accountId, snap.cityId, x, y, JSON.stringify(troops), target.purpose, role,
        new Date(engageMs).toISOString(), cargo ? JSON.stringify(cargo) : null, targetId,
        ambushMs !== null ? new Date(ambushMs).toISOString() : null, marchHero ? marchHero.id : null, fogDenied,
        moveLock !== null && (target.purpose === 'plunder' || target.purpose === 'occupy'),
      ],
    );
    const march = ins.rows[0] as MarchRow;
    marchStage('event');
    await insertEvent(client, {
      accountId,
      cityId: snap.cityId,
      buildId: march.id,
      type: EventType.MARCH_STARTED,
      initiator: role,
      detail: {
        x, y, troops, purpose: target.purpose,
        task: target.purpose === 'plunder' || target.purpose === 'occupy' ? task : null,
        targetCityId: target.targetCityId ?? null,
        ...(cargo ? { cargo } : {}),
        ...(targetId ? { targetId } : {}),
        arriveAt: march.arrive_at.toISOString(),
        ...(march.ambush_at ? { ambushAt: march.ambush_at.toISOString() } : {}),
        ...(marchHero ? { heroId: marchHero.id, heroName: marchHero.name } : {}),
      },
    });
    // v38（AISLG-122）/ v39（AISLG-123）：打玩家的出征（掠夺城池 / 抢占野地）——给守方写
    // 来袭预警事件（提交后推送在线连接）；攻方处于新手保护期则因主动进攻立即失效
    const warnings: Array<{ accountId: string; detail: Record<string, unknown> }> = [];
    if (target.pvp) {
      const targetCity = await client.query(
        `SELECT a.username, c.name AS city_name FROM cities c JOIN accounts a ON a.id = c.account_id WHERE c.id = $1`,
        [target.pvp.targetCityId],
      );
      const row = targetCity.rows[0] as { username: string; city_name: string } | undefined;
      const namingRes = await client.query(
        `SELECT a.username, c.name AS city_name FROM cities c JOIN accounts a ON a.id = c.account_id WHERE c.id = $1`,
        [snap.cityId],
      );
      const naming = namingRes.rows[0] as { username: string; city_name: string } | undefined;
      if (row && naming) {
        const detail = await insertAttackWarning(
          client, march, troops,
          {
            accountId: target.pvp.targetAccountId,
            cityId: target.pvp.targetCityId,
            cityName: row.city_name,
            // 城池目标：x/y = 城池坐标；野地目标：x/y = 地块坐标 + 地形与等级
            x: march.x,
            y: march.y,
            kind: target.pvp.kind,
            terrain: target.pvp.terrain ?? null,
            level: target.pvp.level ?? 0,
          },
          { username: naming.username, cityId: snap.cityId, cityName: naming.city_name },
        );
        warnings.push({ accountId: target.pvp.targetAccountId, detail });
        // v74（AISLG-194）：城池被来袭时，驻扎在该城的协防方也收到同一份预警
        if (target.pvp.kind === 'city') {
          const assistRes = await client.query(
            `SELECT account_id FROM city_assist WHERE city_id = $1 AND account_id <> $2`,
            [target.pvp.targetCityId, target.pvp.targetAccountId],
          );
          for (const assist of assistRes.rows as Array<{ account_id: string }>) {
            await insertEvent(client, {
              accountId: assist.account_id,
              cityId: target.pvp.targetCityId,
              buildId: march.id,
              type: EventType.PLAYER_ATTACK_WARNING,
              initiator: null,
              detail,
            });
            warnings.push({ accountId: assist.account_id, detail });
          }
        }
      }
      await breakNewbieProtection(
        client,
        accountId,
        target.purpose === 'occupy' ? 'occupy' : 'plunder',
        { username: row?.username ?? '', x: march.x, y: march.y },
        role,
      );
    }
    marchStage('commit');
    await client.query('COMMIT');

    marchStage('response');
    const view = marchView(march);
    respondOk(ctx.registry, conn, op, seq, { march: view });
    ctx.registry.broadcast(
      accountId,
      { op: Op.PUSH_MARCH_STATE, push: true, data: { reason: 'march_started', march: view } },
      conn,
    );
    for (const warning of warnings) {
      pushAttackWarning(ctx, warning.accountId, warning.detail);
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  });
}
