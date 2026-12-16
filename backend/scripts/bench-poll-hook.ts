// AISLG-330：仅由压测启动的 API 子进程 require，用于统计各 pg 连接池的拿连接等待时间与池并发峰值。
// 不改变 API 行为；进程退出时同步写出 JSON 到 POLL_POOL_STATS_FILE。

import fs from 'node:fs';
import pg from 'pg';

interface PoolAcc {
  connects: number;
  waits: number[];
  pending: number;
  maxPending: number;
  maxTotal: number;
  maxIdle: number;
  maxWaiting: number;
}

const globalKey = '__aislg330PollPoolHook';
const globalStore = globalThis as unknown as Record<string, unknown>;
if (!globalStore[globalKey]) {
  globalStore[globalKey] = true;
  const pools = new Map<string, PoolAcc>();

  const poolNameOf = (pool: pg.Pool): string => {
    const options = (pool as unknown as { options?: { application_name?: string } }).options;
    return options?.application_name ?? 'unknown';
  };
  const accOf = (name: string): PoolAcc => {
    let acc = pools.get(name);
    if (!acc) {
      acc = { connects: 0, waits: [], pending: 0, maxPending: 0, maxTotal: 0, maxIdle: 0, maxWaiting: 0 };
      pools.set(name, acc);
    }
    return acc;
  };

  const original = pg.Pool.prototype.connect as unknown as (this: pg.Pool, ...args: unknown[]) => unknown;
  pg.Pool.prototype.connect = function wrappedConnect(this: pg.Pool, ...args: unknown[]): unknown {
    const pool = this;
    const acc = accOf(poolNameOf(pool));
    acc.connects += 1;
    acc.pending += 1;
    acc.maxPending = Math.max(acc.maxPending, acc.pending);
    const started = performance.now();
    const settle = (): void => {
      const elapsed = performance.now() - started;
      acc.pending -= 1;
      acc.waits.push(elapsed);
      const p = pool as unknown as { totalCount?: number; idleCount?: number; waitingCount?: number };
      acc.maxTotal = Math.max(acc.maxTotal, p.totalCount ?? 0);
      acc.maxIdle = Math.max(acc.maxIdle, p.idleCount ?? 0);
      acc.maxWaiting = Math.max(acc.maxWaiting, p.waitingCount ?? 0);
    };
    const callback = args[0];
    if (typeof callback === 'function') {
      const wrapped = function (this: unknown, ...cbArgs: unknown[]): unknown {
        settle();
        return (callback as (...a: unknown[]) => unknown).apply(this, cbArgs);
      };
      args[0] = wrapped;
      return original.apply(pool, args);
    }
    const result = original.apply(pool, args);
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      return (result as Promise<unknown>).then(
        (client) => { settle(); return client; },
        (err) => { settle(); throw err; },
      );
    }
    settle();
    return result;
  } as unknown as typeof pg.Pool.prototype.connect;

  const percentile = (sorted: number[], p: number): number | null => {
    if (sorted.length === 0) return null;
    return Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)].toFixed(3));
  };
  const writeStats = (): void => {
    const file = process.env.POLL_POOL_STATS_FILE;
    if (!file) return;
    const byPool: Record<string, unknown> = {};
    for (const [name, acc] of pools) {
      const sorted = [...acc.waits].sort((a, b) => a - b);
      const sum = sorted.reduce((total, value) => total + value, 0);
      byPool[name] = {
        connects: acc.connects,
        waitMs: {
          p50: percentile(sorted, 0.5),
          p95: percentile(sorted, 0.95),
          p99: percentile(sorted, 0.99),
          max: percentile(sorted, 1),
          sum: Number(sum.toFixed(3)),
          avg: acc.connects > 0 ? Number((sum / acc.connects).toFixed(3)) : null,
        },
        waitGt1Ms: sorted.filter((value) => value > 1).length,
        waitGt10Ms: sorted.filter((value) => value > 10).length,
        maxPending: acc.maxPending,
        maxTotal: acc.maxTotal,
        maxIdle: acc.maxIdle,
        maxWaiting: acc.maxWaiting,
      };
    }
    try {
      fs.writeFileSync(file, JSON.stringify({ pools: byPool }));
    } catch {
      // 统计写失败不影响 API 退出
    }
  };
  const resetFile = process.env.POLL_POOL_RESET_FILE;
  const ackFile = process.env.POLL_POOL_RESET_ACK_FILE;
  if (resetFile && ackFile) {
    const timer = setInterval(() => {
      try {
        if (!fs.existsSync(resetFile)) return;
        pools.clear();
        fs.writeFileSync(ackFile, String(Date.now()));
        fs.unlinkSync(resetFile);
      } catch {
        // 控制文件异常不影响压测
      }
    }, 25);
    timer.unref();
  }
  process.on('exit', writeStats);
}
