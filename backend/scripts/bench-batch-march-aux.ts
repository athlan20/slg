// AISLG-403: TEST_DATABASE_URL=postgresql://... ./node_modules/.bin/tsx scripts/bench-batch-march-aux.ts [--plans]
import assert from 'node:assert/strict';
import { Op } from '../common/src/protocol';
import { buffer } from '../common/src/perf';
import type { BatchMarchResponseData } from '../common/src/batch-march';
import { createBatchMarchHarness, seedAccountCity, seedWildernessRange, type BatchMarchHarness } from '../test/batch-march-harness';

const WARMUP = 20;
const SAMPLES = 80;
const SIZES = [1, 8, 10];

async function seed(h: BatchMarchHarness, cityCount: number) {
  const p = h.setupPool;
  const from = await seedAccountCity(p, 'bench', 50, 50, { gov: 20, parade: 20, militia: 5000 });
  await p.query(
    `INSERT INTO world_tiles (x, y, kind, terrain, level)
     SELECT x, y, 'wilderness', 'forest', 1
     FROM generate_series(1, 300) AS x CROSS JOIN generate_series(1, 300) AS y
     ON CONFLICT (x, y) DO NOTHING`,
  );
  if (cityCount > 1) {
    await p.query(
      `INSERT INTO cities (account_id, name, x, y, gold, wood, food)
       SELECT $1, 'branch ' || i, 100 + i, 200, 0, 0, 0 FROM generate_series(1, $2::int) AS i`,
      [from.accountId, cityCount - 1],
    );
  }
  await p.query(
    `INSERT INTO city_buildings (city_id, kind, level)
     SELECT id, 'government', 20 FROM cities WHERE account_id = $1 ON CONFLICT DO NOTHING`,
    [from.accountId],
  );
  await p.query(
    `WITH owned AS (
       SELECT id, x, row_number() OVER (ORDER BY x, y)::int AS n
       FROM cities WHERE account_id = $1
     )
     UPDATE world_tiles t SET owner_city_id = o.id, kind = CASE WHEN t.y = 200 THEN 'city' ELSE 'wilderness' END
     FROM owned o WHERE t.x = o.x
       AND (t.y BETWEEN 210 AND 216 + (o.n <= 13)::int OR (t.y = 200 AND o.id <> $2))`,
    [from.accountId, from.cityId],
  );
  const coords = SIZES.flatMap((size) => Array.from({ length: size }, (_, i) => ({ x: 51 + i, y: 60 + size })));
  await seedWildernessRange(p, coords);
  await p.query('VACUUM ANALYZE');
  return from;
}

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  Plans?: PlanNode[];
}

function relationsIn(plan: PlanNode): string[] {
  return [
    ...(plan['Relation Name'] ? [plan['Relation Name']] : []),
    ...(plan.Plans ?? []).flatMap(relationsIn),
  ];
}

function summary(ms: number[]) {
  const sorted = [...ms].sort((a, b) => a - b);
  return {
    avg: ms.reduce((sum, value) => sum + value, 0) / ms.length,
    p50: sorted[Math.ceil(ms.length * 0.5) - 1],
    p95: sorted[Math.ceil(ms.length * 0.95) - 1],
  };
}

async function measure(cityCount: number) {
  const h = await createBatchMarchHarness('bm_aux_bench');
  try {
    const from = await seed(h, cityCount);
    for (const size of SIZES) {
      const marches = Array.from({ length: size }, (_, i) => ({ x: 51 + i, y: 60 + size, troops: { militia: 1 } }));
      const send = async () => {
        h.tracker.reset();
        const response = await h.send(from.accountId, Op.BATCH_MARCH, { cityId: from.cityId, marches });
        assert.equal(response.frame.ok, true, response.frame.error?.code);
        assert.ok((response.frame.data as unknown as BatchMarchResponseData).results.every((r) => r.ok));
        await h.setupPool.query(`DELETE FROM marches WHERE account_id = $1`, [from.accountId]);
        await h.setupPool.query(`DELETE FROM events WHERE account_id = $1`, [from.accountId]);
      };
      for (let i = 0; i < WARMUP; i++) await send();
      buffer.drain();

      let begin = 0;
      let aux: { sql: string; values: unknown[] } | undefined;
      const txMs: number[] = [];
      h.tracker.onWriteQuery = (sql, values, query) => {
        if (sql === 'BEGIN') begin = performance.now();
        if (sql === 'COMMIT') void query.then(() => txMs.push(performance.now() - begin));
        if (!aux && sql.includes('AS owned_cities')) aux = { sql, values };
      };
      for (let i = 0; i < SAMPLES; i++) await send();
      h.tracker.onWriteQuery = undefined;

      assert.ok(aux);
      assert.equal(txMs.length, SAMPLES);
      const metrics = buffer.drain().filter((r) => r.op === 'batch_march' && r.outcome === 'ok');
      assert.equal(metrics.reduce((sum, r) => sum + r.n, 0), SAMPLES);
      const explain = await h.setupPool.query(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${aux.sql}`,
        aux.values,
      );
      const plan = explain.rows[0]['QUERY PLAN'][0];
      const measuredMs = metrics.reduce((sum, r) => sum + r.metrics.total_ms.sum, 0);
      console.log(JSON.stringify({
        cityCount, size, n: SAMPLES, writeQueries: h.tracker.writeQueries.length,
        auxMsAvg: metrics.reduce((sum, r) => sum + r.metrics.aux_ms.sum, 0) / SAMPLES,
        totalMsAvg: measuredMs / SAMPLES,
        txMs: summary(txMs),
        batchesPerSecond: SAMPLES * 1000 / measuredMs,
        teamsPerSecond: SAMPLES * size * 1000 / measuredMs,
        planRelations: relationsIn(plan.Plan).sort(),
        ...(process.argv.includes('--plans') ? { sql: aux.sql, plan } : {}),
      }));
    }
  } finally {
    await h.close();
  }
}

async function main() {
  assert.ok(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL must point to an isolated PostgreSQL instance');
  process.env.DIAG_LOG = '1';
  await measure(1);
  await measure(61);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
