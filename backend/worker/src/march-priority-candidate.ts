// AISLG-368：行军优先 / 积压时有界连续结算的候选逻辑。
// 独立文件，不接入 Worker 默认主循环；评估通过后由用户决定是否启用。
// 复用现有 processDueMarches（单批 50 队、SKIP LOCKED、事务与状态守卫），
// 候选层只负责：满批后是否追加下一批、批数上限、时间预算与换季屏障。
import type pg from 'pg';
import { MARCH_BATCH_LIMIT, type MarchSchedule } from './march-schedule';
import { processDueMarches } from './world-tick';
import { isSeasonResetting } from './season-busy';

export type MarchBatchStopReason =
  | 'short-batch'
  | 'max-batches'
  | 'time-budget'
  | 'season-reset';

export interface BoundedBatchRunResult {
  /** 成功提交的批次数（失败批次不计入） */
  batches: number;
  /** 成功结算的行军数 */
  settled: number;
  stopReason: MarchBatchStopReason;
}

export interface BoundedBatchRunnerOptions {
  /** 单次调用最多执行的批数（>= 1） */
  maxBatchesPerTick: number;
  /** 从首次批次开始累计的时间预算（毫秒）；仅限制追加批次，首批始终尝试 */
  timeBudgetMs: number;
  /** 执行一批并返回实际结算数量；抛错时立即停止调用方追加批次 */
  runBatch: () => Promise<number>;
  now?: () => number;
  /** 为真时停止（含首批之前）；默认 false，候选入口默认接换季屏障 */
  shouldStop?: () => boolean;
}

/**
 * 有界连续结算核心：串行调用 runBatch，仅在上一批刚好领满 50 队时追加，
 * 受批数与时间预算约束。任何一批抛错都原样抛出，不再追加后续批次。
 */
export async function runBoundedBatches(options: BoundedBatchRunnerOptions): Promise<BoundedBatchRunResult> {
  const maxBatches = options.maxBatchesPerTick;
  if (!Number.isInteger(maxBatches) || maxBatches < 1) {
    throw new RangeError('maxBatchesPerTick 必须是 >= 1 的整数');
  }
  const budgetMs = options.timeBudgetMs;
  if (!Number.isFinite(budgetMs) || budgetMs < 0) {
    throw new RangeError('timeBudgetMs 必须是 >= 0 的有限数值');
  }
  const now = options.now ?? (() => performance.now());
  const shouldStop = options.shouldStop ?? (() => false);
  const startedAt = now();
  let batches = 0;
  let settled = 0;
  for (;;) {
    if (shouldStop()) {
      return { batches, settled, stopReason: 'season-reset' };
    }
    if (batches >= maxBatches) {
      return { batches, settled, stopReason: 'max-batches' };
    }
    if (batches > 0 && now() - startedAt >= budgetMs) {
      return { batches, settled, stopReason: 'time-budget' };
    }
    // 异常直接向上抛出，调用方（Worker 主循环既有 catch）负责记录，绝不继续追加批次。
    const count = await options.runBatch();
    batches += 1;
    settled += count;
    if (count < MARCH_BATCH_LIMIT) {
      return { batches, settled, stopReason: 'short-batch' };
    }
  }
}

export interface MarchCandidateBudget {
  maxBatchesPerTick: number;
  timeBudgetMs: number;
}

/** 候选默认预算：最多 4 批（2 tick 能清 400 队），单次 tick 追加批次预算 500ms */
export const DEFAULT_MARCH_CANDIDATE_BUDGET: Readonly<MarchCandidateBudget> = Object.freeze({
  maxBatchesPerTick: 4,
  timeBudgetMs: 500,
});

export interface CandidateMarchRunOptions extends Partial<MarchCandidateBudget> {
  /** 透传给现有行军批次（诊断计时用），不修改其计时语义 */
  schedule?: MarchSchedule;
  now?: () => number;
  /** 额外停止条件；候选入口始终叠加换季屏障 */
  shouldStop?: () => boolean;
}

/** 候选入口：真实调用现有 processDueMarches，满批后按批数与时间预算继续。 */
export function runCandidateMarchBatches(
  pool: pg.Pool,
  options: CandidateMarchRunOptions = {},
): Promise<BoundedBatchRunResult> {
  return runBoundedBatches({
    maxBatchesPerTick: options.maxBatchesPerTick ?? DEFAULT_MARCH_CANDIDATE_BUDGET.maxBatchesPerTick,
    timeBudgetMs: options.timeBudgetMs ?? DEFAULT_MARCH_CANDIDATE_BUDGET.timeBudgetMs,
    now: options.now,
    // 换季屏障不可绕过：即使调用方没传 shouldStop 也会检查。
    shouldStop: () => isSeasonResetting() || (options.shouldStop?.() ?? false),
    runBatch: () => processDueMarches(pool, options.schedule),
  });
}
