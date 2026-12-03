// WebSocket 存活巡检（AISLG-284）：清理半死连接（手机切后台、网络切换、进程被杀但 TCP 没断）。
// 每轮巡检：上一轮发出 ping 后既没收到 pong、也没收到任何入站消息的连接 → terminate()（走正常 close
// 清理路径，注册表与订阅随 close 事件释放）；其余标记为待确认并再发一个 ping。最多约两个周期清掉。
// 「任意入站消息或 pong 都算存活」：不依赖客户端一定会回协议层 pong（微信小游戏等无法确认）。

import { diagLog } from '../../common/src/diag-log';

/** 巡检所需的最小 socket 形状（ws.WebSocket 满足） */
export interface HeartbeatSocket {
  readonly readyState: number;
  ping(): void;
  terminate(): void;
  on(event: 'pong' | 'message', listener: () => void): unknown;
}

export interface HeartbeatStats {
  total: number;
  loggedIn: number;
  uniqueAccounts: number;
  maxPerAccount: number;
}

const OPEN = 1;
const DEFAULT_INTERVAL_MS = 30_000;
const IDLE_LOG_MS = 10 * 60_000;

/** 读 WS_HEARTBEAT_MS（毫秒，测试用）；非法值回落默认 30 秒 */
export function heartbeatIntervalFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.WS_HEARTBEAT_MS);
  return Number.isFinite(n) && n >= 10 ? Math.floor(n) : DEFAULT_INTERVAL_MS;
}

export interface WsHeartbeat {
  /** 登记一条新连接（建连时调用；close 时自动注销） */
  track(socket: HeartbeatSocket, getAccountId: () => string | null): void;
  /** 执行一轮巡检，返回清理数（测试可直接调用） */
  sweep(): number;
  stop(): void;
}

export function startWsHeartbeat(
  opts: { intervalMs?: number; idleLogMs?: number; onClose?: never } = {},
): WsHeartbeat & { untrack(socket: HeartbeatSocket): void } {
  const intervalMs = opts.intervalMs ?? heartbeatIntervalFromEnv();
  const idleLogMs = opts.idleLogMs ?? IDLE_LOG_MS;
  // alive=true 表示自上次 ping 以来听到过对方
  const entries = new Map<HeartbeatSocket, { alive: boolean; accountId: () => string | null }>();
  let lastLogAt = Date.now();

  const stats = (): HeartbeatStats => {
    const perAccount = new Map<string, number>();
    for (const e of entries.values()) {
      const id = e.accountId();
      if (id) {
        perAccount.set(id, (perAccount.get(id) ?? 0) + 1);
      }
    }
    let loggedIn = 0;
    let max = 0;
    for (const n of perAccount.values()) {
      loggedIn += n;
      max = Math.max(max, n);
    }
    return { total: entries.size, loggedIn, uniqueAccounts: perAccount.size, maxPerAccount: max };
  };

  const sweep = (): number => {
    let cleaned = 0;
    for (const [socket, e] of Array.from(entries)) {
      if (socket.readyState !== OPEN) {
        continue; // 已在关闭流程中，close 事件会注销
      }
      if (!e.alive) {
        cleaned += 1;
        entries.delete(socket);
        try {
          socket.terminate();
        } catch {
          // terminate 失败也已从巡检名单移除
        }
        continue;
      }
      e.alive = false;
      try {
        socket.ping();
      } catch {
        // 发送失败：下一轮仍无响应就清理
      }
    }
    const now = Date.now();
    if (cleaned > 0 || now - lastLogAt >= idleLogMs) {
      lastLogAt = now;
      const s = stats();
      diagLog(
        'ws-heartbeat',
        `清理=${cleaned} 连接=${s.total} 已登录=${s.loggedIn} 账号=${s.uniqueAccounts} 单账号最多=${s.maxPerAccount}`,
      );
    }
    return cleaned;
  };

  const timer = setInterval(sweep, intervalMs);
  timer.unref();

  const untrack = (socket: HeartbeatSocket): void => {
    entries.delete(socket);
  };
  return {
    track(socket, getAccountId) {
      const e = { alive: true, accountId: getAccountId };
      entries.set(socket, e);
      const markAlive = (): void => {
        e.alive = true;
      };
      socket.on('pong', markAlive);
      socket.on('message', markAlive);
    },
    untrack,
    sweep,
    stop: () => clearInterval(timer),
  };
}
