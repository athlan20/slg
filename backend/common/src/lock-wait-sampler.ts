// 数据库锁等待采样（AISLG-327）：独立于连接池的小连接，按固定间隔查询
// pg_stat_activity 中当前被请求 / 行军批次借出的后端，查询活动、等待锁路径及阻塞方类别。
// AISLG-367 起同时按 pg_locks / pg_class 归出固定等待路径（表级锁 / 元组 / transactionid），
// 只输出白名单分类，不保留 SQL 原文、参数或玩家信息。
// 只在有跟踪的借出连接时查询（没借出直接跳过），拿不到结果时回调 null，调用方标明「无法归因」。
// 采样值是按间隔估算的下界（默认 200ms 粒度），只用于把真实行锁等待从「其余耗时」里分出来。
// DIAG_LOG=0 时不启动、不建连接、不起定时器。

import net from 'node:net';
import pg from 'pg';
import { readDbConfig } from './db';
import { diagEnabled, diagLogThrottled, quoteText } from './diag-log';
import { errorCodeOf } from './db-diag';
import { waitPathOf } from './sql-diagnostics';

export const LOCK_SAMPLE_INTERVAL_MS = 200;
const LOCK_SAMPLE_THROTTLE_MS = 10_000;
const QUERY_TIMEOUT_MS = 1_000;

const WAITING_SQL = `
  WITH active AS MATERIALIZED (
    SELECT a.pid, a.state, a.wait_event_type,
           CASE WHEN a.wait_event_type = 'Lock' THEN pg_blocking_pids(a.pid) ELSE '{}'::int[] END AS blocker_pids
    FROM pg_stat_activity a WHERE a.pid = ANY($1::int[])
  )
  SELECT a.pid, a.state, a.wait_event_type, l.locktype, c.relname AS relation,
         CASE WHEN cardinality(a.blocker_pids) > 0
              THEN ARRAY(SELECT b.application_name FROM pg_stat_activity b WHERE b.pid = ANY(a.blocker_pids))
              ELSE '{}'::text[] END AS blockers
  FROM active a
  LEFT JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted AND a.wait_event_type = 'Lock'
  LEFT JOIN pg_class c ON c.oid = l.relation`;

export interface WaitingLockRow {
  pid: number | string;
  locktype?: string | null;
  relation?: string | null;
  state?: string | null;
  wait_event_type?: string | null;
  blockers?: string[];
}

export type DbActivity = 'lock' | 'io' | 'lwlock' | 'ipc' | 'active_no_wait' | 'idle' | 'other' | 'unknown';
export type BlockerRole = 'api' | 'api_read' | 'worker' | 'maintenance' | 'other' | 'unknown';
export interface ActivityObservation {
  activity: DbActivity;
  blockers: Set<BlockerRole>;
}

function activityOf(row: WaitingLockRow): DbActivity {
  switch (row.wait_event_type) {
    case 'Lock': return 'lock';
    case 'IO': return 'io';
    case 'LWLock': return 'lwlock';
    case 'IPC': return 'ipc';
  }
  if (row.state === 'idle' || row.state === 'idle in transaction' || row.state === 'idle in transaction (aborted)') return 'idle';
  if (row.state === 'active') return row.wait_event_type === null ? 'active_no_wait' : 'other';
  return row.state && row.state !== 'disabled' ? 'other' : 'unknown';
}

function blockerRole(name: string): BlockerRole {
  switch (name) {
    case 'slg-api': return 'api';
    case 'slg-api-read': return 'api_read';
    case 'slg-worker': return 'worker';
    case 'slg-api-maint':
    case 'slg-worker-maint':
    case 'slg-retention': return 'maintenance';
    default: return 'other';
  }
}

export function recordDbActivity(values: Record<string, number>, observation?: ActivityObservation): void {
  const activity = observation?.activity ?? 'unknown';
  const key = 'db_observed_' + activity + '_ticks';
  values[key] = (values[key] ?? 0) + 1;
  for (const role of observation?.blockers ?? []) {
    const blocker = 'db_blocked_by_' + role + '_ticks';
    values[blocker] = (values[blocker] ?? 0) + 1;
  }
}

export interface LockWaitSamplerOptions {
  /** 进程名（如 slg-api），用于独立连接的 application_name 与日志 */
  name: string;
  /** 当前仍有请求借出的数据库后端 pid；为空时直接跳过查询 */
  activePids: () => number[];
  /** waiting 为等待 Lock 的 pid 集合；null 表示本轮采样失败 / 无法归因；waitPaths 为本轮等待锁的固定路径分类 */
  onSample: (waitingPids: Set<number> | null, dtMs: number, waitPaths?: Map<number, string> | null,
    activity?: Map<number, ActivityObservation>) => void;
  /** 注入查询实现（测试用）；默认用独立 pg.Client */
  queryWaitingPids?: (pids: number[]) => Promise<number[]>;
  /** 注入等待锁明细（测试用） */
  queryWaitingLocks?: (pids: number[]) => Promise<WaitingLockRow[]>;
  /** 覆盖独立连接串（只用于临时库集成测试；生产不传，沿用 readDbConfig） */
  connectionString?: string;
  intervalMs?: number;
  clock?: () => number;
  /** 是否起内部定时器（默认是；测试可关掉后手动 tick） */
  startTimer?: boolean;
}

export interface LockWaitSampler {
  /** 执行一轮采样（定时器调用；测试可直接调用） */
  tick(): Promise<void>;
  stop(): void;
}

interface WaitingLocksResult {
  pids: number[];
  paths: Map<number, string> | null;
  activity?: Map<number, ActivityObservation>;
}

interface SamplerQuery {
  query(pids: number[]): Promise<WaitingLocksResult>;
  close(): void;
}

function collectWaitingLocks(rows: WaitingLockRow[]): WaitingLocksResult {
  const pids = new Set<number>();
  const paths = new Map<number, string>();
  const activity = new Map<number, ActivityObservation>();
  for (const row of rows) {
    const pid = Number(row.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      continue;
    }
    // 注入旧版测试结果只包含锁定行。生产查询始终返回 state 和 wait_event_type。
    const observed = row.state !== undefined || row.wait_event_type !== undefined;
    if (observed) {
      const state = activityOf(row);
      const blockers = new Set((row.blockers ?? []).map(blockerRole));
      if (state === 'lock' && !blockers.size) blockers.add('unknown');
      activity.set(pid, { activity: state, blockers });
      if (state !== 'lock') continue;
    }
    pids.add(pid);
    if (!paths.has(pid)) {
      paths.set(pid, waitPathOf(row.locktype ?? null, row.relation ?? null));
    }
  }
  return { pids: [...pids], paths, activity };
}

function pgQuery(name: string, connectionString?: string): SamplerQuery {
  const config = {
    ...(connectionString ? { connectionString } : readDbConfig()),
    application_name: `${name}-lock-sample`,
    connectionTimeoutMillis: 2_000,
    query_timeout: QUERY_TIMEOUT_MS,
    statement_timeout: QUERY_TIMEOUT_MS,
  };
  let client: pg.Client | null = null;

  const socketOf = (c: pg.Client): net.Socket | undefined =>
    (c as unknown as { connection?: { stream?: net.Socket } }).connection?.stream;

  const close = (): void => {
    const current = client;
    client = null;
    if (current) {
      socketOf(current)?.destroy();
      void current.end().catch(() => undefined);
    }
  };

  return {
    async query(pids: number[]): Promise<WaitingLocksResult> {
      if (!client) {
        const fresh = new pg.Client(config);
        try {
          await fresh.connect();
        } catch (err) {
          socketOf(fresh)?.destroy();
          void fresh.end().catch(() => undefined);
          throw err;
        }
        // 独立采样连接不阻止进程退出（定时器也已 unref）
        socketOf(fresh)?.unref();
        fresh.on('error', () => {
          if (client === fresh) {
            close();
          }
        });
        client = fresh;
      }
      const res = await client.query(WAITING_SQL, [pids]);
      return collectWaitingLocks(res.rows as WaitingLockRow[]);
    },
    close,
  };
}

/**
 * 启动锁等待采样。DIAG_LOG=0 时返回空实现（不建连接、不起定时器）。
 */
export function startLockWaitSampler(options: LockWaitSamplerOptions): LockWaitSampler {
  if (!diagEnabled()) {
    return { tick: async () => undefined, stop: () => undefined };
  }
  const intervalMs = options.intervalMs ?? LOCK_SAMPLE_INTERVAL_MS;
  const clock = options.clock ?? Date.now;
  const query: SamplerQuery = options.queryWaitingLocks
    ? {
        query: async (pids) => collectWaitingLocks(await options.queryWaitingLocks!(pids)),
        close: () => undefined,
      }
    : options.queryWaitingPids
      ? {
          query: async (pids) => ({ pids: await options.queryWaitingPids!(pids), paths: null }),
          close: () => undefined,
        }
      : pgQuery(options.name, options.connectionString);

  let stopped = false;
  let running = false;
  let lastTickAt = clock();
  let timer: NodeJS.Timeout | undefined;

  const tick = async (): Promise<void> => {
    if (stopped || running) {
      return;
    }
    const now = clock();
    // 采样间隔估算：跳过或慢查询后的长间隔按一个周期封顶，避免把未观测时间算成锁等待
    const dtMs = Math.min(intervalMs, Math.max(0, now - lastTickAt));
    // 没有请求借出连接：跳过查询，清掉等待基线，避免下次把空闲时间算成锁等待
    const pids = options.activePids();
    if (pids.length === 0) {
      lastTickAt = now;
      return;
    }
    running = true;
    lastTickAt = now;
    try {
      const result = await query.query(pids);
      if (!stopped) {
        options.onSample(new Set(result.pids), dtMs, result.paths, result.activity);
      }
    } catch (err) {
      query.close();
      if (!stopped) {
        options.onSample(null, dtMs);
        diagLogThrottled(
          `lock-wait-failed:${options.name}`,
          LOCK_SAMPLE_THROTTLE_MS,
          'lock-wait',
          `sample-failed name=${options.name} code=${errorCodeOf(err)} msg=${quoteText(err instanceof Error ? err.message : String(err))}`,
          'warn',
        );
      }
    } finally {
      running = false;
    }
  };

  if (options.startTimer !== false) {
    timer = setInterval(() => {
      void tick();
    }, intervalMs);
    timer.unref();
  }

  const stop = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    if (timer) {
      clearInterval(timer);
    }
    query.close();
  };

  return { tick, stop };
}
