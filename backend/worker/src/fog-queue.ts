// AISLG-374：迷雾探索分片的预算参数、失败退避表与错误分类。
// 不改数据库表结构；退避状态仅驻留进程内存，重启后由 DB 的 fog_recorded_at IS NULL 自动恢复。

export type FogErrorKind = 'lock_timeout' | 'deadlock' | 'statement_timeout' | 'db_error';

export type FogStopReason = 'idle' | 'limit' | 'budget';

export interface FogTickOptions {
  /** 单轮总时间预算（ms），达到后不再领取下一条去程任务（已开始的单笔仍原子收尾） */
  budgetMs?: number;
  /** 单轮最多领取的去程行军条数 */
  outboundLimit?: number;
  /** 单轮最多补标的返程行军条数 */
  returnLimit?: number;
  /** 单笔去程耗时达到该阈值（ms）记为慢单笔，与整批超时区分 */
  slowItemMs?: number;
  /** 单笔事务内的 lock_timeout（ms） */
  lockTimeoutMs?: number;
  /** 失败重试初始退避（ms） */
  retryBaseMs?: number;
  /** 失败重试最大退避（ms） */
  retryMaxMs?: number;
  /** 积压统计查询最小间隔（ms） */
  backlogProbeMs?: number;
  /** 注入时钟（毫秒），便于单元测试 */
  nowMs?: () => number;
  /** 注入单调时钟（毫秒），便于测试预算控制 */
  perfNow?: () => number;
}

export const DEFAULT_FOG_OPTIONS = {
  budgetMs: 150,
  outboundLimit: 20,
  returnLimit: 50,
  slowItemMs: 100,
  lockTimeoutMs: 100,
  retryBaseMs: 5_000,
  retryMaxMs: 60_000,
  backlogProbeMs: 10_000,
} as const;

export const MAX_BACKOFF_ENTRIES = 500;

export interface FogBacklogSnapshot {
  pendingReturn: number;
  pendingOutbound: number;
  oldestPendingMs: number;
  sampledAtMs: number;
}

export interface FogSliceResult {
  elapsedMs: number;
  budgetMs: number;
  budgetExceeded: boolean;
  stopReason: FogStopReason;
  returnBackfilled: number;
  returnMs: number;
  outboundSelected: number;
  outboundAttempted: number;
  outboundRecorded: number;
  outboundSkipped: number;
  outboundFailed: number;
  slowItems: number;
  maxItemMs: number;
  retryDeferred: number;
  errorCounts: Partial<Record<FogErrorKind, number>>;
  backlog: FogBacklogSnapshot | null;
}

export function classifyFogError(err: unknown): FogErrorKind {
  const code = (err as { code?: string } | null)?.code;
  if (code === '55P03') return 'lock_timeout';
  if (code === '40P01') return 'deadlock';
  if (code === '57014') return 'statement_timeout';
  return 'db_error';
}

interface BackoffEntry {
  nextRetryAt: number;
  attempts: number;
  lastErrorAt: number;
}

/**
 * 进程内有界失败退避表：单条坏记录或锁争用行失败后暂时跳过，避免每轮占据队首阻塞后续健康记录。
 */
export class FogBackoffMap {
  private entries = new Map<string, BackoffEntry>();

  constructor(private readonly maxEntries = MAX_BACKOFF_ENTRIES) {}

  get size(): number {
    return this.entries.size;
  }

  /** 返回当前仍在退避窗口内的行军 ID 列表 */
  deferredIds(nowMs: number): string[] {
    const ids: string[] = [];
    for (const [id, entry] of this.entries) {
      if (entry.nextRetryAt > nowMs) {
        ids.push(id);
      }
    }
    return ids;
  }

  recordFailure(id: string, nowMs: number, baseMs: number, maxMs: number): number {
    const prev = this.entries.get(id);
    const attempts = (prev?.attempts ?? 0) + 1;
    const delay = Math.min(maxMs, baseMs * Math.pow(2, Math.min(attempts - 1, 10)));
    const nextRetryAt = nowMs + delay;
    if (!prev && this.entries.size >= this.maxEntries) {
      this.evictOne(nowMs);
    }
    this.entries.set(id, { nextRetryAt, attempts, lastErrorAt: nowMs });
    return delay;
  }

  recordSuccess(id: string): void {
    this.entries.delete(id);
  }

  clear(): void {
    this.entries.clear();
  }

  private evictOne(nowMs: number): void {
    let oldestKey: string | undefined;
    let oldestAt = Infinity;
    for (const [id, entry] of this.entries) {
      if (entry.nextRetryAt <= nowMs) {
        this.entries.delete(id);
        return;
      }
      if (entry.lastErrorAt < oldestAt) {
        oldestAt = entry.lastErrorAt;
        oldestKey = id;
      }
    }
    if (oldestKey !== undefined) {
      this.entries.delete(oldestKey);
    }
  }
}
