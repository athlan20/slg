// AISLG-362 / AISLG-366：单个 Worker 的主 tick 串行执行，时间点只在本进程内相减。
// 非行军工作从 tick 开始累计到行军步骤，行军结束后继续累计到 tick 结束。
// 这样两批之间的空闲 tick 也能计入，但不会把定时器休眠当成任务占用。
// AISLG-366：主循环各非行军步骤按固定标签记录耗时、单次最大值、执行次数和失败次数。
import { addMetric, maxMetric } from '../../common/src/perf';

export const MARCH_BATCH_LIMIT = 50;
export const DUE_PROBE_LIMIT = MARCH_BATCH_LIMIT + 1;

/** 主循环非行军步骤的固定标签（只允许这些值，避免把动态文本写进指标键） */
export const WORKER_TASK_LABELS = [
  'season',
  'due_probe',
  'builds',
  'recruits',
  'defense_crafts',
  'starvation',
  'topup_orders',
  'redeem_attempts',
  'troop_pools',
  'reserves',
  'harvest_orders',
  'facilities',
  'hero_salaries',
  'hero_loyalty',
  'hero_training',
  'arena_rewards',
  'alliances',
  'alliance_rallies',
  'alliance_helps',
  'inactive_territories',
  'luoyang',
  'famous_tenure',
  'market_orders',
  'battlefield',
  'yellow_turban',
  'moving_targets',
  'research',
  'fog_exploration',
  'npc_attacks',
  'stratagem_purge',
  'city_transfer_expire',
  'city_transfer_notify',
] as const;
export type WorkerTaskLabel = typeof WORKER_TASK_LABELS[number];

interface TaskStats {
  ms: number;
  maxMs: number;
  count: number;
  errors: number;
}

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
  private taskStats = new Map<WorkerTaskLabel, TaskStats>();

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

  /** 记录一次主循环子任务；异常原样抛回，调用方原有 catch / 日志 / 控制流不变 */
  async runTask<T>(label: WorkerTaskLabel, fn: () => Promise<T> | T): Promise<T> {
    const start = this.now();
    let failed = false;
    try {
      return await fn();
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      const elapsed = Math.max(0, this.now() - start);
      const stat = this.taskStats.get(label) ?? { ms: 0, maxMs: 0, count: 0, errors: 0 };
      stat.ms += elapsed;
      stat.maxMs = Math.max(stat.maxMs, elapsed);
      stat.count += 1;
      if (failed) stat.errors += 1;
      this.taskStats.set(label, stat);
    }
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
    for (const [label, stat] of this.taskStats) {
      addMetric(`task_${label}_ms`, stat.ms);
      maxMetric(`task_${label}_max_ms`, stat.maxMs);
      addMetric(`task_${label}_count`, stat.count);
      addMetric(`task_${label}_errors`, stat.errors);
    }
    if (this.dueAtProbe !== undefined) {
      addMetric('due_at_probe', this.dueAtProbe);
      addMetric('over_batch_limit', Number(this.dueAtProbe > MARCH_BATCH_LIMIT));
    } else {
      addMetric('probe_fallback', 1);
    }
    this.previousBatch = at;
    this.skips = this.timerLag = this.ticks = this.otherMs = 0;
    this.taskStats.clear();
  }

  endBatch(): void {
    this.otherStart = this.now();
  }

  endTick(): void {
    this.otherMs += this.now() - this.otherStart;
  }
}

/** 诊断关闭（schedule 为空）时直接执行，不额外计时或收集 */
export function runWorkerTask<T>(
  schedule: MarchSchedule | undefined,
  label: WorkerTaskLabel,
  fn: () => Promise<T> | T,
): Promise<T> | T {
  return schedule ? schedule.runTask(label, fn) : fn();
}
