// AISLG-368：独立模拟调度模块（不接入线上 Worker 入口）。
// 在同一 tick 内按策略决定行军阶段与其他任务的先后顺序，并复用候选核心
// runBoundedBatches 控制满批后的追加批数 / 时间预算。所有被调度的操作由调用方注入，
// 临时库评估脚本注入真实 processDueMarches / processDueBuilds，测试可注入假操作。
import {
  runBoundedBatches,
  type MarchBatchStopReason,
} from './march-priority-candidate';

export type MarchPlacement = 'after-others' | 'before-others';

export interface MarchPriorityPolicy {
  name: string;
  /** 'after-others' = 现行顺序；'before-others' = 本 tick 先结算行军再跑其他任务 */
  placement: MarchPlacement;
  maxBatchesPerTick: number;
  timeBudgetMs: number;
}

/** 现行默认：其他任务之后跑一批（最多 50 队） */
export const BASELINE_POLICY: MarchPriorityPolicy = Object.freeze({
  name: 'current',
  placement: 'after-others',
  maxBatchesPerTick: 1,
  timeBudgetMs: 0,
});

/** 方案一：只把行军提前到本 tick 其他任务之前，仍只跑一批 */
export const PRIORITY_POLICY: MarchPriorityPolicy = Object.freeze({
  name: 'priority',
  placement: 'before-others',
  maxBatchesPerTick: 1,
  timeBudgetMs: 0,
});

/** 方案二：保持现行顺序，满批后有界连续结算（批数 + 时间预算） */
export const BOUNDED_CONTINUOUS_POLICY: MarchPriorityPolicy = Object.freeze({
  name: 'continuous',
  placement: 'after-others',
  maxBatchesPerTick: 4,
  timeBudgetMs: 500,
});

/** 方案一 + 方案二组合：优先行军，且满批后有界连续结算 */
export const PRIORITY_CONTINUOUS_POLICY: MarchPriorityPolicy = Object.freeze({
  name: 'priority+continuous',
  placement: 'before-others',
  maxBatchesPerTick: 4,
  timeBudgetMs: 500,
});

export const EVAL_POLICIES: readonly MarchPriorityPolicy[] = Object.freeze([
  BASELINE_POLICY,
  PRIORITY_POLICY,
  BOUNDED_CONTINUOUS_POLICY,
  PRIORITY_CONTINUOUS_POLICY,
]);

export interface SimTask {
  name: string;
  run: () => Promise<void>;
}

export interface BatchCompletion {
  tickIndex: number;
  /** 本 tick 内第几次成功提交的批次（从 1 开始） */
  batchNumber: number;
  settled: number;
  /** 相对 tick 开始的虚拟偏移（毫秒） */
  startOffsetMs: number;
  endOffsetMs: number;
  /** tickStartMs + 对应偏移，用于与到期时刻比较 */
  virtualStartMs: number;
  virtualCompletedMs: number;
  durationMs: number;
}

export interface OtherTaskTiming {
  name: string;
  startOffsetMs: number;
  endOffsetMs: number;
  durationMs: number;
}

export interface SimulatedTickInput {
  policy: MarchPriorityPolicy;
  tickIndex: number;
  /** 本 tick 开始的虚拟 epoch 毫秒（脚本用 scenarioStart + tick * tickMs） */
  tickStartMs: number;
  /** 对应主循环 due.marches 探针；false 时本 tick 不调用行军批次 */
  marchDue: boolean;
  /** 换季检查；返回 reset 时本 tick 立即结束，不执行其他任务与行军 */
  seasonBarrier: () => Promise<'idle' | 'reset'>;
  otherTasks: readonly SimTask[];
  /** 真实或模拟的一批行军结算，返回本批结算数 */
  runMarchBatch: () => Promise<number>;
  /** 追加批次前的停止条件（如换季标记） */
  shouldStop?: () => boolean;
  /** 每个成功提交批次后回调（脚本用它在真实库里记录结算行） */
  onBatchComplete?: (event: BatchCompletion) => void | Promise<void>;
  /** 真实耗时时钟，测试可注入以确定性验证预算与延迟 */
  realNow?: () => number;
}

export interface SimulatedTickResult {
  seasonReset: boolean;
  /** 成功提交的批次数 */
  batches: number;
  /** 实际调用 runMarchBatch 的次数（含失败批次） */
  attemptedBatches: number;
  settled: number;
  stopReason: MarchBatchStopReason | 'not-due' | 'error';
  batchEvents: BatchCompletion[];
  otherTaskEvents: OtherTaskTiming[];
  /** 行军批次抛出的异常（模拟主循环既有 try/catch 后继续后续任务） */
  marchError?: unknown;
  tickDurationMs: number;
}

/**
 * 模拟一个主循环 tick：换季屏障 → 探针 →（按策略）行军批次与其他任务串行执行。
 * 行军批次抛错时停止追加批次、记录 marchError，并继续执行其余任务（与线上主循环
 * 各步骤独立 catch 的行为一致）。
 */
export async function simulateTick(input: SimulatedTickInput): Promise<SimulatedTickResult> {
  const realNow = input.realNow ?? (() => performance.now());
  const batchEvents: BatchCompletion[] = [];
  const otherTaskEvents: OtherTaskTiming[] = [];
  let elapsed = 0;
  let attemptedBatches = 0;
  let marchError: unknown;
  let marchBatches = 0;
  let marchSettled = 0;
  let stopReason: MarchBatchStopReason | 'not-due' | 'error' = input.marchDue ? 'season-reset' : 'not-due';

  const timed = async <T>(fn: () => Promise<T>): Promise<{ value: T; durationMs: number }> => {
    const started = realNow();
    try {
      const value = await fn();
      return { value, durationMs: Math.max(0, realNow() - started) };
    } catch (err) {
      elapsed += Math.max(0, realNow() - started);
      throw err;
    }
  };

  const season = await timed(input.seasonBarrier);
  elapsed += season.durationMs;
  if (season.value === 'reset') {
    return {
      seasonReset: true,
      batches: 0,
      attemptedBatches: 0,
      settled: 0,
      stopReason: 'season-reset',
      batchEvents,
      otherTaskEvents,
      tickDurationMs: elapsed,
    };
  }

  const runMarchPhase = async (): Promise<void> => {
    if (!input.marchDue) return;
    try {
      const result = await runBoundedBatches({
        maxBatchesPerTick: input.policy.maxBatchesPerTick,
        timeBudgetMs: input.policy.timeBudgetMs,
        now: () => elapsed,
        shouldStop: input.shouldStop ?? (() => false),
        runBatch: async () => {
          const startOffsetMs = elapsed;
          const startedAt = realNow();
          attemptedBatches += 1;
          try {
            const count = await input.runMarchBatch();
            const durationMs = Math.max(0, realNow() - startedAt);
            elapsed += durationMs;
            const endOffsetMs = elapsed;
            const event: BatchCompletion = {
              tickIndex: input.tickIndex,
              batchNumber: batchEvents.length + 1,
              settled: count,
              startOffsetMs,
              endOffsetMs,
              virtualStartMs: input.tickStartMs + startOffsetMs,
              virtualCompletedMs: input.tickStartMs + endOffsetMs,
              durationMs,
            };
            batchEvents.push(event);
            await input.onBatchComplete?.(event);
            return count;
          } catch (err) {
            elapsed += Math.max(0, realNow() - startedAt);
            throw err;
          }
        },
      });
      marchBatches = result.batches;
      marchSettled = result.settled;
      stopReason = result.stopReason;
    } catch (err) {
      // 候选核心已停止追加批次；这里对应主循环里的独立 try/catch，不影响后续任务。
      marchError = err;
      stopReason = 'error';
      marchBatches = batchEvents.length;
      marchSettled = batchEvents.reduce((sum, event) => sum + event.settled, 0);
    }
  };

  const runOtherPhase = async (): Promise<void> => {
    for (const task of input.otherTasks) {
      const startOffsetMs = elapsed;
      const startedAt = realNow();
      await task.run();
      const durationMs = Math.max(0, realNow() - startedAt);
      elapsed += durationMs;
      otherTaskEvents.push({
        name: task.name,
        startOffsetMs,
        endOffsetMs: elapsed,
        durationMs,
      });
    }
  };

  if (input.policy.placement === 'before-others') {
    await runMarchPhase();
    await runOtherPhase();
  } else {
    await runOtherPhase();
    await runMarchPhase();
  }

  return {
    seasonReset: false,
    batches: marchBatches,
    attemptedBatches,
    settled: marchSettled,
    stopReason,
    batchEvents,
    otherTaskEvents,
    marchError,
    tickDurationMs: elapsed,
  };
}
