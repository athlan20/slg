// Agent 连接上限（v124，AISLG-288）：每账号同时最多 AGENT_CONN_MAX 条 Agent 连接，
// 超额时踢掉登录最早的 Agent（close code 4004），网页（玩家）连接不计数、不受影响。
// 防互踢兜底：被踢的老客户端 / 第三方脚本若无脑重连，会和其他 Agent 互相顶替；同账号
// AGENT_KICK_WINDOW_MS 内踢满 AGENT_KICK_STORM_COUNT 次后，进入 AGENT_KICK_COOLDOWN_MS 冷却：
// 冷却期内 Agent 已满时新的 Agent 登录直接返回 AGENT_CONN_LIMIT，不再踢人。
// 计数只在 API 进程内存里，重启清零。

import type { ConnInfo } from './connections';

export const AGENT_CONN_MAX = 2;
export const AGENT_REPLACED_CLOSE_CODE = 4004;
export const AGENT_REPLACED_REASON = 'agent replaced';
export const AGENT_KICK_WINDOW_MS = 10 * 60_000;
export const AGENT_KICK_STORM_COUNT = 6;
export const AGENT_KICK_COOLDOWN_MS = 10 * 60_000;

/** 仍计入上限的 Agent 连接：已被顶替、等待关闭的不算 */
export function countedAgents(conns: readonly ConnInfo[]): ConnInfo[] {
  return conns.filter((c) => c.role === 'agent' && !c.replaced);
}

/** 新连接 fresh 登录后要顶替掉的连接：按登录时刻从早到晚，超出上限的部分（不含 fresh 自己） */
export function pickAgentsToReplace(conns: readonly ConnInfo[], fresh: ConnInfo, max: number = AGENT_CONN_MAX): ConnInfo[] {
  const counted = countedAgents(conns);
  const excess = counted.length - max;
  if (excess <= 0) {
    return [];
  }
  return counted
    .filter((c) => c !== fresh)
    .sort((a, b) => (a.loggedInAt ?? 0) - (b.loggedInAt ?? 0))
    .slice(0, excess);
}

/** 按账号记录「超额被踢」次数，判定是否进入冷却 */
export class AgentKickGuard {
  private kicks = new Map<string, number[]>();
  private cooldownUntil = new Map<string, number>();

  /** 该账号当前是否在冷却期（冷却期内超额登录改为拒绝） */
  inCooldown(accountId: string, now: number = Date.now()): boolean {
    const until = this.cooldownUntil.get(accountId);
    if (until === undefined) {
      return false;
    }
    if (now >= until) {
      this.cooldownUntil.delete(accountId);
      return false;
    }
    return true;
  }

  /** 记一次超额踢人；窗口内达到阈值则进入冷却并清空计数 */
  recordKick(accountId: string, now: number = Date.now()): void {
    const recent = (this.kicks.get(accountId) ?? []).filter((at) => now - at < AGENT_KICK_WINDOW_MS);
    recent.push(now);
    if (recent.length >= AGENT_KICK_STORM_COUNT) {
      this.kicks.delete(accountId);
      this.cooldownUntil.set(accountId, now + AGENT_KICK_COOLDOWN_MS);
      return;
    }
    this.kicks.set(accountId, recent);
  }
}
