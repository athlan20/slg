import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { noteResponse, traceRequest } from '../api/src/request-timing';
import { addMetric, buffer } from '../common/src/perf';
import { startPerfReporter } from '../common/src/perf-db';
import { Op } from '../common/src/protocol';
import { captureConsole, withEnv } from './diag-capture';
import { createTempDatabase } from './season-test-db';

const pool = { totalCount: 0, idleCount: 0, waitingCount: 0 };
const run = (op: number, fn: () => Promise<void>) => traceRequest(op, 'agent', null, pool, fn);
const reject = (code?: string) => noteResponse({ ok: false, error: { code }, data: { detail: 'private_payload' } });

test('出征和侦察的并发失败不串账，重复响应只计一次，未知值不进入指标和样本', async () => {
  await withEnv({ SLOW_REQ_MS: '0' }, async () => {
    const logs = await captureConsole(async () => {
      await Promise.all([
        run(Op.MARCH, async () => { reject('HERO_BUSY'); await Promise.resolve(); reject('TARGET_IN_TRUCE'); }),
        run(Op.MARCH, async () => { reject('GUARD_ASSIGN_DENIED'); reject('INTERNAL'); reject('INTERNAL'); }),
        run(Op.MARCH, async () => { reject('unknown_private_value'); }),
        run(Op.MARCH, async () => { reject(); }),
        run(Op.SCOUT, async () => { reject('INVALID_PARAMS'); }),
        run(Op.SCOUT, async () => { reject('INSUFFICIENT_TROOPS'); reject('INSUFFICIENT_TROOPS'); }),
        assert.rejects(run(Op.SCOUT, async () => { throw Error('private_exception'); }), /private_exception/),
      ]);
    });
    const rows = buffer.drain();
    assert.doesNotMatch(JSON.stringify([rows, logs]), /private_/i);
    for (const row of rows) {
      assert.equal(row.outcome, 'error');
      assert.equal(row.n, row.metrics.classified_errors.sum);
    }
    const count = (op: string, key: string) => rows.filter(r => r.op === op)
      .reduce((n, r) => n + (r.metrics[key]?.sum ?? 0), 0);
    assert.equal(count('march', 'error_hero_busy'), 1);
    assert.equal(count('march', 'error_internal'), 1);
    assert.equal(count('march', 'error_other'), 2);
    assert.equal(count('march', 'error_target_in_truce'), 0);
    assert.equal(count('march', 'error_guard_assign_denied'), 0);
    assert.equal(count('scout', 'error_invalid_params'), 1);
    assert.equal(count('scout', 'error_insufficient_troops'), 1);
    assert.equal(count('scout', 'error_internal'), 1);
  });
});

test('限流优先、成功不计失败、关闭诊断不记录，地图不增加出征分类', async () => {
  await withEnv({ DIAG_LOG: '0' }, () => run(Op.SCOUT, async () => reject('DEPLOY_LIMIT')));
  assert.deepEqual(buffer.drain(), []);
  await run(Op.MARCH, async () => { reject('DEPLOY_LIMIT'); reject('RATE_LIMITED'); });
  await run(Op.SCOUT, async () => noteResponse({ ok: true }));
  await run(Op.GET_TILES, async () => reject('INTERNAL'));
  const rows = buffer.drain();
  assert.deepEqual(rows.map(row => row.outcome), ['limited', 'ok', 'error']);
  assert.equal(rows[0].metrics.error_deploy_limit, undefined);
  assert.equal(rows[2].metrics.error_internal.sum, 1);
  assert.ok(rows.every(row => !row.metrics.classified_errors));
});

test('分钟统计按请求数核对分类合计，兼容旧错误码并剔除错误快照耗时', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const db = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'rejection');
  const reporterPool = new pg.Pool({ connectionString: db.url });
  try {
    for (const code of ['DEPLOY_LIMIT', 'PLUNDER_COOLDOWN', 'HERO_WOUNDED', 'INTERNAL', 'private_value']) {
      await run(Op.MARCH, async () => { addMetric('error_state_ms', 12); reject(code); reject(code); });
    }
    await startPerfReporter(reporterPool)();
    const result = await reporterPool.query(`
      SELECT n, (metrics#>>'{classified_errors,sum}')::int classified,
             (SELECT sum((v->>'sum')::int)::int FROM jsonb_each(metrics) e(k,v)
              WHERE k ~ '^error_' AND k <> 'error_state_ms') AS reasons,
             (metrics#>>'{error_deploy_limit,sum}')::int deploy,
             (metrics#>>'{error_plunder_cooldown,sum}')::int cooldown
      FROM api_performance_stats WHERE op='march' AND outcome='error'`);
    assert.equal(result.rows.reduce((n, r) => n + r.n, 0), 5);
    assert.equal(result.rows.reduce((n, r) => n + r.deploy + r.cooldown, 0), 2);
    for (const row of result.rows) {
      assert.equal(row.n, row.classified);
      assert.equal(row.n, row.reasons);
    }
  } finally {
    await reporterPool.end();
    await db.drop();
  }
});
