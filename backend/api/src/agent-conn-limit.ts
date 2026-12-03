// Agent 连接上限（v124，AISLG-288）：每账号同时最多 N 条 Agent 连接（N = 基础上限 + 账号额外名额），
// 超额时踢掉登录最早的 Agent（close code 4004）；网页（玩家）连接单独计数，见下方 PLAYER_*。
// 防互踢兜底：被踢的老客户端 / 第三方脚本若无脑重连，会和其他 Agent 互相顶替；同账号
// AGENT_KICK_WINDOW_MS 内踢满 AGENT_KICK_STORM_COUNT 次后，进入 AGENT_KICK_COOLDOWN_MS 冷却：
// 冷却期内 Agent 已满时新的 Agent 登录直接返回 AGENT_CONN_LIMIT，不再踢人。
// 计数只在 API 进程内存里，重启清零。
//
// 基础上限存 settings 表（key='agent_conn_limit'，value {"max": n}），运维用
// scripts/set-agent-conn-limit.ts 修改，进程缓存 TTL 10s 内生效、无需重启；库中无记录用默认 2。
// 账号额外名额（extraAgentConnSlots）为以后的道具预留，目前恒为 0。

import type pg from 'pg';
import type { ConnInfo } from './connections';

/** 库中无记录 / 读取失败时的基础上限 */
export const DEFAULT_AGENT_CONN_MAX = 2;
/** 基础上限允许的范围（脚本与读取两侧同一口径，防手滑写成 0 或很大的数） */
export const AGENT_CONN_MAX_RANGE = { min: 1, max: 20 } as const;
export const AGENT_CONN_LIMIT_SETTINGS_KEY = 'agent_conn_limit';
const CACHE_TTL_MS = 10_000;
export const AGENT_REPLACED_CLOSE_CODE = 4004;
export const AGENT_REPLACED_REASON = 'agent replaced';
export const AGENT_KICK_WINDOW_MS = 10 * 60_000;
export const AGENT_KICK_STORM_COUNT = 6;
export const AGENT_KICK_COOLDOWN_MS = 10 * 60_000;

let cachedMax: number | null = null;
let cachedAt = 0;

/** settings 里的值是否是合法的基础上限 */
export function validAgentConnMax(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= AGENT_CONN_MAX_RANGE.min && value <= AGENT_CONN_MAX_RANGE.max;
}

/** 基础上限（所有账号共用）：缓存未过期直接用，过期重读 settings；读失败沿用旧值或默认值 */
export async function baseAgentConnLimit(pool: pg.Pool, now: number = Date.now()): Promise<number> {
  if (cachedMax !== null && now - cachedAt < CACHE_TTL_MS) {
    return cachedMax;
  }
  try {
    const res = await pool.query(`SELECT value FROM settings WHERE key = $1`, [AGENT_CONN_LIMIT_SETTINGS_KEY]);
    const raw = res.rowCount ? (res.rows[0].value as { max?: unknown }).max : undefined;
    cachedMax = validAgentConnMax(raw) ? raw : DEFAULT_AGENT_CONN_MAX;
  } catch (err) {
    console.warn('read agent_conn_limit failed:', err instanceof Error ? err.message : err);
    cachedMax = cachedMax ?? DEFAULT_AGENT_CONN_MAX;
  }
  cachedAt = now;
  return cachedMax;
}

/** 测试注入基础上限；传 null 清空缓存（下次重新读库） */
export function setAgentConnLimitCache(max: number | null): void {
  cachedMax = max;
  cachedAt = max === null ? 0 : Date.now();
}

/**
 * 账号额外的 Agent 连接名额（预留：以后由道具提供，比如「多开令」+1 条）。
 * 目前没有任何来源，恒为 0；接道具时只改这里，上限判定与顶替逻辑不用动。
 */
export async function extraAgentConnSlots(_pool: pg.Pool, _accountId: string): Promise<number> {
  return 0;
}

/** 账号当前的 Agent 连接上限 = 基础上限 + 额外名额 */
export async function agentConnLimitFor(pool: pg.Pool, accountId: string): Promise<number> {
  const [base, extra] = await Promise.all([baseAgentConnLimit(pool), extraAgentConnSlots(pool, accountId)]);
  return base + Math.max(0, Math.floor(extra));
}

/** 仍计入上限的 Agent 连接：已被顶替、等待关闭的不算 */
export function countedAgents(conns: readonly ConnInfo[]): ConnInfo[] {
  return conns.filter((c) => c.role === 'agent' && !c.replaced);
}

/** 新连接 fresh 登录后要顶替掉的连接：按登录时刻从早到晚，超出上限的部分（不含 fresh 自己） */
export function pickAgentsToReplace(conns: readonly ConnInfo[], fresh: ConnInfo, max: number): ConnInfo[] {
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

// 网页（玩家）连接上限（v125，AISLG-289）：每账号同时只留 1 条，新的网页登录顶掉旧的（close code 4005）。
// 角色是客户端自报的，Agent 冒充网页登录最多多占 1 条，还会把玩家自己的网页踢下线，绕不出好处。
// 被顶替的网页不自动重连（前端停在「已在别处登录」，由玩家手动重连），所以不设防互踢冷却。
export const PLAYER_REPLACED_CLOSE_CODE = 4005;
export const PLAYER_REPLACED_REASON = 'player replaced';

/** 新网页连接 fresh 登录后要顶替掉的同账号网页连接：除 fresh 外、尚未被顶替的全部 */
export function pickPlayersToReplace(conns: readonly ConnInfo[], fresh: ConnInfo): ConnInfo[] {
  return conns.filter((c) => c !== fresh && c.role === 'player' && !c.replaced);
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
