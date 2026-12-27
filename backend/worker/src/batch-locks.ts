// Worker 独立采样连接，仅在批次事务借用数据库连接时采样。
import type pg from 'pg';
import { currentTrace, type Trace } from '../../common/src/perf';
import { startLockWaitSampler } from '../../common/src/lock-wait-sampler';

const active = new Map<number, Trace>();

export function trackBatch(client: pg.PoolClient) {
  const pid = (client as unknown as { processID: number }).processID;
  const trace = currentTrace();
  if (trace && pid) active.set(pid, trace);
  return () => { active.delete(pid); };
}

export function startBatchSampling() {
  let sampled = new Map<number, Trace>();
  return startLockWaitSampler({
    name: 'slg-worker',
    activePids: () => {
      sampled = new Map(active);
      return [...sampled.keys()];
    },
    onSample: (waiting, dt) => {
      for (const [pid, trace] of sampled) {
        if (active.get(pid) !== trace) continue;
        const v = trace.values;
        if (waiting === null) v.sample_errors = (v.sample_errors ?? 0) + 1;
        else v.sampled_lock_ms = (v.sampled_lock_ms ?? 0) + (waiting.has(pid) ? dt : 0);
      }
      sampled.clear();
    },
  });
}
