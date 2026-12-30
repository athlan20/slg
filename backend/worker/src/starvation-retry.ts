// AISLG-376：断粮检查失败的处理与观测（在 AISLG-373 分片队列之上）：
// - 按 SQLSTATE 把失败归因为锁超时（55P03）/ 死锁（40P01）/ 序列化失败（40001）/ 其他；
// - 暂时性失败做「有界延后重试」：延后从 20 秒起指数翻倍、封顶 320 秒；连续失败超过 5 次后
//   不再递增退避，按常规复查上限（5 分钟）兜底，避免紧循环，也不挤占其他城的分片预算；
// - 未知错误不走递增重试，直接按常规复查上限延后，等下一轮正常检查（避免对持久性故障紧试）；
// - 指标窗口（10 分钟）累计检查数、分类失败数、重试成功数、重试耗尽数与最老待处理时长，
//   到期输出一行诊断日志，供对比失败率 / 重试成功率 / 最老待处理时长。
// 所有时刻由调用方传入（Worker tick 的可控时钟），本模块不读系统时间；重试状态只存进程内存，
// 重启或换季（resetStarvationQueue）后重新计数——预警与哗变以数据库状态为准，重试后的补算是幂等的。

import { diagLog, diagLogThrottled, oneLine } from '../../common/src/diag-log';
import { STARVATION_RECHECK_MAX_MS } from '../../common/src/starvation';

/** 失败归因类别（按 SQLSTATE 区分，'other' = 未知 / 非暂时性） */
export type StarvationErrorKind = 'lock_timeout' | 'deadlock' | 'serialization' | 'other';

const SQLSTATE_KINDS: Record<string, StarvationErrorKind> = {
  '55P03': 'lock_timeout',
  '40P01': 'deadlock',
  '40001': 'serialization',
};

/** 暂时性失败（锁超时 / 死锁 / 序列化失败）才做递增延后重试 */
export function classifyStarvationError(err: unknown): StarvationErrorKind {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(SQLSTATE_KINDS, code)) {
    return SQLSTATE_KINDS[code];
  }
  return 'other';
}

/** 每城每周期最多递增重试次数（超过即「耗尽」，退回常规复查间隔） */
export const RETRY_MAX = 5;
/** 递增重试的基础延后（毫秒）：20s、40s、80s、160s、320s */
export const RETRY_BASE_MS = 20_000;
/** 递增重试的延后上限（毫秒） */
export const RETRY_CEILING_MS = 320_000;
/** 未知错误与重试耗尽后的复查间隔：常规复查上限（5 分钟） */
export const FALLBACK_RECHECK_MS = STARVATION_RECHECK_MAX_MS;
/** 指标窗口时长（毫秒）：到期输出一行失败率 / 重试成功率并重新累计 */
export const WINDOW_MS = 600_000;
/** 失败 / 耗尽日志的节流窗口（毫秒） */
const FAIL_LOG_THROTTLE_MS = 10_000;

interface RetryState {
  /** 本周期内已连续失败次数（从 1 起） */
  attempts: number;
  /** 是否已耗尽递增重试（退回常规复查间隔） */
  exhausted: boolean;
}

export interface RetryOutcome {
  /** 建议的下次检查时刻（毫秒时间戳，基于调用方传入的 now） */
  retryAtMs: number;
  /** 距 now 的延后毫秒数 */
  retryInMs: number;
  /** 本城本周期内累计失败次数 */
  attempts: number;
  /** 本次失败后是否已耗尽递增重试 */
  exhausted: boolean;
}

export interface StarvationWindow {
  /** 窗口起点（毫秒时间戳）；null = 尚未有数据，首个 tick 落点即起点 */
  startedAt: number | null;
  checked: number;
  failed: Record<StarvationErrorKind, number>;
  /** 重试成功次数（曾失败过、随后一次检查成功的城） */
  retryOk: number;
  /** 重试耗尽次数（连续失败超过 RETRY_MAX 的城） */
  retryExhausted: number;
  /** 窗口内见过的最老未处理候选的等待毫秒数 */
  oldestPendingMs: number;
}

function freshWindow(startedAt: number | null = null): StarvationWindow {
  return {
    startedAt,
    checked: 0,
    failed: { lock_timeout: 0, deadlock: 0, serialization: 0, other: 0 },
    retryOk: 0,
    retryExhausted: 0,
    oldestPendingMs: 0,
  };
}

function errText(err: unknown): string {
  return err instanceof Error ? ` msg=${JSON.stringify(oneLine(err.message, 160))}` : '';
}

export class StarvationRetryTracker {
  private states = new Map<string, RetryState>();
  private window: StarvationWindow = freshWindow();

  /** 每次单城检查（无论成败）调用一次；now 为 Worker tick 的可控时钟 */
  trackChecked(now: number): void {
    if (this.window.startedAt === null) this.window.startedAt = now;
    this.window.checked += 1;
  }

  /** 每轮分片统计的最老未处理等待时长（毫秒） */
  trackOldestPending(ms: number): void {
    if (ms > this.window.oldestPendingMs) this.window.oldestPendingMs = ms;
  }

  /** 单城检查失败：归类、更新退避状态与指标，返回建议的下次检查时刻 */
  onFailure(cityId: string, kind: StarvationErrorKind, now: number, err?: unknown): RetryOutcome {
    const state = this.states.get(cityId) ?? { attempts: 0, exhausted: false };
    state.attempts += 1;
    const transient = kind !== 'other';
    state.exhausted = transient && state.attempts > RETRY_MAX;
    this.states.set(cityId, state);
    this.window.failed[kind] += 1;
    if (state.exhausted) this.window.retryExhausted += 1;
    const retryInMs = state.exhausted || !transient
      ? FALLBACK_RECHECK_MS
      : Math.min(RETRY_BASE_MS * 2 ** (state.attempts - 1), RETRY_CEILING_MS);
    diagLogThrottled(
      `starvation-fail:${kind}`,
      FAIL_LOG_THROTTLE_MS,
      'starvation',
      `check failed city=${cityId} kind=${kind} attempt=${state.attempts} retry_in_ms=${retryInMs}${errText(err)}`,
      'error',
    );
    if (state.exhausted) {
      diagLogThrottled(
        `starvation-exhausted:${cityId}`,
        WINDOW_MS,
        'starvation',
        `retry exhausted city=${cityId} kind=${kind} attempts=${state.attempts} recheck_in_ms=${FALLBACK_RECHECK_MS}`,
        'error',
      );
    }
    return { retryAtMs: now + retryInMs, retryInMs, attempts: state.attempts, exhausted: state.exhausted };
  }

  /** 单城检查成功：清空失败状态；若本周期曾失败则记一次重试成功，返回失败次数，否则返回 null */
  onSuccess(cityId: string): number | null {
    const state = this.states.get(cityId);
    if (!state) return null;
    this.states.delete(cityId);
    this.window.retryOk += 1;
    diagLog('starvation', `retry ok city=${cityId} attempts=${state.attempts}`);
    return state.attempts;
  }

  /** 城的当前连续失败次数（诊断与测试观察用；无失败状态返回 null） */
  attemptsOf(cityId: string): number | null {
    return this.states.get(cityId)?.attempts ?? null;
  }

  /** 窗口到期则输出指标行并重置；返回当前窗口快照（浅拷贝） */
  windowReport(now: number): StarvationWindow {
    if (this.window.startedAt === null) {
      this.window.startedAt = now;
    } else if (now - this.window.startedAt >= WINDOW_MS) {
      this.emitWindow();
      this.window = freshWindow(now);
    }
    return { ...this.window, failed: { ...this.window.failed } };
  }

  /** 清空全部状态与指标（换季 / 测试） */
  reset(): void {
    this.states.clear();
    this.window = freshWindow();
  }

  private emitWindow(): void {
    const w = this.window;
    const failedTotal = w.failed.lock_timeout + w.failed.deadlock + w.failed.serialization + w.failed.other;
    const rate = w.checked > 0 ? `${((failedTotal / w.checked) * 100).toFixed(2)}%` : 'n/a';
    diagLog(
      'starvation',
      `window checked=${w.checked} failed=${failedTotal} rate=${rate}` +
        ` lock_timeout=${w.failed.lock_timeout} deadlock=${w.failed.deadlock}` +
        ` serialization=${w.failed.serialization} other=${w.failed.other}` +
        ` retry_ok=${w.retryOk} retry_exhausted=${w.retryExhausted} oldest_pending_ms=${w.oldestPendingMs}`,
    );
  }
}

/** 进程级单例：与 StarvationQueue 一起由 resetStarvationQueue 重置（换季 / 测试） */
export const starvationRetries = new StarvationRetryTracker();
