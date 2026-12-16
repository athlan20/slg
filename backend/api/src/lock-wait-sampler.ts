// 数据库锁等待采样（AISLG-327）：独立于连接池的小连接，按固定间隔查询
// pg_stat_activity 中当前被请求借出、且 wait_event_type='Lock' 的后端 pid。
// 只在 API 有借出连接时才查询（没借出直接跳过），拿不到结果时回调 null，调用方标明「无法归因」。
// 采样值是按间隔估算的下界（默认 200ms 粒度），只用于把真实行锁等待从「其余耗时」里分出来。
// DIAG_LOG=0 时不启动、不建连接、不起定时器。

import net from 'node:net';
import pg from 'pg';
import { readDbConfig } from '../../common/src/db';
import { diagEnabled, diagLogThrottled, quoteText } from '../../common/src/diag-log';
import { errorCodeOf } from '../../common/src/db-diag';

export const LOCK_SAMPLE_INTERVAL_MS = 200;
const LOCK_SAMPLE_THROTTLE_MS = 10_000;
const QUERY_TIMEOUT_MS = 1_000;

const WAITING_SQL =
  `SELECT pid FROM pg_stat_activity ` +
  `WHERE pid = ANY($1::int[]) AND wait_event_type = 'Lock'`;

export interface LockWaitSamplerOptions {
  /** 进程名（如 slg-api），用于独立连接的 application_name 与日志 */
  name: string;
  /** 当前仍有请求借出的数据库后端 pid；为空时直接跳过查询 */
  activePids: () => number[];
  /** waiting 为等待 Lock 的 pid 集合；null 表示本轮采样失败 / 无法归因 */
  onSample: (waitingPids: Set<number> | null, dtMs: number) => void;
  /** 注入查询实现（测试用）；默认用独立 pg.Client */
  queryWaitingPids?: (pids: number[]) => Promise<number[]>;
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

interface SamplerQuery {
  query(pids: number[]): Promise<number[]>;
  close(): void;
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
    async query(pids: number[]): Promise<number[]> {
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
      return (res.rows as { pid?: number | string }[])
        .map((row) => Number(row.pid))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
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
  const query: SamplerQuery = options.queryWaitingPids
    ? { query: options.queryWaitingPids, close: () => undefined }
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
      const waiting = await query.query(pids);
      if (!stopped) {
        options.onSample(new Set(waiting), dtMs);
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
