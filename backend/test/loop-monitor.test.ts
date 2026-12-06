import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  cpuPercent,
  flushLoopStats,
  formatLagAlert,
  formatLoopLine,
  lagMs,
  startLoopMonitor,
  type LoopMonitor,
} from '../api/src/loop-monitor';

function capture(fn: () => void): string[] {
  const lines: string[] = [];
  const log = console.log;
  const warn = console.warn;
  console.log = (l: string) => lines.push(l);
  console.warn = (l: string) => lines.push(l);
  try {
    fn();
  } finally {
    console.log = log;
    console.warn = warn;
  }
  return lines;
}

function busy(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* 同步忙循环 */
  }
}

describe('loop-monitor（AISLG-294）', () => {
  let monitor: LoopMonitor | undefined;
  afterEach(() => {
    monitor?.stop();
    monitor = undefined;
    delete process.env.DIAG_LOG;
  });

  it('cpuPercent：100 = 跑满一个核', () => {
    assert.equal(cpuPercent({ user: 500_000, system: 500_000 }, 1000), 100);
    assert.equal(cpuPercent({ user: 250_000, system: 0 }, 1000), 25);
    assert.equal(cpuPercent({ user: 1, system: 1 }, 0), 0);
  });

  it('lagMs 扣掉采样精度并下限取 0', () => {
    assert.equal(lagMs(21e6), 1);
    assert.equal(lagMs(5e6), 0);
  });

  it('输出格式', () => {
    const sample = { lagP50: 0, lagP99: 12.5, lagMax: 1500, cpuPct: 98.6 };
    assert.equal(
      formatLoopLine(sample, 300_000, 321),
      'loop window=5m lag_p50=0 lag_p99=12.5 lag_max=1500 cpu_pct=99 rss_mb=321',
    );
    assert.match(
      formatLagAlert(sample, { totalCount: 8, idleCount: 0, waitingCount: 82 }),
      /^event loop 卡顿 lag_max=1500 lag_p99=12.5 cpu_pct=99 pool_total=8 pool_idle=0 pool_waiting=82$/,
    );
  });

  it('忙循环让 lag_max 上升，打出 [loop-lag]，且 loop 行计入 CPU', async () => {
    monitor = startLoopMonitor({ totalCount: 8, idleCount: 0, waitingCount: 5 });
    assert.ok(monitor);
    await new Promise((r) => setTimeout(r, 60));
    busy(1300);
    await new Promise((r) => setTimeout(r, 60));
    let alerted = false;
    const lines = capture(() => {
      alerted = monitor!.check();
      monitor!.flushWindow();
    });
    assert.equal(alerted, true);
    const alert = lines.find((l) => l.includes('[loop-lag]'));
    assert.ok(alert && /pool_waiting=5/.test(alert));
    const loop = lines.find((l) => l.includes('[req-stats] loop window='));
    assert.ok(loop);
    const cpu = Number(/cpu_pct=(\d+)/.exec(loop)![1]);
    // 全量并行跑测试时进程会被抢占，只校验忙循环确实计进了 CPU；精确换算由 cpuPercent 的用例覆盖
    assert.ok(cpu >= 20, `cpu_pct=${cpu}`);
    const max = Number(/lag_max=([\d.]+)/.exec(loop)![1]);
    assert.ok(max >= 1000, `lag_max=${max}`);
  });

  it('空闲时不告警', async () => {
    monitor = startLoopMonitor();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(capture(() => assert.equal(monitor!.check(), false)).length, 0);
  });

  it('DIAG_LOG=0 时不采样不输出', () => {
    process.env.DIAG_LOG = '0';
    assert.equal(startLoopMonitor(), undefined);
    assert.equal(capture(() => flushLoopStats()).length, 0);
  });
});
