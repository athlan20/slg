import { lockMarchBatchCities } from './march-city-locks';
import { trackBatch } from './batch-locks';
import type pg from 'pg';
import { errorCodeOf } from '../../common/src/db-diag';
import { diagLogThrottled } from '../../common/src/diag-log';
import { currentTrace, tracePerf, addMetric, maxMetric, phase } from '../../common/src/perf';
import { toFullArmyCounts } from '../../common/src/battle';
import type { TileRow } from '../../common/src/world-db';
import { settleOwnerCity, type MarchRow, type TileNotify } from './tick-shared';
import { newYtNotifies, publishYtNotifies, type YtNotifies } from './yt-event';
import { movingNotifyPayload, type MovingNotify } from './intercept-tick';
import { NOTIFY_CHANNEL } from '../../common/src/db';
import { settleCaravanArrival } from './market-tick';
import { settleAttackExpansionTargets, settleConquestTargets, settlePvpTarget, settleTransportTarget } from './world-tick-targets';
import { settleReturn } from './return-settle';
import { MARCH_BATCH_LIMIT, type MarchSchedule } from './march-schedule';

const LOCK_DIAG_THROTTLE_MS = 10_000;

/** 处理一批到期行军；返回结算数量。单条失败抛出，整批回滚，下个周期重试。 */
type Arrival = (
  client: pg.PoolClient, march: MarchRow, troops: ReturnType<typeof toFullArmyCounts>,
  tile: TileRow | null, settled: Awaited<ReturnType<typeof settleOwnerCity>>,
  notifies: TileNotify[], moving: MovingNotify[], yt: YtNotifies,
) => Promise<void>;

export function runMarchBatch(pool: pg.Pool, resolveArrival: Arrival, schedule?: MarchSchedule) {
  return tracePerf('march_batch', 'worker', () => {
    schedule?.beginBatch();
    const batch = processBatch(pool, resolveArrival);
    return schedule ? batch.finally(() => schedule.endBatch()) : batch;
  });
}

async function processBatch(pool: pg.Pool, resolveArrival: Arrival): Promise<number> {
  const batchStart = Date.now();
  maxMetric('pool_waiting_at_checkout', pool.waitingCount);
  if (pool.idleCount === 0 && pool.totalCount >= pool.options.max) addMetric('pool_full_checkouts', 1);
  const client = await phase('pool_ms', () => pool.connect());
  const batch = trackBatch(client);
  const start = performance.now();
  let committed = false;
  const notifies: TileNotify[] = [];
  const movingNotifies: MovingNotify[] = [];
  const yt = newYtNotifies();
  try {
    batch.setStage('begin');
    await client.query('BEGIN');
    batch.setStage('claim');
    const due = await client.query(
      `SELECT * FROM marches
       WHERE status = 'marching' AND arrive_at <= now()
       ORDER BY arrive_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [MARCH_BATCH_LIMIT],
    );
    addMetric('marches', due.rows.length);
    const trace = currentTrace();
    if (trace && due.rows.length) {
      // 领取按到达时刻排序，取最早一队在借连接前的逾期，排除本批事务和逐队处理时间。
      addMetric('start_overdue_ms', Math.max(0, batchStart - due.rows[0].arrive_at.getTime()));
      addMetric('full_batch', Number(due.rows.length === MARCH_BATCH_LIMIT));
    }
    for (const row of due.rows as MarchRow[]) {
      trace?.cities.add(row.from_city_id);
      if (row.to_city_id) trace?.cities.add(row.to_city_id);
    }
    batch.setStage('prelock');
    await lockMarchBatchCities(client, due.rows);
    let resolved = 0;
    for (const march of due.rows as MarchRow[]) {
      const item = performance.now();
      maxMetric('overdue_ms', Date.now() - march.arrive_at.getTime());
      try {
        const troops = toFullArmyCounts(march.troops ?? {});
        if (march.purpose === 'caravan') {
          batch.setStage('caravan');
          // v78（AISLG-196）：商队到达直接入账，不战斗、不锁地块
          await settleCaravanArrival(client, march);
          notifies.push({ reason: 'march_resolved', accountId: march.account_id, marchId: march.id });
          resolved += 1;
          continue;
        }
        if (march.purpose === 'return') {
          batch.setStage('return');
          await settleReturn(client, march, troops);
          notifies.push({ reason: 'march_resolved', accountId: march.account_id, marchId: march.id });
          resolved += 1;
          continue;
        }
        // 锁序与 API 一致（cities → world_tiles）：先锁出征城并结算生产，再锁目标地块。
        // 若先锁地块再锁城，会与 API 的 MARCH / RECALL（城→地块）构成死锁环。
        batch.setStage('settle_owner');
        const settled = await settleOwnerCity(client, march.from_city_id, march.arrive_at);
        if (march.purpose === 'transport') {
          batch.setStage('settle_target');
          // v26：运输目标城先于地块加锁并结算生产（锁序 出发城 → 目标城 → 地块）
          await settleTransportTarget(client, march);
        }
        if (march.purpose === 'plunder' && !march.move_locked_pve && !march.fog_denied) {
          batch.setStage('settle_target');
          // v38（AISLG-122）：掠夺目标是他人城池时，目标城同样先于地块加锁并结算生产
          // 到到达时刻（守方资源以开战时刻为准；锁序 出发城 → 目标城 → 地块，与运输一致）
          await settlePvpTarget(client, march);
        }
        if (march.purpose === 'occupy' && !march.move_locked_pve && !march.fog_denied) {
          batch.setStage('settle_target');
          // AISLG-317：目标地块是本季固定城时，占下它会加深攻方的非粮 / 人口折扣——
          // 在地块加锁前先把攻方名下其余固定分城结算到到达时刻（锁序 cities → world_tiles）
          await settleAttackExpansionTargets(client, march);
          // v40（AISLG-124）：占领目标是他人分城时，目标城与守方主城先于地块加锁并结算
          // （换主要把野地驻军 / 在外部队收回守方主城；锁序 出发城 → 目标城 → 守方主城 → 地块）
          await settleConquestTargets(client, march);
        }
        batch.setStage('tile_lock');
        const tileRes = march.purpose === 'intercept' ? null : await client.query(
          `SELECT * FROM world_tiles WHERE x = $1 AND y = $2 FOR UPDATE`, [march.x, march.y],
        );
        const tile = (tileRes?.rows[0] ?? null) as TileRow | null;
        batch.setStage('resolve');
        await resolveArrival(client, march, troops, tile, settled, notifies, movingNotifies, yt);
        resolved += 1;
      } finally {
        maxMetric('slowest_ms', performance.now() - item);
      }
    }
    batch.setStage('commit');
    await client.query('COMMIT');
    batch.untrack();
    committed = true;
    addMetric('transaction_ms', performance.now() - start);
    batch.setStage('notify');
    // AISLG-357：COMMIT 后仍持有 client，直接复用。再从池借连接会和其他任务相互等待。
    await phase('notify_ms', async () => {
      for (const payload of notifies) {
        await client.query('SELECT pg_notify($1, $2)', [NOTIFY_CHANNEL, JSON.stringify(payload)]);
      }
      // 黄巾之乱（v29 AISLG-76）：清剿进度 / 老巢 / 收场 / 播报 / 散成的流寇
      await publishYtNotifies(client, yt);
      // 移动目标被截获（v28 AISLG-78）：全服广播
      for (const moving of movingNotifies) {
        await client.query('SELECT pg_notify($1, $2)', [NOTIFY_CHANNEL, JSON.stringify(movingNotifyPayload(moving))]);
      }
    });
    return resolved;
  } catch (err) {
    const code = errorCodeOf(err);
    const stage = batch.getStage();
    if (code === '40P01') {
      addMetric('deadlock_stage_' + stage, 1);
      diagLogThrottled(
        `march-batch-deadlock:${stage}`,
        LOCK_DIAG_THROTTLE_MS,
        'march-batch',
        `deadlock stage=${stage} code=${code} marches=${currentTrace()?.values.marches ?? 0} wait_ms=${currentTrace()?.values.sampled_lock_ms ?? 0}`,
        'warn',
      );
    } else if (code === '55P03') {
      addMetric('lock_timeouts', 1);
      addMetric('lock_stage_' + stage, 1);
    }
    addMetric(committed ? 'notify_errors' : 'transaction_errors', 1);
    if (!committed) {
      await client.query('ROLLBACK').catch(() => undefined);
      addMetric('transaction_ms', performance.now() - start);
    }
    throw err;
  } finally {
    batch.untrack();
    client.release();
  }
}
