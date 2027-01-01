// Worker 的探索结算（AISLG-224 第二步 / AISLG-374 分片预算与积压监测）：
// - 返程（purpose = return）不写入探索、不生成简报，仅按条数上限 + SKIP LOCKED 分批补标 fog_recorded_at；
// - 去程（purpose <> return）按时间预算与条数上限分片领取，逐条独立原子事务 + lock_timeout；
// - 单条失败进入内存退避表，不阻塞后续健康记录；进程重启后从 DB 自动恢复；
// - 低开销记录耗时、进度、慢单笔 vs 整批超时、失败分类和最老待处理时长。
import pg from 'pg';
import { diagLogThrottled } from '../../common/src/diag-log';
import {
  collectRouteBandCoords,
  recordMarchExploration,
  resolveExplorationRadius,
  type ExplorationTrip,
} from '../../common/src/fog-record';
import { markRoute, walkedFractionOf, walkedRoute } from '../../common/src/fog';
import { readFogBits, syncSeenTiles, type Coord } from '../../common/src/fog-db';
import {
  DEFAULT_FOG_OPTIONS,
  FogBackoffMap,
  classifyFogError,
  type FogBacklogSnapshot,
  type FogErrorKind,
  type FogSliceResult,
  type FogStopReason,
  type FogTickOptions,
} from './fog-queue';

export { DEFAULT_FOG_OPTIONS, FogBackoffMap, classifyFogError } from './fog-queue';
export type { FogBacklogSnapshot, FogErrorKind, FogSliceResult, FogStopReason, FogTickOptions } from './fog-queue';

const DIAG_LOG_WINDOW_MS = 10_000;

const backoff = new FogBackoffMap();
let lastBacklog: FogBacklogSnapshot | null = null;

/** 清理进程内退避与积压缓存（换季重置或测试隔离时调用） */
export function resetFogBackoff(): void {
  backoff.clear();
  lastBacklog = null;
}

/** 处理一轮迷雾探索分片；返回本轮真正写入探索的去程行军数（保持既有调用签名兼容） */
export async function processFogExploration(pool: pg.Pool, options?: FogTickOptions): Promise<number> {
  const result = await processFogExplorationSlice(pool, options);
  return result.outboundRecorded;
}

/** 处理一轮迷雾探索分片并返回详细统计 */
export async function processFogExplorationSlice(pool: pg.Pool, options?: FogTickOptions): Promise<FogSliceResult> {
  const budgetMs = options?.budgetMs ?? DEFAULT_FOG_OPTIONS.budgetMs;
  const outboundLimit = options?.outboundLimit ?? DEFAULT_FOG_OPTIONS.outboundLimit;
  const returnLimit = options?.returnLimit ?? DEFAULT_FOG_OPTIONS.returnLimit;
  const slowItemMs = options?.slowItemMs ?? DEFAULT_FOG_OPTIONS.slowItemMs;
  const lockTimeoutMs = options?.lockTimeoutMs ?? DEFAULT_FOG_OPTIONS.lockTimeoutMs;
  const retryBaseMs = options?.retryBaseMs ?? DEFAULT_FOG_OPTIONS.retryBaseMs;
  const retryMaxMs = options?.retryMaxMs ?? DEFAULT_FOG_OPTIONS.retryMaxMs;
  const backlogProbeMs = options?.backlogProbeMs ?? DEFAULT_FOG_OPTIONS.backlogProbeMs;
  const nowMs = options?.nowMs ?? (() => Date.now());
  const perfNow = options?.perfNow ?? (() => performance.now());

  const sliceStart = perfNow();
  const elapsed = () => Math.max(0, perfNow() - sliceStart);
  const errorCounts: Partial<Record<FogErrorKind, number>> = {};

  let returnBackfilled = 0;
  let returnMs = 0;
  if (returnLimit > 0) {
    const rStart = perfNow();
    try {
      returnBackfilled = await backfillReturns(pool, returnLimit, lockTimeoutMs);
    } catch (err) {
      const kind = classifyFogError(err);
      errorCounts[kind] = (errorCounts[kind] ?? 0) + 1;
      diagLogThrottled('fog-return-err', DIAG_LOG_WINDOW_MS, 'fog',
        `phase=return_backfill kind=${kind}`, 'error');
    }
    returnMs = Math.max(0, perfNow() - rStart);
  }

  let outboundSelected = 0;
  let outboundAttempted = 0;
  let outboundRecorded = 0;
  let outboundSkipped = 0;
  let outboundFailed = 0;
  let slowItems = 0;
  let maxItemMs = 0;
  let budgetExceeded = false;
  let stopReason: FogStopReason = 'idle';

  const deferred = backoff.deferredIds(nowMs());

  if (elapsed() >= budgetMs) {
    budgetExceeded = true;
    stopReason = 'budget';
  } else if (outboundLimit > 0) {
    const pendingRows = await fetchPendingOutbound(pool, outboundLimit, deferred);
    outboundSelected = pendingRows.length;
    const bitsCache = new Map<string, Uint8Array | null>();
    const radiusCache = new Map<string, number>();

    const runSingleItem = async (marchId: string, accountId: string): Promise<void> => {
      outboundAttempted += 1;
      const itemStart = perfNow();
      try {
        const recorded = await recordOne(pool, marchId, lockTimeoutMs);
        backoff.recordSuccess(marchId);
        if (recorded) {
          outboundRecorded += 1;
          // 慢路径可能已初始化或扩展 fog_explored，清掉切片缓存让后续同账号行军复用最新位图
          bitsCache.delete(accountId);
        } else {
          outboundSkipped += 1;
        }
      } catch (err) {
        outboundFailed += 1;
        const kind = classifyFogError(err);
        errorCounts[kind] = (errorCounts[kind] ?? 0) + 1;
        const delayMs = backoff.recordFailure(marchId, nowMs(), retryBaseMs, retryMaxMs);
        diagLogThrottled('fog-item-err', DIAG_LOG_WINDOW_MS, 'fog',
          `phase=record_one kind=${kind} march=${marchId} retry_ms=${delayMs}`, 'error');
      } finally {
        const itemMs = Math.max(0, perfNow() - itemStart);
        if (itemMs > maxItemMs) maxItemMs = itemMs;
        if (itemMs >= slowItemMs) {
          slowItems += 1;
          diagLogThrottled('fog-slow-item', DIAG_LOG_WINDOW_MS, 'fog',
            `kind=slow_single march=${marchId} item_ms=${Math.round(itemMs)} budget_ms=${budgetMs}`, 'warn');
        }
      }
    };

    const getBits = async (accountId: string): Promise<Uint8Array | null> => {
      if (!bitsCache.has(accountId)) {
        bitsCache.set(accountId, await readFogBits(pool, accountId));
      }
      return bitsCache.get(accountId) ?? null;
    };

    const getRadius = async (row: PendingOutboundRow): Promise<number> => {
      const hasScout = ((row.troops ?? {}).scout ?? 0) > 0;
      if (!hasScout) {
        return resolveExplorationRadius(pool, row.account_id, {});
      }
      if (!radiusCache.has(row.account_id)) {
        radiusCache.set(row.account_id, await resolveExplorationRadius(pool, row.account_id, row.troops ?? {}));
      }
      return radiusCache.get(row.account_id)!;
    };

    const tryBuildFastItem = async (row: PendingOutboundRow): Promise<FastOutboundItem | null> => {
      if (row.hx === null || row.hy === null) return null;
      const bits = await getBits(row.account_id);
      if (bits === null) return null;
      const radius = await getRadius(row);
      const fraction = walkedFractionOf(row.started_at.getTime(), row.arrive_at.getTime(), row.resolved_at.getTime());
      const route = walkedRoute(row.hx, row.hy, row.x, row.y, fraction);
      if (markRoute(new Uint8Array(bits), route, radius).length > 0) {
        return null;
      }
      return { row, route, radius };
    };

    let idx = 0;
    while (idx < pendingRows.length) {
      if (elapsed() >= budgetMs) {
        budgetExceeded = true;
        stopReason = 'budget';
        break;
      }
      const firstRow = pendingRows[idx];
      const firstFast = await tryBuildFastItem(firstRow);
      if (!firstFast) {
        idx += 1;
        await runSingleItem(firstRow.id, firstRow.account_id);
        continue;
      }
      // 合并同账号连续的无新区块行军为单次事务（AISLG-409）：跳过主城与位图行锁、合并快照刷新与 COMMIT
      const group: FastOutboundItem[] = [firstFast];
      idx += 1;
      while (idx < pendingRows.length && pendingRows[idx].account_id === firstRow.account_id) {
        const nextFast = await tryBuildFastItem(pendingRows[idx]);
        if (!nextFast) break;
        group.push(nextFast);
        idx += 1;
      }
      const batchStart = perfNow();
      try {
        const recordedCount = await recordFastBatch(pool, firstRow.account_id, group, lockTimeoutMs);
        outboundAttempted += group.length;
        outboundRecorded += recordedCount;
        outboundSkipped += group.length - recordedCount;
        for (const item of group) {
          backoff.recordSuccess(item.row.id);
        }
        const batchMs = Math.max(0, perfNow() - batchStart);
        if (batchMs > maxItemMs) maxItemMs = batchMs;
        if (batchMs >= slowItemMs) {
          slowItems += 1;
          diagLogThrottled('fog-slow-item', DIAG_LOG_WINDOW_MS, 'fog',
            `kind=slow_fast_batch account=${firstRow.account_id} count=${group.length} item_ms=${Math.round(batchMs)} budget_ms=${budgetMs}`, 'warn');
        }
      } catch {
        // 批量快路径遇锁争用等异常时回退逐条处理，保证单笔故障隔离与退避计数准确
        for (const item of group) {
          if (elapsed() >= budgetMs) {
            budgetExceeded = true;
            stopReason = 'budget';
            break;
          }
          await runSingleItem(item.row.id, item.row.account_id);
        }
      }
    }
    if (!budgetExceeded && outboundAttempted >= outboundLimit) {
      stopReason = 'limit';
    }
  }

  const probeNow = nowMs();
  if (
    elapsed() < budgetMs &&
    (!lastBacklog || probeNow - lastBacklog.sampledAtMs >= backlogProbeMs)
  ) {
    try {
      lastBacklog = await probeFogBacklog(pool, probeNow);
    } catch {
      // 积压探测只用于观测，失败不影响主流程
    }
  }

  const elapsedMs = Math.round(elapsed() * 100) / 100;
  const result: FogSliceResult = {
    elapsedMs,
    budgetMs,
    budgetExceeded,
    stopReason,
    returnBackfilled,
    returnMs: Math.round(returnMs * 100) / 100,
    outboundSelected,
    outboundAttempted,
    outboundRecorded,
    outboundSkipped,
    outboundFailed,
    slowItems,
    maxItemMs: Math.round(maxItemMs * 100) / 100,
    retryDeferred: deferred.length,
    errorCounts,
    backlog: lastBacklog,
  };

  if (budgetExceeded || slowItems > 0 || outboundFailed > 0 || outboundRecorded > 0 || returnBackfilled > 0) {
    const b = result.backlog;
    diagLogThrottled(
      'fog-slice',
      DIAG_LOG_WINDOW_MS,
      'fog',
      `stop=${result.stopReason} budget_hit=${result.budgetExceeded ? 1 : 0}` +
        ` elapsed_ms=${Math.round(result.elapsedMs)} max_item_ms=${Math.round(result.maxItemMs)}` +
        ` slow_items=${result.slowItems} return=${result.returnBackfilled}` +
        ` return_ms=${Math.round(result.returnMs)} attempted=${result.outboundAttempted}` +
        ` recorded=${result.outboundRecorded} skipped=${result.outboundSkipped}` +
        ` failed=${result.outboundFailed} deferred=${result.retryDeferred}` +
        ` pending_outbound=${b?.pendingOutbound ?? -1} pending_return=${b?.pendingReturn ?? -1}` +
        ` oldest_pending_ms=${b?.oldestPendingMs ?? -1}`,
      result.budgetExceeded || result.slowItems > 0 ? 'warn' : 'info',
    );
  }

  return result;
}

async function backfillReturns(pool: pg.Pool, limit: number, lockTimeoutMs: number): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '${Math.max(1, Math.trunc(lockTimeoutMs))}ms'`);
    const res = await client.query(
      `WITH picked AS (
         SELECT id
         FROM marches
         WHERE purpose = 'return' AND resolved_at IS NOT NULL AND fog_recorded_at IS NULL
         ORDER BY resolved_at, id
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE marches m
       SET fog_recorded_at = now()
       FROM picked
       WHERE m.id = picked.id`,
      [limit],
    );
    await client.query('COMMIT');
    return res.rowCount ?? 0;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

interface PendingOutboundRow {
  id: string;
  account_id: string;
  from_city_id: string;
  x: number;
  y: number;
  troops: Record<string, number> | null;
  started_at: Date;
  arrive_at: Date;
  resolved_at: Date;
  hx: number | null;
  hy: number | null;
}

interface FastOutboundItem {
  row: PendingOutboundRow;
  route: Coord[];
  radius: number;
}

async function fetchPendingOutbound(
  pool: pg.Pool,
  limit: number,
  deferredIds: string[],
): Promise<PendingOutboundRow[]> {
  if (deferredIds.length === 0) {
    const res = await pool.query(
      `SELECT m.id, m.account_id, m.from_city_id, m.x, m.y, m.troops,
              m.started_at, m.arrive_at, m.resolved_at, c.x AS hx, c.y AS hy
       FROM marches m LEFT JOIN cities c ON c.id = m.from_city_id
       WHERE m.resolved_at IS NOT NULL AND m.fog_recorded_at IS NULL AND m.purpose <> 'return'
       ORDER BY m.resolved_at, m.id LIMIT $1`,
      [limit],
    );
    return res.rows as PendingOutboundRow[];
  }
  const res = await pool.query(
    `SELECT m.id, m.account_id, m.from_city_id, m.x, m.y, m.troops,
            m.started_at, m.arrive_at, m.resolved_at, c.x AS hx, c.y AS hy
     FROM marches m LEFT JOIN cities c ON c.id = m.from_city_id
     WHERE m.resolved_at IS NOT NULL AND m.fog_recorded_at IS NULL AND m.purpose <> 'return'
       AND NOT (m.id = ANY($2::uuid[]))
     ORDER BY m.resolved_at, m.id LIMIT $1`,
    [limit, deferredIds],
  );
  return res.rows as PendingOutboundRow[];
}

/**
 * 同一账号多条已探索去程行军的无锁主城合批事务（AISLG-409）：
 * 只锁 marches 行（按 id 升序防死锁），去重合并视野带坐标一次刷新 fog_seen，一次 UPDATE + COMMIT。
 */
async function recordFastBatch(
  pool: pg.Pool,
  accountId: string,
  items: readonly FastOutboundItem[],
  lockTimeoutMs: number,
): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '${Math.max(1, Math.trunc(lockTimeoutMs))}ms'`);
    const ids = items.map((item) => item.row.id);
    const lockedRes = await client.query(
      `SELECT id FROM marches
       WHERE id = ANY($1::uuid[]) AND fog_recorded_at IS NULL AND resolved_at IS NOT NULL AND purpose <> 'return'
       ORDER BY id FOR UPDATE`,
      [ids],
    );
    const lockedSet = new Set((lockedRes.rows as Array<{ id: string }>).map((r) => r.id));
    if (lockedSet.size === 0) {
      await client.query('COMMIT');
      return 0;
    }
    const coordSet = new Map<string, Coord>();
    for (const item of items) {
      if (lockedSet.has(item.row.id)) {
        collectRouteBandCoords(item.route, item.radius, coordSet);
      }
    }
    await syncSeenTiles(client, accountId, [...coordSet.values()], new Date());
    const lockedIds = [...lockedSet];
    await client.query(`UPDATE marches SET fog_recorded_at = now() WHERE id = ANY($1::uuid[])`, [lockedIds]);
    await client.query('COMMIT');
    return lockedIds.length;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function probeFogBacklog(pool: pg.Pool, nowMs: number): Promise<FogBacklogSnapshot> {
  const res = await pool.query(
    `SELECT
       count(*) FILTER (WHERE purpose = 'return')::int AS pending_return,
       count(*) FILTER (WHERE purpose <> 'return')::int AS pending_outbound,
       min(resolved_at) AS oldest_resolved_at
     FROM marches
     WHERE resolved_at IS NOT NULL AND fog_recorded_at IS NULL`,
  );
  const row = res.rows[0] as {
    pending_return: number;
    pending_outbound: number;
    oldest_resolved_at: Date | null;
  };
  const oldestPendingMs = row.oldest_resolved_at ? Math.max(0, nowMs - row.oldest_resolved_at.getTime()) : 0;
  return {
    pendingReturn: row.pending_return ?? 0,
    pendingOutbound: row.pending_outbound ?? 0,
    oldestPendingMs,
    sampledAtMs: nowMs,
  };
}

async function recordOne(pool: pg.Pool, marchId: string, lockTimeoutMs: number): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '${Math.max(1, Math.trunc(lockTimeoutMs))}ms'`);
    const res = await client.query(
      `SELECT m.id, m.account_id, m.from_city_id, m.x, m.y, m.troops, m.started_at, m.arrive_at, m.resolved_at,
              c.x AS hx, c.y AS hy
       FROM marches m JOIN cities c ON c.id = m.from_city_id
       WHERE m.id = $1 AND m.fog_recorded_at IS NULL AND m.resolved_at IS NOT NULL AND m.purpose <> 'return'
       FOR UPDATE OF m`,
      [marchId],
    );
    const row = res.rows[0] as
      | {
          id: string; account_id: string; from_city_id: string; x: number; y: number;
          troops: Record<string, number>; started_at: Date; arrive_at: Date; resolved_at: Date; hx: number | null; hy: number | null;
        }
      | undefined;
    if (!row) {
      await client.query('ROLLBACK');
      return false;
    }
    if (row.hx !== null && row.hy !== null) {
      const trip: ExplorationTrip = {
        marchId: row.id,
        accountId: row.account_id,
        fromCityId: row.from_city_id,
        homeX: row.hx,
        homeY: row.hy,
        targetX: row.x,
        targetY: row.y,
        troops: row.troops ?? {},
      };
      const fraction = walkedFractionOf(row.started_at.getTime(), row.arrive_at.getTime(), row.resolved_at.getTime());
      await recordMarchExploration(client, trip, fraction, new Date());
    }
    await client.query(`UPDATE marches SET fog_recorded_at = now() WHERE id = $1`, [marchId]);
    await client.query('COMMIT');
    return row.hx !== null && row.hy !== null;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
