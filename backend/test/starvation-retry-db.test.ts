// AISLG-376：断粮检查失败重试与归因的隔离库集成测试（可控时钟 + 真实 PostgreSQL 锁竞争）。
// 覆盖：持锁触发 lock_timeout 归因、其他城不受阻、解锁恢复与幂等补算（不重复预警/扣兵）、
// 持续失败退避耗尽、未知错误退回常规间隔、换季 reset，以及失败率/重试成功率/最老待处理时长输出。

import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { processStarvation, resetStarvationQueue } from '../worker/src/starvation-tick';
import {
  FALLBACK_RECHECK_MS,
  RETRY_BASE_MS,
  RETRY_CEILING_MS,
  RETRY_MAX,
  starvationRetries,
} from '../worker/src/starvation-retry';
import { createTempDatabase } from './season-test-db';

const url = process.env.TEST_DATABASE_URL;

async function seedCities(pool: pg.Pool, accountName: string, total: number) {
  const account = (
    await pool.query("INSERT INTO accounts(username,password_hash) VALUES($1,'x') RETURNING id", [accountName])
  ).rows[0].id as string;
  await pool.query(
    `WITH added AS (
       INSERT INTO cities(account_id,name,gold,wood,food,settled_at)
       SELECT $1, 'city'||i, 0,0,5000,now()-interval '1 minute' FROM generate_series(1,$2) i RETURNING id
     )
     INSERT INTO city_army(city_id,troop,count) SELECT id,'militia',1 FROM added`,
    [account, total],
  );
  const rows = (
    await pool.query('SELECT id FROM cities WHERE account_id=$1 ORDER BY id', [account])
  ).rows as Array<{ id: string }>;
  return { account, cityIds: rows.map(r => r.id) };
}

test('持锁触发 lock_timeout 归因、其他城不受阻、解锁恢复且不重复预警或扣兵', { skip: !url }, async () => {
  const db = await createTempDatabase(url!, 'starve_retry_lock');
  const pool = new pg.Pool({ connectionString: db.url, max: 2, connectionTimeoutMillis: 1000 });
  const holder = new pg.Client({ connectionString: db.url });
  try {
    setTimeScaleCache(1);
    await ensureSchema(pool);
    await holder.connect();
    const { account, cityIds } = await seedCities(pool, 'lock_owner', 6);
    const lockedId = cityIds[0];
    const start = (await pool.query('SELECT now() AS at')).rows[0].at as Date;
    const baseMs = start.getTime();
    await pool.query("UPDATE cities SET food=0,mutiny_next_at=now()-interval '61 minutes' WHERE id=$1", [lockedId]);
    await pool.query('UPDATE city_army SET count=100000 WHERE city_id=$1', [lockedId]);
    const troopCount = async () =>
      (await pool.query('SELECT count FROM city_army WHERE city_id=$1', [lockedId])).rows[0].count as number;

    resetStarvationQueue();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM cities WHERE id=$1 FOR UPDATE', [lockedId]);

    // 第 1 轮：lockedId 撞上 100ms lock_timeout，其余 5 城同轮照常结算
    const r1 = await processStarvation(pool, baseMs);
    assert.equal(r1.checked, 6);
    assert.equal(r1.pending, 0);
    assert.equal(r1.window.failed.lock_timeout, 1);
    assert.equal(r1.window.failed.deadlock, 0);
    assert.equal(r1.window.failed.serialization, 0);
    assert.equal(r1.window.failed.other, 0);
    assert.equal(r1.window.retryOk, 0);
    assert.equal(await troopCount(), 100000);
    const otherSettled = (
      await pool.query(
        'SELECT count(*)::int AS n FROM cities WHERE account_id=$1 AND id<>$2 AND settled_at >= $3',
        [account, lockedId, start],
      )
    ).rows[0].n as number;
    assert.equal(otherSettled, 5);

    // 退避未到期（+10s）：不紧循环重试
    const rSkip = await processStarvation(pool, baseMs + 10_000);
    assert.equal(rSkip.checked, 0);
    assert.equal(rSkip.window.failed.lock_timeout, 1);

    // 解锁后在退避点（+20s）重试成功，哗变正确补算两轮（100000 -> 90000 -> 81000）
    await holder.query('ROLLBACK');
    const r2 = await processStarvation(pool, baseMs + RETRY_BASE_MS);
    assert.equal(r2.checked, 1);
    assert.equal(r2.window.retryOk, 1);
    assert.equal(r2.window.failed.lock_timeout, 1);
    assert.equal(await troopCount(), 81000);

    const events = await pool.query(
      "SELECT type FROM events WHERE city_id=$1 AND type IN ('starvation_warning','mutiny') ORDER BY id",
      [lockedId],
    );
    assert.deepEqual(events.rows.map(row => row.type), ['starvation_warning', 'mutiny', 'mutiny']);

    // 再次重置并检查：不重复预警、不重复扣兵
    resetStarvationQueue();
    await processStarvation(pool, baseMs + RETRY_BASE_MS + 10_000);
    assert.equal(await troopCount(), 81000);
    const eventsAfter = await pool.query(
      "SELECT type FROM events WHERE city_id=$1 AND type IN ('starvation_warning','mutiny') ORDER BY id",
      [lockedId],
    );
    assert.deepEqual(eventsAfter.rows.map(row => row.type), ['starvation_warning', 'mutiny', 'mutiny']);
  } finally {
    resetStarvationQueue();
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end().catch(() => undefined);
    await pool.end();
    await db.drop();
  }
});

test('持续失败：指数退避并封顶，超过 RETRY_MAX 耗尽后退回常规间隔，且不阻塞其他城', { skip: !url }, async () => {
  const db = await createTempDatabase(url!, 'starve_retry_exhaust');
  const pool = new pg.Pool({ connectionString: db.url, max: 2, connectionTimeoutMillis: 1000 });
  const holder = new pg.Client({ connectionString: db.url });
  try {
    setTimeScaleCache(1);
    await ensureSchema(pool);
    await holder.connect();
    const { account, cityIds } = await seedCities(pool, 'exhaust_owner', 2);
    const [lockedId, okId] = cityIds;
    const start = (await pool.query('SELECT now() AS at')).rows[0].at as Date;
    let now = start.getTime();

    resetStarvationQueue();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM cities WHERE id=$1 FOR UPDATE', [lockedId]);

    // 首轮：locked 失败，ok 城照常成功
    const first = await processStarvation(pool, now);
    assert.equal(first.checked, 2);
    assert.equal(first.window.failed.lock_timeout, 1);
    const okSettled = (await pool.query('SELECT settled_at FROM cities WHERE id=$1', [okId])).rows[0].settled_at as Date;
    assert.ok(okSettled.getTime() >= start.getTime());

    // 第 2..RETRY_MAX 次：严格按 20s, 40s, 80s, 160s 延后
    for (let attempt = 2; attempt <= RETRY_MAX; attempt++) {
      const waitMs = Math.min(RETRY_BASE_MS * 2 ** (attempt - 2), RETRY_CEILING_MS);
      const before = await processStarvation(pool, now + waitMs - 1_000);
      assert.equal(before.window.failed.lock_timeout, attempt - 1);
      now += waitMs;
      const hit = await processStarvation(pool, now);
      assert.equal(hit.window.failed.lock_timeout, attempt);
      assert.equal(hit.window.retryExhausted, 0);
    }

    // 第 RETRY_MAX + 1 次（+320s，累计 620s ≥ 600s）：触发耗尽并跨过指标窗口边界，
    // 输出上一窗口汇总后重置新窗口，因此这里同时校验窗口日志输出和城本身的重试状态。
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (line: string) => { lines.push(line); origLog(line); };
    try {
      now += RETRY_CEILING_MS;
      const exhausted = await processStarvation(pool, now);
      assert.equal(exhausted.window.failed.lock_timeout, 0);
      assert.equal(exhausted.window.retryExhausted, 0);
    } finally {
      console.log = origLog;
    }
    const winLine = lines.find(l => l.includes('[starvation] window '));
    assert.ok(winLine, 'expected window summary line at 620s');
    assert.ok(winLine.includes(`failed=${RETRY_MAX + 1}`), winLine);
    assert.ok(winLine.includes(`lock_timeout=${RETRY_MAX + 1}`), winLine);
    assert.ok(winLine.includes('retry_exhausted=1'), winLine);
    assert.equal(starvationRetries.attemptsOf(lockedId), RETRY_MAX + 1);

    // 耗尽后在 5 分钟内不再重试
    const quiet = await processStarvation(pool, now + FALLBACK_RECHECK_MS - 10_000);
    assert.equal(quiet.window.failed.lock_timeout, 0);

    // 解锁后到 5 分钟边界恢复成功
    await holder.query('ROLLBACK');
    const recovered = await processStarvation(pool, now + FALLBACK_RECHECK_MS);
    assert.equal(recovered.window.retryOk, 1);
    assert.equal(starvationRetries.attemptsOf(lockedId), null);
    assert.ok(account.length > 0);
  } finally {
    resetStarvationQueue();
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end().catch(() => undefined);
    await pool.end();
    await db.drop();
  }
});

test('未知错误归因 other 并退回常规间隔；换季 reset 清空状态与窗口', { skip: !url }, async () => {
  const db = await createTempDatabase(url!, 'starve_retry_other');
  const pool = new pg.Pool({ connectionString: db.url, max: 2, connectionTimeoutMillis: 1000 });
  try {
    setTimeScaleCache(1);
    await ensureSchema(pool);
    const { cityIds } = await seedCities(pool, 'other_owner', 2);
    const [badId] = cityIds;
    const baseMs = (await pool.query('SELECT now() AS at')).rows[0].at.getTime() as number;

    let failBad = true;
    const wrappedPool = {
      query: pool.query.bind(pool),
      connect: async () => {
        const client = await pool.connect();
        const origQuery = client.query.bind(client);
        return Object.assign(Object.create(client), {
          query: (text: unknown, values?: unknown) => {
            if (failBad && typeof text === 'string' && text.includes('FROM cities WHERE id = $1') && Array.isArray(values) && values[0] === badId) {
              return Promise.reject(Object.assign(new Error('unexpected boom'), { code: 'P0001' }));
            }
            return origQuery(text as string, values as unknown[]);
          },
          release: () => client.release(),
        });
      },
    } as unknown as pg.Pool;

    resetStarvationQueue();
    const r1 = await processStarvation(wrappedPool, baseMs);
    assert.equal(r1.checked, 2);
    assert.equal(r1.window.failed.other, 1);
    assert.equal(r1.window.retryExhausted, 0);

    // 未知错误不做 20s 递增重试：+20s / +60s 都不再试
    const rEarly = await processStarvation(wrappedPool, baseMs + 60_000);
    assert.equal(rEarly.window.failed.other, 1);

    // 到 5 分钟边界放行后恢复
    failBad = false;
    const rRecover = await processStarvation(wrappedPool, baseMs + FALLBACK_RECHECK_MS);
    assert.equal(rRecover.window.retryOk, 1);

    // 换季重置：制造一次失败后再 reset，退避与窗口应归零
    failBad = true;
    await processStarvation(wrappedPool, baseMs + FALLBACK_RECHECK_MS + 10_000);
    resetStarvationQueue();
    assert.equal(starvationRetries.attemptsOf(badId), null);
    const snap = starvationRetries.windowReport(baseMs + FALLBACK_RECHECK_MS + 20_000);
    assert.equal(snap.checked, 0);
    assert.equal(snap.failed.other, 0);
    assert.equal(snap.retryOk, 0);
  } finally {
    resetStarvationQueue();
    await pool.end();
    await db.drop();
  }
});

test('对比指标：650s 窗口内有界延后重试（跨 600s 窗口滚动）', { skip: !url }, async () => {
  const db = await createTempDatabase(url!, 'starve_retry_metrics');
  const pool = new pg.Pool({ connectionString: db.url, max: 2, connectionTimeoutMillis: 1000 });
  const holder = new pg.Client({ connectionString: db.url });
  try {
    setTimeScaleCache(1);
    await ensureSchema(pool);
    await holder.connect();
    const { cityIds } = await seedCities(pool, 'metrics_owner', 10);
    const lockedId = cityIds[0];
    const startMs = (await pool.query('SELECT now() AS at')).rows[0].at.getTime() as number;

    resetStarvationQueue();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM cities WHERE id=$1 FOR UPDATE', [lockedId]);

    // 模拟 650s（每 10s 调一次，共 66 tick），单轮限 10 城；550s 解锁，620s 第 6 次尝试恢复
    let totalChecked = 0;
    let totalFailed = 0;
    let totalRetryOk = 0;
    let maxOldestPending = 0;
    let prevChecked = 0;
    let prevFailed = 0;
    let prevRetryOk = 0;
    for (let i = 0; i <= 65; i++) {
      const now = startMs + i * 10_000;
      if (i === 55) await holder.query('ROLLBACK');
      const res = await processStarvation(pool, now);
      const w = res.window;
      const wf = w.failed.lock_timeout + w.failed.deadlock + w.failed.serialization + w.failed.other;
      if (w.checked < prevChecked || wf < prevFailed) {
        // 窗口已滚动重置
        prevChecked = 0;
        prevFailed = 0;
        prevRetryOk = 0;
      }
      totalChecked += w.checked - prevChecked;
      totalFailed += wf - prevFailed;
      totalRetryOk += w.retryOk - prevRetryOk;
      maxOldestPending = Math.max(maxOldestPending, w.oldestPendingMs);
      prevChecked = w.checked;
      prevFailed = wf;
      prevRetryOk = w.retryOk;
    }
    // 有界退避只在 0/20/60/140/300s 失败 5 次（相比每 10s 紧重试持续 550s 约 55 次），解锁后恢复
    assert.ok(totalFailed <= RETRY_MAX, `expected bounded failures <= ${RETRY_MAX}, got ${totalFailed}`);
    assert.equal(totalRetryOk, 1);
    const failRate = totalChecked > 0 ? ((totalFailed / totalChecked) * 100).toFixed(2) : '0.00';
    console.log(
      `[metrics] checked=${totalChecked} failed=${totalFailed} fail_rate=${failRate}%` +
        ` retry_ok=${totalRetryOk} oldest_pending_ms=${maxOldestPending}`,
    );
  } finally {
    resetStarvationQueue();
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end().catch(() => undefined);
    await pool.end();
    await db.drop();
  }
});
