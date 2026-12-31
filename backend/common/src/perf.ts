// AISLG-354 只收固定操作与代码定义的阶段，不收请求参数。阶段可嵌套。
import { AsyncLocalStorage } from 'node:async_hooks';
import { diagEnabled } from './diag-log';
import { classifySql } from './sql-diagnostics';

export const DEFAULT_SLOW_REQ_MS = 3000;

/** SLOW_REQ_MS：非负整数毫秒，非法值回落默认（0 = 每个请求都算慢，仅调试用） */
export function readSlowReqMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SLOW_REQ_MS?.trim();
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return DEFAULT_SLOW_REQ_MS;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : DEFAULT_SLOW_REQ_MS;
}


type Values = Record<string, number>;
export type Operation = 'march' | 'scout' | 'tiles_detail' | 'tiles_summary' | 'march_batch' | 'batch_march' | 'process_health';
export interface Trace {
  op: Operation;
  role: string;
  outcome: 'ok' | 'error' | 'limited';
  values: Values;
  cities: Set<string>;
  finished?: boolean;
  internalFailure?: boolean;
  startedAtMs?: number;
}
const store = new AsyncLocalStorage<Trace>();
export function currentTrace() {
  const trace = store.getStore();
  return trace?.finished ? undefined : trace;
}

export function addMetric(key: string, value: number): void {
  const v = currentTrace()?.values;
  if (v && Number.isFinite(value)) v[key] = (v[key] ?? 0) + value;
}

export function maxMetric(key: string, value: number): void {
  const v = currentTrace()?.values;
  if (v && Number.isFinite(value)) v[key] = Math.max(v[key] ?? 0, value);
}

export async function phase<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (!currentTrace()) return fn();
  const start = performance.now();
  try { return await fn(); }
  finally { addMetric(key, performance.now() - start); }
}

// 复用已有 pg 查询观测器，计量整条锁定语句，不能等同于纯锁等待。
export function sqlMetric(sql: string, ms: number, error?: unknown): void {
  const trace = currentTrace();
  if (!trace) return;
  addMetric('sql_elapsed_ms', ms);
  addMetric('sql_calls', 1);
  maxMetric('sql_max_ms', ms);
  if (ms >= 200) addMetric('sql_slow_ms_' + classifySql(sql), ms);
  if (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === '40P01') addMetric('deadlocks', 1);
    // AISLG-367：出征/侦察出错时只记录失败语句的固定类别，不写 SQL 原文、参数或异常文本。
    if (trace.op === 'march' || trace.op === 'scout') {
      addMetric('internal_sql_' + classifySql(sql), 1);
    }
    // AISLG-375：行军批次出错或死锁时仅记录固定 SQL 类别，不写 SQL 原文、参数或异常文本。
    if (trace.op === 'march_batch') {
      const cat = classifySql(sql);
      addMetric('batch_error_sql_' + cat, 1);
      if (code === '40P01') addMetric('deadlock_sql_' + cat, 1);
    }
  }
  if (/^\s*COMMIT\b/i.test(sql)) addMetric('commit_ms', ms);
  else if (/^\s*ROLLBACK\b/i.test(sql)) addMetric('rollbacks', 1);
  else if (/^\s*INSERT INTO events\b/i.test(sql)) addMetric('event_ms', ms);
  else if (/^\s*(UPDATE|DELETE FROM) city_army\b/i.test(sql)) addMetric('army_ms', ms);
  else if (/FOR UPDATE/i.test(sql)) {
    if (/FROM cities\b/i.test(sql)) addMetric('city_lock_ms', ms);
    else if (/FROM world_tiles\b/i.test(sql)) addMetric('tile_lock_ms', ms);
  }
}

interface Bucket {
  op: Operation;
  role: string;
  outcome: string;
  minute: string;
  n: number;
  sums: Values;
  maxima: Values;
  samples: Values[];
  slow: Values[];
  internal_samples: Values[];
}
const rounded = (v: number) => Math.round(v * 100) / 100;
export class PerfBuffer {
  private buckets = new Map<string, Bucket>();

  record(t: Trace, now: number, slowMs: number): void {
    const minute = new Date(Math.floor(now / 60000) * 60000).toISOString();
    const { op, role, outcome, values } = t;
    const key = [minute, op, role, outcome].join('/');
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= 128) return;
      b = { minute, op, role, outcome, n: 0, sums: {}, maxima: {}, samples: [], slow: [], internal_samples: [] };
      this.buckets.set(key, b);
    }
    // 未走协议分发捕获的异常也要有归因，不能把原始异常写入样本。
    const internal = (op === 'march' || op === 'scout') && (t.internalFailure || values.error_internal);
    if (internal && !t.internalFailure) {
      values.internal_reason_unknown = 1;
      values.internal_stage_unknown = 1;
    }
    b.n++;
    for (const [k, v] of Object.entries(values)) {
      b.sums[k] = (b.sums[k] ?? 0) + v;
      b.maxima[k] = Math.max(b.maxima[k] ?? 0, v);
    }
    const index = b.n <= 1024 ? b.n - 1 : Math.floor(Math.random() * b.n);
    if (index < 1024) b.samples[index] = values;
    // 快速内部错误与慢样本独立限额，按到达顺序保留最近五条。
    if (internal) {
      b.internal_samples.push(values);
      if (b.internal_samples.length > 5) b.internal_samples.shift();
    }
    // AISLG-366：行军批次即使执行很快，只要调度等待或启动前逾期明显，也保留有界样本，
    // 让同一批的逐任务耗时能和 start_overdue_ms / before_batch_ms 关联起来。
    const scheduleScore = (v: Values) => Math.max(
      v.total_ms ?? 0, v.before_batch_ms ?? 0, v.other_work_ms ?? 0,
      v.start_overdue_ms ?? 0, v.timer_lag_ms ?? 0,
    );
    const rank = (v: Values) => (op === 'march_batch' ? scheduleScore(v) : v.total_ms);
    const slow = values.total_ms >= slowMs || values.deadlocks ||
      (op === 'march_batch' && scheduleScore(values) >= slowMs);
    if (slow) {
      b.slow.push(t.startedAtMs === undefined ? values : {
        ...values, started_at_ms: t.startedAtMs, finished_at_ms: now,
      });
      b.slow.sort((x, y) => (y.deadlocks ?? 0) - (x.deadlocks ?? 0) || rank(y) - rank(x));
      b.slow.length = Math.min(5, b.slow.length);
    }
  }

  drain(before = Infinity) {
    const rows = [];
    for (const [key, b] of this.buckets) {
      if (Date.parse(b.minute) >= before) continue;
      this.buckets.delete(key);
      const { samples, slow } = b;
      const metrics: Record<string, Values> = {};
      for (const [k, sum] of Object.entries(b.sums)) {
        const sorted = samples.map(s => s[k] ?? 0).sort((a, b) => a - b);
        const p = (q: number) => rounded(sorted[Math.ceil(q * sorted.length) - 1]);
        metrics[k] = { sum: rounded(sum), avg: rounded(sum / b.n), max: rounded(b.maxima[k]),
          p50: p(.50), p95: p(.95), p99: p(.99) };
      }
      rows.push({ minute: b.minute, op: b.op, role: b.role, outcome: b.outcome,
        n: b.n, metrics, slow, internal_samples: b.internal_samples });
    }
    return rows;
  }
}

export const buffer = new PerfBuffer();

export function recordProcessHealth(role: 'api' | 'worker', values: Values): void {
  buffer.record({ op: 'process_health', role, outcome: 'ok', values, cities: new Set() }, Date.now(), Infinity);
}

export function tracePerf<T>(op: Operation, role: string, fn: () => Promise<T>): Promise<T> {
  if (!diagEnabled()) return fn();
  const t: Trace = { op, role, outcome: 'ok', values: {}, cities: new Set(), startedAtMs: Date.now() };
  return store.run(t, async () => {
    const start = performance.now();
    try { return await fn(); }
    catch (err) { t.outcome = 'error'; throw err; }
    finally {
      t.finished = true;
      t.values.total_ms = rounded(performance.now() - start);
      if (op === 'march_batch') t.values.cities = t.cities.size;
      if (op !== 'march_batch' || t.values.marches || t.outcome === 'error') {
        buffer.record(t, Date.now(), readSlowReqMs());
      }
    }
  });
}
