// AISLG-362：单个 Worker 的主 tick 串行执行，时间点只在本进程内相减。
// 非行军工作从 tick 开始累计到行军步骤，行军结束后继续累计到 tick 结束。
// 这样两批之间的空闲 tick 也能计入，但不会把定时器休眠当成任务占用。
import { addMetric } from '../../common/src/perf';

export const MARCH_BATCH_LIMIT = 50;
export const DUE_PROBE_LIMIT = MARCH_BATCH_LIMIT + 1;

export class MarchSchedule {
  private lastTimer: number;
  private tickStart = 0;
  private previousBatch?: number;
  private otherStart = 0;
  private otherMs = 0;
  private timerLag = 0;
  private skips = 0;
  private ticks = 0;
  private dueAtProbe?: number;

  constructor(private readonly interval: number, private readonly now = () => performance.now()) {
    this.lastTimer = now();
  }

  onTimer(busy: boolean): void {
    const at = this.now();
    this.timerLag = Math.max(this.timerLag, at - this.lastTimer - this.interval);
    this.lastTimer = at;
    if (busy) this.skips++;
  }

  beginTick(): void {
    this.tickStart = this.otherStart = this.now();
    this.dueAtProbe = undefined;
    this.ticks++;
  }

  recordProbe(due: number): void {
    this.dueAtProbe = due;
  }

  beginBatch(): void {
    const at = this.now();
    if (this.previousBatch !== undefined) {
      addMetric('batch_gap_ms', at - this.previousBatch);
      addMetric('batch_gap_samples', 1);
    }
    addMetric('timer_lag_ms', this.timerLag);
    addMetric('skipped_ticks', this.skips);
    addMetric('ticks_without_batch', Math.max(0, this.ticks - 1));
    addMetric('before_batch_ms', at - this.tickStart);
    addMetric('other_work_ms', this.otherMs + at - this.otherStart);
    if (this.dueAtProbe !== undefined) {
      addMetric('due_at_probe', this.dueAtProbe);
      addMetric('over_batch_limit', Number(this.dueAtProbe > MARCH_BATCH_LIMIT));
    } else {
      addMetric('probe_fallback', 1);
    }
    this.previousBatch = at;
    this.skips = this.timerLag = this.ticks = this.otherMs = 0;
  }

  endBatch(): void {
    this.otherStart = this.now();
  }

  endTick(): void {
    this.otherMs += this.now() - this.otherStart;
  }
}
