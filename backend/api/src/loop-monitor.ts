// 事件循环与进程 CPU 诊断（AISLG-294）：区分「池不够」和「Node 主线程跑满」。
// - 每 5 分钟随 [req-stats] 输出一行 `loop window=5m lag_p50= lag_p99= lag_max= cpu_pct= rss_mb=`
// - 每 10 秒检查一次，这 10 秒内 lag_max >= 1000ms 时打 [loop-lag]（含池 total/idle/waiting），每分钟最多 1 行
// 延迟统计用 perf_hooks.monitorEventLoopDelay（采样精度 20ms）；它记录的是定时器实际触发间隔，
// 空闲时也约等于精度本身，所以输出时减去精度并下限取 0，让「无卡顿」显示为 0。
// DIAG_LOG=0 时不采样不输出；定时器全部 unref。

import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { diagEnabled, diagLog, diagLogThrottled } from '../../common/src/diag-log';

export const LOOP_RESOLUTION_MS = 20;
export const LOOP_LAG_ALERT_MS = 1000;
export const LOOP_CHECK_INTERVAL_MS = 10_000;
export const LOOP_ALERT_THROTTLE_MS = 60_000;

export interface PoolSnapshot {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
}

export interface LoopSample {
  lagP50: number;
  lagP99: number;
  lagMax: number;
  cpuPct: number;
}

/** 窗口内 CPU 占用百分比：(user+system 微秒) / 墙钟微秒，100 = 跑满一个核 */
export function cpuPercent(delta: NodeJS.CpuUsage, wallMs: number): number {
  if (wallMs <= 0) {
    return 0;
  }
  return ((delta.user + delta.system) / (wallMs * 1000)) * 100;
}

function cpuDelta(now: NodeJS.CpuUsage, prev: NodeJS.CpuUsage): NodeJS.CpuUsage {
  return { user: now.user - prev.user, system: now.system - prev.system };
}

/** 直方图纳秒值转毫秒并扣掉采样精度，保留一位小数 */
export function lagMs(nanos: number): number {
  const ms = Math.max(0, nanos / 1e6 - LOOP_RESOLUTION_MS);
  return Math.round(ms * 10) / 10;
}

export function formatLoopLine(sample: LoopSample, windowMs: number, rssMb: number): string {
  const window = windowMs % 60_000 === 0 ? `${windowMs / 60_000}m` : `${windowMs / 1000}s`;
  return (
    `loop window=${window} lag_p50=${sample.lagP50} lag_p99=${sample.lagP99} ` +
    `lag_max=${sample.lagMax} cpu_pct=${Math.round(sample.cpuPct)} rss_mb=${rssMb}`
  );
}

export function formatLagAlert(sample: LoopSample, pool: PoolSnapshot | null): string {
  const poolText = pool
    ? ` pool_total=${pool.totalCount} pool_idle=${pool.idleCount} pool_waiting=${pool.waitingCount}`
    : '';
  return (
    `event loop 卡顿 lag_max=${sample.lagMax} lag_p99=${sample.lagP99} ` +
    `cpu_pct=${Math.round(sample.cpuPct)}${poolText}`
  );
}

/** 一段采样区间：自己的直方图 + CPU 基线，take() 取出并重新开始 */
class Span {
  private histogram: IntervalHistogram = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
  private startedAt = Date.now();
  private cpuBase = process.cpuUsage();

  constructor() {
    this.histogram.enable();
  }

  take(): { sample: LoopSample; wallMs: number } {
    const now = Date.now();
    const wallMs = now - this.startedAt;
    const sample: LoopSample = {
      lagP50: lagMs(this.histogram.percentile(50)),
      lagP99: lagMs(this.histogram.percentile(99)),
      lagMax: lagMs(this.histogram.max),
      cpuPct: cpuPercent(cpuDelta(process.cpuUsage(), this.cpuBase), wallMs),
    };
    this.histogram.reset();
    this.startedAt = now;
    this.cpuBase = process.cpuUsage();
    return { sample, wallMs };
  }

  stop(): void {
    this.histogram.disable();
  }
}

export interface LoopMonitor {
  /** 输出 loop 统计行并重置窗口（随 [req-stats] 调用） */
  flushWindow(): void;
  /** 执行一次 10 秒检查；返回是否触发了告警条件（限流前），便于测试 */
  check(): boolean;
  stop(): void;
}

let active: LoopMonitor | undefined;

/** 启动监控；DIAG_LOG=0 时返回 undefined。pool 只用来读计数 */
export function startLoopMonitor(pool?: PoolSnapshot): LoopMonitor | undefined {
  if (!diagEnabled()) {
    return undefined;
  }
  active?.stop();
  const windowSpan = new Span();
  const checkSpan = new Span();
  const monitor: LoopMonitor = {
    flushWindow() {
      const { sample, wallMs } = windowSpan.take();
      diagLog('req-stats', formatLoopLine(sample, wallMs, Math.round(process.memoryUsage().rss / 1048576)));
    },
    check() {
      const { sample } = checkSpan.take();
      if (sample.lagMax < LOOP_LAG_ALERT_MS) {
        return false;
      }
      const snap = pool
        ? { totalCount: pool.totalCount, idleCount: pool.idleCount, waitingCount: pool.waitingCount }
        : null;
      diagLogThrottled('loop-lag', LOOP_ALERT_THROTTLE_MS, 'loop-lag', formatLagAlert(sample, snap), 'warn');
      return true;
    },
    stop() {
      clearInterval(timer);
      windowSpan.stop();
      checkSpan.stop();
      if (active === monitor) {
        active = undefined;
      }
    },
  };
  const timer = setInterval(() => monitor.check(), LOOP_CHECK_INTERVAL_MS);
  timer.unref();
  active = monitor;
  return monitor;
}

/** 输出当前监控的 loop 窗口行；未启动时什么都不做 */
export function flushLoopStats(): void {
  active?.flushWindow();
}
