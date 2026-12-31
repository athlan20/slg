// TEST_DATABASE_URL 指向临时集群，BATCH_FOG_BENCH=1 启用。
// 将本文件及 batch-march-harness.ts 复制到基线版本，即可使用相同负载比较。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Op } from '../common/src/protocol';
import { setFogEnabledCache } from '../common/src/fog-config';
import { buffer } from '../common/src/perf';
import type { BatchMarchResponseData } from '../common/src/batch-march';
import { createBatchMarchHarness, seedAccountCity, seedWildernessRange } from './batch-march-harness';

const SAMPLES = 100;
const WARMUP = 10;
const MARCHES = 2200;
const CASES = ['direct', 'mixed'] as const;

interface Sample {
  sql: number;
  resultRows: number;
  visionQueries: number;
  visionRows: number;
  auxMs: number;
  transactionMs: number;
}

function p95(values: number[]): number {
  return Number(values.sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1].toFixed(2));
}

test('AISLG-404 压测: 2,200 队在途时直接通过和盲派混合批次', {
  skip: !process.env.TEST_DATABASE_URL || process.env.BATCH_FOG_BENCH !== '1',
}, async () => {
  const h = await createBatchMarchHarness('bm_fog_bench');
  const { setupPool: pool, tracker } = h;
  const resultsInTx: Array<{ sql: string; rows: number }> = [];
  let startedAt = 0;
  let transactionMs = 0;
  tracker.onWriteQuery = (sql, _values, query) => {
    if (sql === 'BEGIN') startedAt = performance.now();
    if (!startedAt) return;
    void query.then((result) => {
      resultsInTx.push({ sql, rows: result.rows.length });
      if (sql === 'COMMIT' || sql === 'ROLLBACK') {
        transactionMs = performance.now() - startedAt;
        startedAt = 0;
      }
    }, () => undefined);
  };
  try {
    const a = await seedAccountCity(pool, 'fog_bench', 100, 100, { gov: 20, parade: 20, militia: 5000 });
    await pool.query(
      `INSERT INTO cities (account_id, name, x, y, gold, wood, food, stone, iron)
       SELECT $1, 'branch-' || branch, 400 + branch % 10, 400 + branch / 10, 0, 0, 0, 0, 0
       FROM generate_series(1, 55) branch`,
      [a.accountId],
    );
    await pool.query(
      `INSERT INTO marches (account_id, from_city_id, x, y, troops, purpose, status, initiator, started_at, arrive_at)
       SELECT $1, c.id, 500 + n, 500 + n, '{"scout":1,"militia":5}', 'plunder', 'marching', 'agent',
              now() - interval '5 minutes', now() + interval '10 minutes'
       FROM cities c CROSS JOIN generate_series(1, 40) n WHERE c.account_id = $1 AND c.id <> $2`,
      [a.accountId, a.cityId],
    );
    const existing = await pool.query(`SELECT count(*)::int AS count FROM marches WHERE account_id = $1 AND status = 'marching'`, [a.accountId]);
    assert.equal(existing.rows[0].count, MARCHES);

    const direct = Array.from({ length: 10 }, (_, i) => ({ x: 101 + i, y: 100 }));
    const blocked = [{ x: 800, y: 800 }, { x: 801, y: 800 }];
    await seedWildernessRange(pool, [...direct, ...blocked]);
    await pool.query(`UPDATE world_tiles SET plundered_at = now() WHERE y = 800`);
    setFogEnabledCache(true);

    const samples: Record<(typeof CASES)[number], Sample[]> = { direct: [], mixed: [] };
    for (let i = 0; i < SAMPLES + WARMUP; i++) {
      const cases = i % 2 === 0 ? CASES : [...CASES].reverse();
      for (const kind of cases) {
        tracker.reset();
        resultsInTx.length = 0;
        transactionMs = 0;
        buffer.drain();
        const coords = kind === 'direct' ? direct : [...direct.slice(0, 8), ...blocked];
        // 预热用玩家连接，样本使用 Agent 的独立滑动窗口额度。
        const role = i < WARMUP ? 'player' : 'agent';
        const { frame } = await h.send(a.accountId, Op.BATCH_MARCH, {
          cityId: a.cityId,
          marches: coords.map((coord) => ({ ...coord, troops: { militia: 1 }, task: 'plunder' })),
        }, role);
        assert.equal(frame.ok, true, frame.error?.code);
        const results = (frame.data as unknown as BatchMarchResponseData).results;
        const ids = results.map((r) => {
          assert.ok(r.ok);
          return r.march.id;
        });
        const perf = buffer.drain().find((row) => row.op === 'batch_march');
        assert.ok(perf?.metrics.aux_ms, 'enable default diagnostics to collect aux_ms');
        if (i >= WARMUP) {
          const vision = resultsInTx.filter(({ sql }) => sql.includes('SELECT m.x AS tx, m.y AS ty'));
          samples[kind].push({
            sql: resultsInTx.length,
            resultRows: resultsInTx.reduce((sum, row) => sum + row.rows, 0),
            visionQueries: vision.length,
            visionRows: vision.reduce((sum, row) => sum + row.rows, 0),
            auxMs: perf.metrics.aux_ms.p95,
            transactionMs,
          });
        }
        const flags = await pool.query(`SELECT count(*)::int AS count FROM marches WHERE id = ANY($1::uuid[]) AND fog_denied`, [ids]);
        assert.equal(flags.rows[0].count, kind === 'direct' ? 0 : 2);
        await pool.query(`DELETE FROM marches WHERE id = ANY($1::uuid[])`, [ids]);
        await pool.query(`UPDATE city_army SET count = 5000 WHERE city_id = $1 AND troop = 'militia'`, [a.cityId]);
      }
    }
    for (const kind of CASES) {
      const list = samples[kind];
      console.log('[AISLG-404 BENCH]', JSON.stringify({
        kind, activeMarches: MARCHES, samples: list.length,
        sql: [...new Set(list.map((r) => r.sql))],
        resultRows: [...new Set(list.map((r) => r.resultRows))],
        visionQueries: [...new Set(list.map((r) => r.visionQueries))],
        visionRows: [...new Set(list.map((r) => r.visionRows))],
        auxP95Ms: p95(list.map((r) => r.auxMs)),
        transactionP95Ms: p95(list.map((r) => r.transactionMs)),
      }));
    }
  } finally {
    setFogEnabledCache(null);
    await h.close();
  }
});
