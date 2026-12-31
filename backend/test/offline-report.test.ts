// AISLG-390：离线日报只读池归属、ORDER BY created_at DESC 索引口径与超 2000 条截断单测。
import test from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { Op, type OfflineDigestView, type AgentDailyReportView, type ResponseFrame } from '../common/src/protocol';
import type { ConnInfo, ConnectionRegistry } from '../api/src/connections';
import type { HandlerContext } from '../api/src/handlers';
import { handleGetOfflineReport } from '../api/src/handlers-offline';

interface QueryCall {
  sql: string;
  params: unknown[] | undefined;
}

interface FakeEventRow {
  id: number;
  createdAt: number;
  type: string;
  detail: Record<string, unknown>;
}

function makeRecorderPool(
  calls: QueryCall[],
  handler: (sql: string, params: unknown[] | undefined) => { rowCount: number; rows: Record<string, unknown>[] },
): pg.Pool {
  return {
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      return handler(sql, params);
    },
    async connect() {
      return {
        async query(sql: string, params?: unknown[]) {
          calls.push({ sql, params });
          return handler(sql, params);
        },
        release() {},
      };
    },
  } as unknown as pg.Pool;
}

function makeCtx(writePool: pg.Pool, readPool?: pg.Pool): { ctx: HandlerContext; frames: ResponseFrame[] } {
  const frames: ResponseFrame[] = [];
  const registry = {
    send(_conn: ConnInfo, frame: ResponseFrame) {
      frames.push(frame);
    },
  } as unknown as ConnectionRegistry;
  const ctx = {
    pool: writePool,
    ...(readPool ? { readPool } : {}),
    registry,
  } as unknown as HandlerContext;
  return { ctx, frames };
}

function simulateEventsQuery(rows: FakeEventRow[], sql: string, params: unknown[] | undefined) {
  const since = params?.[1] instanceof Date ? params[1].getTime() : 0;
  const limit = typeof params?.[2] === 'number' ? params[2] : rows.length;
  const filtered = rows.filter((r) => r.createdAt >= since);
  if (/ORDER BY\s+created_at\s+DESC/i.test(sql)) {
    filtered.sort((a, b) => b.createdAt - a.createdAt);
  } else if (/ORDER BY\s+id\s+ASC/i.test(sql)) {
    filtered.sort((a, b) => a.id - b.id);
  } else {
    throw new Error(`未预期的 events 排序 SQL: ${sql}`);
  }
  const sliced = filtered.slice(0, limit).map((r) => ({ type: r.type, detail: r.detail }));
  return { rowCount: sliced.length, rows: sliced };
}

test('AISLG-390: GET_OFFLINE_REPORT 全链路走 readPool，写池零查询，且正常聚合各类离线事件', async () => {
  const writeCalls: QueryCall[] = [];
  const readCalls: QueryCall[] = [];
  const lastOnline = new Date(Date.now() - 3600 * 1000);
  const reportWrittenAt = new Date(Date.now() - 600 * 1000);
  const events: FakeEventRow[] = [
    {
      id: 1,
      createdAt: lastOnline.getTime() + 1000,
      type: 'march_completed',
      detail: { outcome: 'battle_won', loot: { gold: 100.9, wood: 250, food: 0, stone: 30, iron: -5 } },
    },
    {
      id: 2,
      createdAt: lastOnline.getTime() + 2000,
      type: 'march_completed',
      detail: { outcome: 'plunder_won', loot: { food: 400, iron: 80 } },
    },
    {
      id: 3,
      createdAt: lastOnline.getTime() + 3000,
      type: 'march_completed',
      detail: { outcome: 'battle_lost', losses: { spearman: 12, archer: 8 } },
    },
    {
      id: 4,
      createdAt: lastOnline.getTime() + 4000,
      type: 'npc_raid',
      detail: { losses: { cavalry: 5 } },
    },
    {
      id: 5,
      createdAt: lastOnline.getTime() + 5000,
      type: 'mutiny',
      detail: { total: 7 },
    },
    {
      id: 6,
      createdAt: lastOnline.getTime() + 6000,
      type: 'mutiny',
      detail: { losses: { infantry: 3 } },
    },
    {
      id: 7,
      createdAt: lastOnline.getTime() + 7000,
      type: 'wilderness_lost',
      detail: { cause: 'npc_attack' },
    },
    {
      id: 8,
      createdAt: lastOnline.getTime() + 8000,
      type: 'wilderness_lost',
      detail: { cause: 'inactive' },
    },
    // 早于 lastOnline 的事件不应计入
    {
      id: 9,
      createdAt: lastOnline.getTime() - 1000,
      type: 'march_completed',
      detail: { outcome: 'battle_won', loot: { gold: 9999 } },
    },
  ];

  const writePool = makeRecorderPool(writeCalls, () => {
    throw new Error('GET_OFFLINE_REPORT 不应访问写池 ctx.pool');
  });
  const readPool = makeRecorderPool(readCalls, (sql, params) => {
    if (/FROM accounts/i.test(sql)) {
      return { rowCount: 1, rows: [{ last_online_at: lastOnline }] };
    }
    if (/FROM events/i.test(sql)) {
      return simulateEventsQuery(events, sql, params);
    }
    if (/FROM agent_daily_reports/i.test(sql)) {
      return { rowCount: 1, rows: [{ content: '一切平安', written_at: reportWrittenAt }] };
    }
    // loadCityState 在单测中无城池记录即可返回 null，重点验证其也走 readPool
    return { rowCount: 0, rows: [] };
  });

  const { ctx, frames } = makeCtx(writePool, readPool);
  const conn = { accountId: 'acc-1', role: 'player' } as ConnInfo;

  await handleGetOfflineReport(ctx, conn, Op.GET_OFFLINE_REPORT, 41);

  assert.equal(writeCalls.length, 0, '写池 ctx.pool 不得有任何查询');
  assert.ok(readCalls.some((c) => /FROM accounts/i.test(c.sql)), 'accounts 查询应走 readPool');
  const eventsCall = readCalls.find((c) => /FROM events/i.test(c.sql));
  assert.ok(eventsCall, 'events 查询应走 readPool');
  assert.match(eventsCall.sql, /ORDER BY\s+created_at\s+DESC/i, 'events 查询必须按 created_at DESC 排序以命中索引');
  assert.doesNotMatch(eventsCall.sql, /ORDER BY\s+id\s+ASC/i, '不应再使用 ORDER BY id ASC');
  assert.equal(eventsCall.params?.[2], 2000, 'LIMIT 应为 2000');
  assert.ok(readCalls.some((c) => /FROM agent_daily_reports/i.test(c.sql)), 'agent_daily_reports 查询应走 readPool');
  assert.ok(readCalls.some((c) => /FROM cities/i.test(c.sql)), 'loadCityState 查询应走 readPool');

  assert.equal(frames.length, 1);
  assert.equal(frames[0].ok, true);
  const data = frames[0].data as { offline: OfflineDigestView; agentReport: AgentDailyReportView | null };
  assert.ok(data.offline.seconds >= 3595 && data.offline.seconds <= 3660);
  assert.deepEqual(data.offline.gains, { gold: 100, wood: 250, food: 400, stone: 30, iron: 80 });
  assert.equal(data.offline.battles, 4);
  assert.equal(data.offline.troopsLost, 25);
  assert.equal(data.offline.npcRaids, 1);
  assert.equal(data.offline.mutinyLost, 10);
  assert.equal(data.offline.wildernessLost, 1);
  assert.equal(data.offline.wildernessInactiveLost, 1);
  assert.equal(data.offline.storageFull, null);
  assert.deepEqual(data.agentReport, { text: '一切平安', writtenAt: reportWrittenAt.toISOString() });
});

test('AISLG-390: 离线事件超过 2000 条时仅统计最近 2000 条（按 created_at DESC，不看 id）', async () => {
  const writeCalls: QueryCall[] = [];
  const readCalls: QueryCall[] = [];
  const baseTime = Date.now() - 86_400 * 1000;
  const lastOnline = new Date(baseTime);

  const events: FakeEventRow[] = [];
  // 500 条较早事件（刻意给更大的 id，验证不是按 id 选）
  for (let i = 0; i < 500; i += 1) {
    events.push({
      id: 10_000 + i,
      createdAt: baseTime + 1000 + i,
      type: 'march_completed',
      detail: { outcome: 'plunder_won', loot: { gold: 1 } },
    });
  }
  // 2000 条最近事件（刻意给较小的 id，每条 wood=2）
  for (let i = 0; i < 2000; i += 1) {
    events.push({
      id: 1 + i,
      createdAt: baseTime + 100_000 + i,
      type: 'march_completed',
      detail: { outcome: 'plunder_won', loot: { wood: 2 } },
    });
  }

  const writePool = makeRecorderPool(writeCalls, () => {
    throw new Error('GET_OFFLINE_REPORT 不应访问写池 ctx.pool');
  });
  const readPool = makeRecorderPool(readCalls, (sql, params) => {
    if (/FROM accounts/i.test(sql)) {
      return { rowCount: 1, rows: [{ last_online_at: lastOnline }] };
    }
    if (/FROM events/i.test(sql)) {
      return simulateEventsQuery(events, sql, params);
    }
    return { rowCount: 0, rows: [] };
  });

  const { ctx, frames } = makeCtx(writePool, readPool);
  await handleGetOfflineReport(ctx, { accountId: 'acc-heavy', role: 'player' } as ConnInfo, Op.GET_OFFLINE_REPORT, 7);

  assert.equal(writeCalls.length, 0);
  const data = frames[0].data as { offline: OfflineDigestView; agentReport: AgentDailyReportView | null };
  assert.equal(data.offline.battles, 2000, '应只统计 2000 条');
  assert.equal(data.offline.gains.gold, 0, '较早的 500 条事件不应被计入');
  assert.equal(data.offline.gains.wood, 4000, '最近的 2000 条事件（每条 wood=2）应全部计入');
  assert.equal(data.agentReport, null);
});

test('AISLG-390: 从未离线过（last_online_at 为 null）时写池零查询且跳过 events/loadCityState', async () => {
  const writeCalls: QueryCall[] = [];
  const readCalls: QueryCall[] = [];
  const writePool = makeRecorderPool(writeCalls, () => {
    throw new Error('GET_OFFLINE_REPORT 不应访问写池 ctx.pool');
  });
  const readPool = makeRecorderPool(readCalls, (sql) => {
    if (/FROM accounts/i.test(sql)) {
      return { rowCount: 1, rows: [{ last_online_at: null }] };
    }
    return { rowCount: 0, rows: [] };
  });
  const { ctx, frames } = makeCtx(writePool, readPool);

  await handleGetOfflineReport(ctx, { accountId: 'acc-new', role: 'player' } as ConnInfo, Op.GET_OFFLINE_REPORT, 1);

  assert.equal(writeCalls.length, 0);
  assert.equal(readCalls.some((c) => /FROM events/i.test(c.sql)), false);
  assert.equal(readCalls.some((c) => /FROM cities/i.test(c.sql)), false);
  const data = frames[0].data as { offline: OfflineDigestView; agentReport: AgentDailyReportView | null };
  assert.equal(data.offline.seconds, 0);
  assert.equal(data.offline.battles, 0);
});

test('AISLG-390: 未配置 readPool 时回退到 ctx.pool 正常工作', async () => {
  const writeCalls: QueryCall[] = [];
  const lastOnline = new Date(Date.now() - 120 * 1000);
  const writePool = makeRecorderPool(writeCalls, (sql) => {
    if (/FROM accounts/i.test(sql)) {
      return { rowCount: 1, rows: [{ last_online_at: lastOnline }] };
    }
    return { rowCount: 0, rows: [] };
  });
  const { ctx, frames } = makeCtx(writePool);

  await handleGetOfflineReport(ctx, { accountId: 'acc-fallback', role: 'player' } as ConnInfo, Op.GET_OFFLINE_REPORT, 2);

  assert.ok(writeCalls.some((c) => /FROM accounts/i.test(c.sql)));
  assert.ok(writeCalls.some((c) => /FROM events/i.test(c.sql)));
  assert.ok(writeCalls.some((c) => /FROM agent_daily_reports/i.test(c.sql)));
  assert.equal(frames[0].ok, true);
});
