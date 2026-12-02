// 断线重连的退避策略（AISLG-283）：纯逻辑，不碰定时器与 React，便于单测。
// 间隔 3s、6s、12s、24s、48s，之后恒为 60s；连续失败达 MAX_RECONNECT_FAILURES 次后放弃自动重连，交给用户点「重试」。
// 「连上又马上断」（登录成功但不足 STABLE_CONNECTION_MS 就被关）按一次失败计，避免成功一次就清零、永远 3 秒重连。

export const RECONNECT_BASE_DELAY_MS = 3000;
export const RECONNECT_MAX_DELAY_MS = 60_000;
export const MAX_RECONNECT_FAILURES = 10;
/** 登录成功后至少稳定连接这么久，才算「连接恢复」并清零失败计数 */
export const STABLE_CONNECTION_MS = 30_000;
/** 联网 / 页面重新可见触发的立即重试，与上一次尝试至少间隔这么久 */
export const NUDGE_MIN_GAP_MS = 5000;

/** 第 failures 次失败后（从 0 数起）下一次重连的等待毫秒 */
export function reconnectDelayMs(failures: number): number {
  const n = Math.max(0, Math.floor(failures));
  return Math.min(RECONNECT_BASE_DELAY_MS * 2 ** Math.min(n, 10), RECONNECT_MAX_DELAY_MS);
}

export type ReconnectPlan = { kind: 'wait'; delayMs: number } | { kind: 'giveUp' };

export class ReconnectBackoff {
  private failures = 0;
  private loginOkAt: number | null = null;
  private lastAttemptAt: number | null = null;

  get failureCount(): number {
    return this.failures;
  }

  /** 下一步：继续等待还是放弃自动重连 */
  plan(): ReconnectPlan {
    if (this.failures >= MAX_RECONNECT_FAILURES) {
      return { kind: 'giveUp' };
    }
    return { kind: 'wait', delayMs: reconnectDelayMs(this.failures) };
  }

  /** 一次重连尝试开始 */
  attemptStarted(now: number): void {
    this.lastAttemptAt = now;
  }

  /** 重连尝试失败（建连失败、登录被拒、登录后同步失败） */
  attemptFailed(): void {
    this.failures += 1;
    this.loginOkAt = null;
  }

  /** 登录成功（首次登录与重连成功都调用）：只记时刻，稳定一段时间后才在 connectionClosed 里清零 */
  loginSucceeded(now: number): void {
    this.loginOkAt = now;
  }

  /** 已登录的连接被关闭：稳定过就清零，否则算一次失败 */
  connectionClosed(now: number): void {
    const stable = this.loginOkAt !== null && now - this.loginOkAt >= STABLE_CONNECTION_MS;
    if (stable) {
      this.failures = 0;
    } else if (this.loginOkAt !== null) {
      this.failures += 1;
    }
    this.loginOkAt = null;
  }

  /** 用户点「重试」：重新计数 */
  reset(): void {
    this.failures = 0;
    this.loginOkAt = null;
  }

  /** 联网 / 页面重新可见时是否值得立即试一次 */
  canNudge(now: number): boolean {
    return this.lastAttemptAt === null || now - this.lastAttemptAt >= NUDGE_MIN_GAP_MS;
  }
}
