// Worker 独立采样连接，仅在批次事务借用数据库连接时采样。
// AISLG-375：复用既有 lock-wait-sampler 的等待锁分类，增加批次等待阶段与冲突资源类别指标（仅固定枚举，零敏感数据）。
import type pg from 'pg';
import { currentTrace, type Trace } from '../../common/src/perf';
import { recordDbActivity, startLockWaitSampler } from '../../common/src/lock-wait-sampler';

export type BatchStage =
  | 'begin'
  | 'claim'
  | 'prelock'
  | 'caravan'
  | 'return'
  | 'settle_owner'
  | 'settle_target'
  | 'tile_lock'
  | 'resolve'
  | 'commit'
  | 'notify';

interface ActiveBatch {
  trace: Trace;
  stage: BatchStage;
}

export interface BatchTracker {
  setStage(stage: BatchStage): void;
  getStage(): BatchStage;
  untrack(): void;
}

const active = new Map<number, ActiveBatch>();

export function trackBatch(client: pg.PoolClient): BatchTracker {
  const pid = (client as unknown as { processID: number }).processID;
  const trace = currentTrace();
  const entry: ActiveBatch | undefined = trace && pid ? { trace, stage: 'begin' } : undefined;
  if (entry) active.set(pid, entry);
  return {
    setStage(stage: BatchStage) {
      if (entry) entry.stage = stage;
    },
    getStage(): BatchStage {
      return entry?.stage ?? 'begin';
    },
    untrack() {
      if (entry && active.get(pid) === entry) active.delete(pid);
    },
  };
}

export function startBatchSampling(options?: { connectionString?: string; intervalMs?: number }) {
  let sampled = new Map<number, { entry: ActiveBatch; stage: BatchStage }>();
  return startLockWaitSampler({
    name: 'slg-worker',
    connectionString: options?.connectionString,
    intervalMs: options?.intervalMs,
    activePids: () => {
      sampled = new Map([...active].map(([pid, entry]) => [pid, { entry, stage: entry.stage }]));
      return [...sampled.keys()];
    },
    onSample: (waiting, dt, waitPaths, activity) => {
      for (const [pid, { entry, stage }] of sampled) {
        if (active.get(pid) !== entry || entry.stage !== stage) continue;
        const v = entry.trace.values;
        if (waiting === null) {
          v.sample_errors = (v.sample_errors ?? 0) + 1;
          continue;
        }
        recordDbActivity(v, activity?.get(pid));
        if (waiting.has(pid)) {
          v.sampled_lock_ms = (v.sampled_lock_ms ?? 0) + dt;
          const path = waitPaths?.get(pid) ?? 'unclassified';
          v['wait_ms_' + path] = (v['wait_ms_' + path] ?? 0) + dt;
          v['wait_stage_ms_' + stage] = (v['wait_stage_ms_' + stage] ?? 0) + dt;
        }
      }
      sampled.clear();
    },
  });
}
