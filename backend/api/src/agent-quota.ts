// 幕僚令提升 Agent 请求额度（AISLG-318，v144）：生效中的幕僚令张数（最多计 3 张，与本账号在线的
// Agent 连接数无关）决定 Agent 的限速配额，数值见 common/src/rate-limit-config.ts 的 agentRateLimitQuota。
// 限速判定在每个请求上，不能逐请求查库：这里缓存 accounts 的 agent_slot_count / agent_slot_until，
// 生效判定仍按请求时刻算（到期当刻就回基础额度），缓存只影响「看到新的加成」的时机——
//   - 使用幕僚令成功后由 handlers-use-item 立即写入（在线 Agent 下一次请求即按新额度判定）；
//   - Agent 登录读连接名额时由 agent-conn-limit 顺带写入（同一次读库）；
//   - 其余情况（别处改了库、进程重启后首条请求）首次按基础额度判，同时后台刷新，60 秒一轮。
// 读库失败按基础额度算，10 秒后再试，避免数据库故障时每个请求都查库。

import type pg from 'pg';
import { loadAgentSlot } from '../../common/src/advisor-order-db';
import { advisorQuotaOrders } from '../../common/src/items';

/** 缓存的有效期：这么久没重读过就在下一次请求时后台刷新（先按旧值判定，不阻塞请求） */
export const AGENT_QUOTA_CACHE_TTL_MS = 60_000;
/** 读库失败后的重试间隔 */
export const AGENT_QUOTA_RETRY_MS = 10_000;
/** 缓存条目回收：这么久没重读就丢掉（下次按未命中处理） */
export const AGENT_QUOTA_IDLE_MS = 10 * 60_000;

interface Entry {
  /** accounts.agent_slot_count 原值（未截断、未按到期判断） */
  count: number;
  /** accounts.agent_slot_until；未生效为 null */
  until: Date | null;
  /** 读库时刻 */
  at: number;
  /** 下次允许后台刷新的时刻（失败后退避） */
  refreshAt: number;
}

const cache = new Map<string, Entry>();
const inflight = new Set<string>();
let generation = 0;

function remember(accountId: string, count: number, until: Date | null, at: number): void {
  cache.set(accountId, { count, until, at, refreshAt: at + AGENT_QUOTA_CACHE_TTL_MS });
}

/** 后台读库刷新；同一账号同时只有一次，失败退避 */
function refresh(pool: pg.Pool, accountId: string, now: number): void {
  if (inflight.has(accountId)) {
    return;
  }
  const entry = cache.get(accountId);
  if (entry && now < entry.refreshAt) {
    return;
  }
  const gen = generation;
  inflight.add(accountId);
  const startedAt = Math.max(now, Date.now());
  loadAgentSlot(pool, accountId)
    .then((slot) => {
      if (gen === generation) {
        remember(accountId, slot.count, slot.until, Date.now());
      }
    })
    .catch((err: Error) => {
      console.warn(`slg-api advisor quota load failed: ${err.message}`);
      if (gen === generation) {
        cache.set(accountId, {
          count: entry?.count ?? 0,
          until: entry?.until ?? null,
          at: startedAt,
          refreshAt: startedAt + AGENT_QUOTA_RETRY_MS,
        });
      }
    })
    .finally(() => {
      if (gen === generation) {
        inflight.delete(accountId);
      }
    });
}

/**
 * 账号当前计入 Agent 请求额度的幕僚令张数（0..ADVISOR_QUOTA_MAX）。同步返回，不查库：
 * 没有缓存时返回 0（基础额度）并起一次后台刷新；缓存过期时先用旧值、同时后台刷新。
 */
export function agentQuotaOrders(pool: pg.Pool, accountId: string, now: number = Date.now()): number {
  const entry = cache.get(accountId);
  if (!entry || now - entry.at >= AGENT_QUOTA_CACHE_TTL_MS) {
    refresh(pool, accountId, now);
  }
  return entry ? advisorQuotaOrders(entry.count, entry.until, new Date(now)) : 0;
}

/** 已知账号的幕僚令状态（使用成功、登录读名额）：写入缓存，下一次请求立刻按新额度判定 */
export function rememberAgentSlot(accountId: string, count: number, until: Date | null, now: number = Date.now()): void {
  remember(accountId, count, until, now);
}

/** 回收长时间没重读的条目；由 agent-conn-limit 的 20 秒周期任务顺带调用 */
export function sweepAgentQuotaCache(now: number = Date.now()): number {
  let removed = 0;
  for (const [accountId, entry] of cache) {
    if (now - entry.at >= AGENT_QUOTA_IDLE_MS) {
      cache.delete(accountId);
      removed += 1;
    }
  }
  return removed;
}

/** 换季开始或测试用：清空缓存与在途标记（递增代际，丢弃清空前已发出的在途读库结果） */
export function clearAgentQuotaCache(): void {
  generation += 1;
  cache.clear();
  inflight.clear();
}

/** 测试用：当前缓存的账号条目数 */
export function agentQuotaCacheSize(): number {
  return cache.size;
}