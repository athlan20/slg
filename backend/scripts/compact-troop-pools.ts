// 伤兵 / 俘虏 / 逃兵池历史碎片分批合桶脚本（AISLG-386）。
// 严格复用 AISLG-379 时间桶口径（TROOP_POOL_BUCKET_HOURS = 1，UTC 整点向上取整，绝不提前过期）。
// 逐城独立短事务在城池行锁（cities FOR UPDATE）内合并同 (pool, bucket_expires_at) 行数 ≥ 2 的碎片桶；
// 单行桶不动（幂等）；每城事务内做合并前后逐 (pool, troop) 总量零误差硬断言，不一致立刻 ROLLBACK。
//
// 运行（backend/ 目录；编译后也可用 node dist/scripts/compact-troop-pools.js）：
//   npx tsx --env-file=.env scripts/compact-troop-pools.ts                          # 默认 --dry-run，只读预览
//   npx tsx --env-file=.env scripts/compact-troop-pools.ts --apply                  # 分批真实合桶
//   npx tsx --env-file=.env scripts/compact-troop-pools.ts --apply --pause-ms 50 --batch-cities 20
//   npx tsx --env-file=.env scripts/compact-troop-pools.ts --city-id <uuid> [--apply]

import type pg from 'pg';
import { createPool } from '../common/src/db';
import { TROOP_POOL_BUCKET_HOURS, TROOP_POOL_KINDS } from '../common/src/troop-pools-db';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_PAUSE_MS = 20;

export interface CompactOptions {
  apply: boolean;
  pauseMs: number;
  batchCities: number | null;
  cityId: string | null;
}

export interface CityCompactPlan {
  cityId: string;
  activeRows: number;
  fragmentedBuckets: number;
  fragmentedRows: number;
  projectedAfterRows: number;
  projectedDeletedRows: number;
}

export interface CityCompactResult {
  cityId: string;
  skipped: boolean;
  beforeRows: number;
  afterRows: number;
  compactedBuckets: number;
  updatedRows: number;
  deletedRows: number;
  elapsedMs: number;
}

export interface CompactSummary {
  mode: 'dry-run' | 'apply';
  targetCities: number;
  processedCities: number;
  skippedCities: number;
  compactedBuckets: number;
  beforeRows: number;
  afterRows: number;
  deletedRows: number;
  elapsedMs: number;
  plans: CityCompactPlan[];
  results: CityCompactResult[];
}

/** 与 common/src/troop-pools-db.ts recordPoolTroops 完全一致的 1 小时 UTC 整点向上取整表达式 */
export function troopPoolBucketSql(columnExpr: string): string {
  if (TROOP_POOL_BUCKET_HOURS !== 1) {
    throw new Error(`暂不支持非 1 小时时间桶（TROOP_POOL_BUCKET_HOURS=${TROOP_POOL_BUCKET_HOURS}），请同步更新合桶 SQL`);
  }
  return `CASE
    WHEN date_trunc('hour', ${columnExpr} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' = ${columnExpr} THEN ${columnExpr}
    ELSE (date_trunc('hour', ${columnExpr} AT TIME ZONE 'UTC') + interval '1 hour') AT TIME ZONE 'UTC'
  END`;
}

function readOptionValue(argv: readonly string[], index: number, flag: string): { value: string; nextIndex: number } {
  const arg = argv[index];
  const eqPos = arg.indexOf('=');
  if (eqPos !== -1) {
    const value = arg.slice(eqPos + 1);
    if (!value) throw new Error(`参数 ${flag} 缺少取值`);
    return { value, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) throw new Error(`参数 ${flag} 缺少取值`);
  return { value: next, nextIndex: index + 1 };
}

function parseIntOpt(raw: string, flag: string, min: number): number {
  if (!/^\d+$/.test(raw)) throw new Error(`参数 ${flag} 必须是整数，收到：${raw}`);
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < min) throw new Error(`参数 ${flag} 必须 >= ${min}，收到：${raw}`);
  return num;
}

export function parseArgs(argv: readonly string[]): CompactOptions {
  let dryRunFlag = false;
  let apply = false;
  let pauseMs = DEFAULT_PAUSE_MS;
  let batchCities: number | null = null;
  let cityId: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRunFlag = true;
    } else if (arg === '--apply') {
      apply = true;
    } else if (arg === '--pause-ms' || arg.startsWith('--pause-ms=')) {
      const opt = readOptionValue(argv, i, '--pause-ms');
      pauseMs = parseIntOpt(opt.value, '--pause-ms', 0);
      i = opt.nextIndex;
    } else if (arg === '--batch-cities' || arg.startsWith('--batch-cities=')) {
      const opt = readOptionValue(argv, i, '--batch-cities');
      batchCities = parseIntOpt(opt.value, '--batch-cities', 1);
      i = opt.nextIndex;
    } else if (arg === '--city-id' || arg.startsWith('--city-id=')) {
      const opt = readOptionValue(argv, i, '--city-id');
      if (!UUID_RE.test(opt.value)) throw new Error(`参数 --city-id 必须是合法 UUID，收到：${opt.value}`);
      cityId = opt.value;
      i = opt.nextIndex;
    } else {
      throw new Error(`未知参数：${arg}（支持 --dry-run / --apply / --pause-ms <n> / --batch-cities <n> / --city-id <uuid>）`);
    }
  }
  if (dryRunFlag && apply) throw new Error('不能同时指定 --dry-run 与 --apply');
  return { apply, pauseMs, batchCities, cityId };
}

/** 只读扫描存在碎片桶（同 (city_id, pool, bucket_expires_at) 行数 ≥ 2）的城池，按活跃行数降序 */
export async function findFragmentedCities(
  q: pg.Pool | pg.PoolClient,
  options: Pick<CompactOptions, 'batchCities' | 'cityId'>,
): Promise<CityCompactPlan[]> {
  const bucketExpr = troopPoolBucketSql('p.expires_at');
  const res = await q.query(
    `WITH bucketed AS (
       SELECT p.city_id, p.pool, ${bucketExpr} AS bucket_expires_at,
              EXISTS (SELECT 1 FROM jsonb_each_text(p.troops) kv WHERE floor(kv.value::numeric) > 0) AS has_positive
       FROM city_troop_pools p
       WHERE p.pool = ANY($1::text[]) AND p.expires_at > now()
         AND ($2::uuid IS NULL OR p.city_id = $2::uuid)
     ),
     buckets AS (
       SELECT city_id, pool, bucket_expires_at, count(*)::int AS row_count, bool_or(has_positive) AS bucket_has_positive
       FROM bucketed
       GROUP BY city_id, pool, bucket_expires_at
     ),
     city_stats AS (
       SELECT city_id,
              sum(row_count)::int AS active_rows,
              count(*) FILTER (WHERE row_count >= 2)::int AS fragmented_buckets,
              COALESCE(sum(row_count) FILTER (WHERE row_count >= 2), 0)::int AS fragmented_rows,
              sum(CASE WHEN row_count >= 2 THEN CASE WHEN bucket_has_positive THEN 1 ELSE 0 END ELSE row_count END)::int AS projected_after_rows
       FROM buckets
       GROUP BY city_id
       HAVING count(*) FILTER (WHERE row_count >= 2) > 0
     )
     SELECT city_id, active_rows, fragmented_buckets, fragmented_rows,
            projected_after_rows, (active_rows - projected_after_rows)::int AS projected_deleted_rows
     FROM city_stats
     ORDER BY active_rows DESC, fragmented_rows DESC, city_id ASC
     LIMIT $3::int`,
    [TROOP_POOL_KINDS, options.cityId, options.batchCities],
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    cityId: String(r.city_id),
    activeRows: Number(r.active_rows),
    fragmentedBuckets: Number(r.fragmented_buckets),
    fragmentedRows: Number(r.fragmented_rows),
    projectedAfterRows: Number(r.projected_after_rows),
    projectedDeletedRows: Number(r.projected_deleted_rows),
  }));
}

/** 汇总单城各池各兵种数量（bigint 字符串，用于事务内零误差比对） */
async function readCityPoolTotals(client: pg.PoolClient, cityId: string): Promise<Map<string, string>> {
  const res = await client.query(
    `SELECT p.pool, kv.key AS troop, sum(floor(kv.value::numeric))::bigint::text AS total
     FROM city_troop_pools p
     JOIN LATERAL jsonb_each_text(p.troops) kv ON true
     WHERE p.city_id = $1 AND p.pool = ANY($2::text[]) AND p.expires_at > now()
     GROUP BY p.pool, kv.key
     HAVING sum(floor(kv.value::numeric))::bigint <> 0`,
    [cityId, TROOP_POOL_KINDS],
  );
  return new Map((res.rows as Array<{ pool: string; troop: string; total: string }>).map((r) => [`${r.pool}:${r.troop}`, r.total]));
}

function assertTotalsEqual(cityId: string, before: Map<string, string>, after: Map<string, string>): void {
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(key) ?? '0';
    const a = after.get(key) ?? '0';
    if (b !== a) {
      throw new Error(`城池 ${cityId} 合桶零误差断言失败：${key} 合并前=${b}，合并后=${a}`);
    }
  }
}

/**
 * 单城独立短事务合桶：
 * BEGIN → SELECT id FROM cities WHERE id = $1 FOR UPDATE（与全系统锁序一致）→ 合并行数 ≥ 2 的桶
 * （保留最早行 UPDATE 累加 troops 与 bucket_expires_at，删除其余旧行；全 0 碎片桶整桶删除；单行桶不动）
 * → 零误差硬断言通过才 COMMIT，否则 ROLLBACK。
 */
export async function compactCityTroopPools(pool: pg.Pool, cityId: string): Promise<CityCompactResult> {
  const startedAt = Date.now();
  const bucketExpr = troopPoolBucketSql('p.expires_at');
  const client = await pool.connect();
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;

    const locked = await client.query(`SELECT id FROM cities WHERE id = $1 FOR UPDATE`, [cityId]);
    if (!locked.rowCount) {
      await client.query('ROLLBACK');
      inTx = false;
      return { cityId, skipped: true, beforeRows: 0, afterRows: 0, compactedBuckets: 0, updatedRows: 0, deletedRows: 0, elapsedMs: Date.now() - startedAt };
    }

    const totalsBefore = await readCityPoolTotals(client, cityId);
    const mergeRes = await client.query(
      `WITH ranked AS (
         SELECT p.id, p.pool, p.troops, p.created_at, ${bucketExpr} AS bucket_expires_at
         FROM city_troop_pools p
         WHERE p.city_id = $1 AND p.pool = ANY($2::text[]) AND p.expires_at > now()
       ),
       to_compact AS (
         SELECT * FROM (
           SELECT r.*,
                  count(*) OVER (PARTITION BY r.pool, r.bucket_expires_at) AS bucket_size,
                  row_number() OVER (PARTITION BY r.pool, r.bucket_expires_at ORDER BY r.created_at, r.id) AS rn
           FROM ranked r
         ) b WHERE b.bucket_size >= 2
       ),
       bucket_keys AS (
         SELECT pool, bucket_expires_at FROM to_compact GROUP BY pool, bucket_expires_at
       ),
       bucket_sums AS (
         SELECT tc.pool, tc.bucket_expires_at, kv.key AS troop, sum(floor(kv.value::numeric))::bigint AS total
         FROM to_compact tc
         JOIN LATERAL jsonb_each_text(tc.troops) kv ON true
         GROUP BY tc.pool, tc.bucket_expires_at, kv.key
         HAVING sum(floor(kv.value::numeric))::bigint > 0
       ),
       bucket_totals AS (
         SELECT bk.pool, bk.bucket_expires_at,
                COALESCE(jsonb_object_agg(bs.troop, bs.total) FILTER (WHERE bs.troop IS NOT NULL), '{}'::jsonb) AS merged_troops
         FROM bucket_keys bk
         LEFT JOIN bucket_sums bs ON bs.pool = bk.pool AND bs.bucket_expires_at = bk.bucket_expires_at
         GROUP BY bk.pool, bk.bucket_expires_at
       ),
       upd AS (
         UPDATE city_troop_pools p
         SET troops = bt.merged_troops, expires_at = bt.bucket_expires_at
         FROM to_compact tc JOIN bucket_totals bt ON bt.pool = tc.pool AND bt.bucket_expires_at = tc.bucket_expires_at
         WHERE p.id = tc.id AND tc.rn = 1 AND bt.merged_troops <> '{}'::jsonb
         RETURNING p.id
       ),
       del AS (
         DELETE FROM city_troop_pools p
         USING to_compact tc JOIN bucket_totals bt ON bt.pool = tc.pool AND bt.bucket_expires_at = tc.bucket_expires_at
         WHERE p.id = tc.id AND (tc.rn > 1 OR bt.merged_troops = '{}'::jsonb)
         RETURNING p.id
       )
       SELECT (SELECT count(*)::int FROM ranked) AS before_rows,
              (SELECT count(*)::int FROM bucket_totals) AS compacted_buckets,
              (SELECT count(*)::int FROM upd) AS updated_rows,
              (SELECT count(*)::int FROM del) AS deleted_rows`,
      [cityId, TROOP_POOL_KINDS],
    );

    const st = mergeRes.rows[0] as Record<string, number>;
    const beforeRows = Number(st.before_rows);
    const compactedBuckets = Number(st.compacted_buckets);
    const updatedRows = Number(st.updated_rows);
    const deletedRows = Number(st.deleted_rows);

    const afterCountRes = await client.query(
      `SELECT count(*)::int AS n FROM city_troop_pools WHERE city_id = $1 AND pool = ANY($2::text[]) AND expires_at > now()`,
      [cityId, TROOP_POOL_KINDS],
    );
    const afterRows = Number((afterCountRes.rows[0] as { n: number }).n);
    if (beforeRows - deletedRows !== afterRows) {
      throw new Error(`城池 ${cityId} 合桶行数断言失败：before=${beforeRows} deleted=${deletedRows} after=${afterRows}`);
    }
    assertTotalsEqual(cityId, totalsBefore, await readCityPoolTotals(client, cityId));

    await client.query('COMMIT');
    inTx = false;
    return { cityId, skipped: false, beforeRows, afterRows, compactedBuckets, updatedRows, deletedRows, elapsedMs: Date.now() - startedAt };
  } catch (err) {
    if (inTx) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // 连接断开时忽略回滚错误，保留原始异常
      }
    }
    throw err;
  } finally {
    client.release();
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function compactTroopPools(
  pool: pg.Pool,
  options: CompactOptions,
  log: (line: string) => void = (line) => console.log(line),
): Promise<CompactSummary> {
  const startedAt = Date.now();
  const plans = await findFragmentedCities(pool, options);

  if (!options.apply) {
    const compactedBuckets = plans.reduce((s, p) => s + p.fragmentedBuckets, 0);
    const beforeRows = plans.reduce((s, p) => s + p.activeRows, 0);
    const afterRows = plans.reduce((s, p) => s + p.projectedAfterRows, 0);
    const deletedRows = plans.reduce((s, p) => s + p.projectedDeletedRows, 0);
    const summary: CompactSummary = {
      mode: 'dry-run', targetCities: plans.length, processedCities: 0, skippedCities: 0,
      compactedBuckets, beforeRows, afterRows, deletedRows, elapsedMs: Date.now() - startedAt, plans, results: [],
    };
    log(`[dry-run] 待合桶城数=${plans.length}，碎片桶数=${compactedBuckets}，合并前活跃行数=${beforeRows}，预计合并后行数=${afterRows}，预计净减=${deletedRows}，耗时=${summary.elapsedMs}ms`);
    for (const p of plans.slice(0, 10)) {
      log(`  city=${p.cityId} active=${p.activeRows} fragBuckets=${p.fragmentedBuckets} fragRows=${p.fragmentedRows} projectedAfter=${p.projectedAfterRows} projectedDel=${p.projectedDeletedRows}`);
    }
    if (plans.length > 10) log(`  ...（其余 ${plans.length - 10} 座城池已省略）`);
    log('[dry-run] 严格只读预览完成，未对数据库执行任何写入。确认无误后加 --apply 执行。');
    return summary;
  }

  const results: CityCompactResult[] = [];
  let processedCities = 0, skippedCities = 0, compactedBuckets = 0, beforeRows = 0, afterRows = 0, deletedRows = 0;

  for (let i = 0; i < plans.length; i += 1) {
    const result = await compactCityTroopPools(pool, plans[i].cityId);
    results.push(result);
    if (result.skipped) {
      skippedCities += 1;
      log(`[apply] (${i + 1}/${plans.length}) city=${result.cityId} 已不存在，跳过`);
    } else {
      processedCities += 1;
      compactedBuckets += result.compactedBuckets;
      beforeRows += result.beforeRows;
      afterRows += result.afterRows;
      deletedRows += result.deletedRows;
      log(`[apply] (${i + 1}/${plans.length}) city=${result.cityId} buckets=${result.compactedBuckets} rows=${result.beforeRows}->${result.afterRows} del=${result.deletedRows} elapsed=${result.elapsedMs}ms`);
    }
    if (options.pauseMs > 0 && i < plans.length - 1) await sleep(options.pauseMs);
  }

  const summary: CompactSummary = {
    mode: 'apply', targetCities: plans.length, processedCities, skippedCities,
    compactedBuckets, beforeRows, afterRows, deletedRows, elapsedMs: Date.now() - startedAt, plans, results,
  };
  const ratio = afterRows > 0 ? `${(beforeRows / afterRows).toFixed(2)}x` : beforeRows > 0 ? 'inf' : '1.00x';
  log(`[apply] 汇总：目标城数=${plans.length}，处理城数=${processedCities}，跳过=${skippedCities}，合桶数=${compactedBuckets}，行数=${beforeRows}->${afterRows}，净减=${deletedRows}，压缩比=${ratio}，总耗时=${summary.elapsedMs}ms`);
  if (deletedRows > 0) log('提醒：可在低峰期手动执行 VACUUM (ANALYZE) city_troop_pools; 回收死元组空间并刷新统计信息。');
  return summary;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const pool = createPool('compact-troop-pools', 1);
  try {
    await compactTroopPools(pool, options);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[compact-troop-pools] 失败:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
