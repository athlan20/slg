// AISLG-360：只记录固定分类，禁止把异常内容、数据库 detail 或外部错误码作为标签。
import pg from 'pg';
import { Op } from '../../common/src/protocol';
import { currentTrace, type Trace } from '../../common/src/perf';

type Stage = 'connect' | 'begin' | 'city' | 'production' | 'check' | 'target' | 'hero'
  | 'army' | 'insert' | 'event' | 'commit' | 'response' | 'error_state';
type Reason = 'city_missing' | 'coordinates_missing' | 'database' | 'application' | 'unknown';
const stages = new WeakMap<Trace, Stage>();

export function marchStage(stage: Stage): void {
  const trace = currentTrace();
  if (trace) stages.set(trace, stage);
}

export function marchInternal(reason: Reason): void {
  const trace = currentTrace();
  if (!trace || (trace.op !== 'march' && trace.op !== 'scout') || trace.internalFailure) return;
  const stage = stages.get(trace) ?? 'route';
  trace.internalFailure = true;
  trace.values['internal_reason_' + reason] = 1;
  trace.values['internal_stage_' + stage] = 1;
}

function classify(err: unknown): Reason {
  if (err instanceof pg.DatabaseError) return 'database';
  if (!(err instanceof Error)) return 'unknown';
  const code = (err as NodeJS.ErrnoException).code;
  if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE'].includes(code ?? '') ||
      err.message === 'timeout exceeded when trying to connect' ||
      err.message === 'Query read timeout' || err.message === 'Connection terminated unexpectedly') {
    return 'database';
  }
  const trace = currentTrace();
  return trace && stages.get(trace) === 'connect' ? 'database' : 'application';
}

export function reportRouteException(op: number, err: unknown): void {
  if (op !== Op.MARCH && op !== Op.SCOUT) {
    console.error('handleMessage error op=%d:', op, err);
    return;
  }
  const reason = classify(err);
  marchInternal(reason);
  console.error('handleMessage error op=%d reason=%s', op, reason);
}
