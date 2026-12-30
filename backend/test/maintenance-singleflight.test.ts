// 维护态并发合并与入口只读池分流（AISLG-382）单测（无需数据库）：
// 1. 缓存过期瞬间 20 个并发 maintenanceActive 调用只执行 1 次 DB 查询；
// 2. 在途查询尚未返回时调用 invalidateMaintenanceCache() / setMaintenanceCacheForTest()，
//    旧结果不覆盖缓存，也不误清新的 inFlight，后续调用重新查库拿到最新状态；
// 3. DB 查询异常时仍 fail-open 返回 false，且不卡死 inFlight，失效/过期后可恢复正常；
// 4. GET_TILES 经 handleMessage 分发时（维护态缓存过期 + 幕僚令缓存未命中），
//    write_checkouts = 0，维护态与额度预检及业务查询全部命中 readPool。

import assert from 'node:assert/strict';
import test from 'node:test';
import type pg from 'pg';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { setFogEnabledCache } from '../common/src/fog-config';
import { buffer } from '../common/src/perf';
import { clearAgentQuotaCache } from '../api/src/agent-quota';
import type { ConnInfo, ConnectionRegistry } from '../api/src/connections';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import {
  invalidateMaintenanceCache,
  maintenanceActive,
  setMaintenanceCacheForTest,
} from '../api/src/maintenance-gate';
import { instrumentPool } from '../api/src/request-timing';
import { captureConsole, withEnv } from './diag-capture';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function maintenanceRow(active: boolean): { rowCount: number; rows: Array<{ value: unknown }> } {
  return active
    ? { rowCount: 1, rows: [{ value: { reason: 'season_reset', since: '2026-12-30T00:00:00Z' } }] }
    : { rowCount: 0, rows: [] };
}

function makeQueryPool(
  impl: (sql: string, params?: unknown[]) => Promise<{ rowCount: number; rows: unknown[] }>,
): pg.Pool & { calls: string[] } {
  const calls: string[] = [];
  const query = (sql: string, params?: unknown[]) => {
    calls.push(sql);
    return impl(sql, params);
  };
  const pool = {
    calls,
    totalCount: 1,
    idleCount: 1,
    waitingCount: 0,
    query,
    async connect() {
      return {
        processID: 1001,
        query,
        release() {},
      };
    },
  };
  return pool as unknown as pg.Pool & { calls: string[] };
}

test('并发合并：维护态缓存过期瞬间 20 个并发调用只执行 1 次 DB 查询并命中缓存', async () => {
  invalidateMaintenanceCache();
  const gate = deferred<{ rowCount: number; rows: unknown[] }>();
  const pool = makeQueryPool(() => gate.promise);

  const pending = Array.from({ length: 20 }, () => maintenanceActive(pool));
  assert.equal(pool.calls.length, 1, '20 个并发调用应只触发 1 次底层查询');

  gate.resolve(maintenanceRow(true));
  const results = await Promise.all(pending);
  assert.equal(results.length, 20);
  assert.ok(results.every((v) => v === true), '所有并发调用应拿到同一维护态结果 true');

  // 结果已写入缓存，后续调用不再查库
  assert.equal(await maintenanceActive(pool), true);
  assert.equal(pool.calls.length, 1);
  invalidateMaintenanceCache();
});

test('竞态保护：在途查询未返回时失效缓存，旧结果不覆盖缓存，下一次调用重新查库', async () => {
  invalidateMaintenanceCache();
  const q1 = deferred<{ rowCount: number; rows: unknown[] }>();
  const q2 = deferred<{ rowCount: number; rows: unknown[] }>();
  let idx = 0;
  const pool = makeQueryPool(() => {
    idx += 1;
    return idx === 1 ? q1.promise : q2.promise;
  });

  // 子场景 A：先 invalidate，旧查询随后返回，再发起新查询
  const p1 = maintenanceActive(pool);
  assert.equal(pool.calls.length, 1);

  invalidateMaintenanceCache();
  q1.resolve(maintenanceRow(false));
  assert.equal(await p1, false, '旧调用本身返回其查到的结果');

  const p2 = maintenanceActive(pool);
  assert.equal(pool.calls.length, 2, '旧结果未污染缓存，下次调用必须重新查库');
  q2.resolve(maintenanceRow(true));
  assert.equal(await p2, true);
  assert.equal(await maintenanceActive(pool), true, '新结果应正常缓存');
  assert.equal(pool.calls.length, 2);

  // 子场景 B：在途重叠——invalidate 后立即发起新查询，旧查询后返回不得覆盖新缓存或清掉新 inFlight
  invalidateMaintenanceCache();
  const oldReq = deferred<{ rowCount: number; rows: unknown[] }>();
  const newReq = deferred<{ rowCount: number; rows: unknown[] }>();
  const overlapPool = makeQueryPool(() => (overlapPool.calls.length === 1 ? oldReq.promise : newReq.promise));

  const oldP = maintenanceActive(overlapPool);
  invalidateMaintenanceCache();
  const newP1 = maintenanceActive(overlapPool);
  const newP2 = maintenanceActive(overlapPool);
  assert.equal(overlapPool.calls.length, 2, '新世代并发调用应合并到新 inFlight');

  oldReq.resolve(maintenanceRow(false));
  assert.equal(await oldP, false);
  // 旧查询结束后，新 inFlight 仍在途，此时再发起调用仍应复用 newReq 而非发第 3 次 SQL
  const newP3 = maintenanceActive(overlapPool);
  assert.equal(overlapPool.calls.length, 2, '旧查询 finally 不得误清新的 inFlight');

  newReq.resolve(maintenanceRow(true));
  assert.deepEqual(await Promise.all([newP1, newP2, newP3]), [true, true, true]);
  assert.equal(await maintenanceActive(overlapPool), true, '新世代结果应保留在缓存中');
  assert.equal(overlapPool.calls.length, 2);

  // 子场景 C：在途时 setMaintenanceCacheForTest 不被旧结果覆盖
  invalidateMaintenanceCache();
  const stale = deferred<{ rowCount: number; rows: unknown[] }>();
  const testCachePool = makeQueryPool(() => stale.promise);
  const staleP = maintenanceActive(testCachePool);
  setMaintenanceCacheForTest(true);
  stale.resolve(maintenanceRow(false));
  assert.equal(await staleP, false);
  assert.equal(await maintenanceActive(testCachePool), true, 'setMaintenanceCacheForTest 设置的值不应被旧请求覆盖');
  assert.equal(testCachePool.calls.length, 1);

  invalidateMaintenanceCache();
});

test('异常处理：DB 异常时 fail-open 返回 false，且不卡死 inFlight，失效后可恢复', async () => {
  invalidateMaintenanceCache();
  let fail = true;
  const pool = makeQueryPool(async () => {
    if (fail) {
      throw new Error('simulated db outage');
    }
    return maintenanceRow(true);
  });

  const origError = console.error;
  console.error = () => undefined;
  try {
    const results = await Promise.all(Array.from({ length: 20 }, () => maintenanceActive(pool)));
    assert.equal(pool.calls.length, 1, '异常场景下 20 个并发调用也只打 1 次 DB');
    assert.ok(results.every((v) => v === false), '异常时所有调用 fail-open 返回 false');

    // 恢复后失效缓存，能正常查库并拿到最新状态
    fail = false;
    invalidateMaintenanceCache();
    assert.equal(await maintenanceActive(pool), true);
    assert.equal(pool.calls.length, 2);
  } finally {
    console.error = origError;
    invalidateMaintenanceCache();
  }
});

test('GET_TILES 在维护态缓存过期且额度缓存未命中时 write_checkouts=0（全部命中 readPool）', async () => {
  invalidateMaintenanceCache();
  clearAgentQuotaCache();
  setFogEnabledCache(false);
  buffer.drain();

  const writePool = instrumentPool(
    makeQueryPool(async (sql) => {
      throw new Error(`unexpected writePool query: ${sql}`);
    }),
  );
  const readPool = instrumentPool(
    makeQueryPool(async (sql) => {
      if (sql.includes(`key = $1`)) {
        return maintenanceRow(false);
      }
      if (sql.includes('agent_slot_count')) {
        return { rowCount: 0, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }),
  );

  // pg.Pool.query 在真实 pg 中经 connect() 执行；这里手动模拟 connect() 以驱动 instrumentPool 计数
  for (const p of [writePool, readPool]) {
    const origQuery = p.query.bind(p);
    (p as { query: unknown }).query = async (sql: string, params?: unknown[]) => {
      const client = await p.connect();
      try {
        return await origQuery(sql, params);
      } finally {
        client.release();
      }
    };
  }

  let sent: ResponseFrame | undefined;
  const ctx: HandlerContext = {
    pool: writePool,
    readPool,
    registry: {
      send(_conn: ConnInfo, frame: ResponseFrame) {
        sent = frame;
      },
    } as unknown as ConnectionRegistry,
    passwordDisabledHosts: new Set(),
  };
  const conn = {
    accountId: '00000000-0000-0000-0000-000000000001',
    role: 'agent',
  } as ConnInfo;

  try {
    await withEnv({ DIAG_LOG: '1', SLOW_REQ_MS: '0' }, async () => {
      const logs = await captureConsole(async () => {
        await handleMessage(
          ctx,
          conn,
          JSON.stringify({ op: Op.GET_TILES, seq: 1, data: { positions: [{ x: 0, y: 0 }] } }),
        );
        // 等待 agentQuotaOrders 后台刷新完成
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      assert.match(logs.join('\n'), /write_checkouts=0 /);
    });

    assert.equal(sent?.ok, true, JSON.stringify(sent));
    assert.equal(writePool.calls.length, 0, '写池不应收到任何查询');
    assert.ok(
      readPool.calls.some((sql) => sql.includes('settings')),
      '维护态预检应走 readPool',
    );
    assert.ok(
      readPool.calls.some((sql) => sql.includes('agent_slot_count')),
      '幕僚令额度后台刷新应走 readPool',
    );

    const rows = buffer.drain();
    const tileRow = rows.find((r) => r.op === 'tiles_summary');
    assert.ok(tileRow, '应记录 tiles_summary 请求指标');
    assert.equal(tileRow.metrics.write_checkouts.sum, 0, 'write_checkouts 必须为 0');
    assert.ok(tileRow.metrics.read_checkouts.sum >= 1, 'read_checkouts 应大于等于 1');
  } finally {
    setFogEnabledCache(null);
    clearAgentQuotaCache();
    invalidateMaintenanceCache();
    buffer.drain();
  }
});
