// 按账号的高频查询限速配额（v128 引入，v129 全部放大 3 倍，v134 配合 5 倍出征队列调整配额）。API 内存滑动窗口按这些数值判断，
// 协议文档（通用规则、RATE_LIMITED 错误码）也引用这里，保证文档与实现一致。

export const RATE_LIMIT_WINDOW_MS = 60_000;
/** 空闲这么久没有请求的账号条目回收 */
export const RATE_LIMIT_IDLE_MS = 60_000;

export type RateLimitRole = 'agent' | 'player';

export interface RateLimitQuota {
  /** 单个 op 每窗口上限（只列被单独限制的高频查询） */
  perOp: Readonly<Record<number, number>>;
  /** 全部（计数）协议合计每窗口上限 */
  total: number;
}

// op 号与 protocol.ts 的 Op 一致：GET_STATE=10、GET_WORLD_MAP=30、GET_TILE=31
export const RATE_LIMIT_OP_STATE = 10;
export const RATE_LIMIT_OP_WORLD_MAP = 30;
export const RATE_LIMIT_OP_TILE = 31;

export const RATE_LIMIT_QUOTAS: Readonly<Record<RateLimitRole, RateLimitQuota>> = {
  agent: {
    perOp: { [RATE_LIMIT_OP_STATE]: 180, [RATE_LIMIT_OP_WORLD_MAP]: 180, [RATE_LIMIT_OP_TILE]: 600 },
    total: 2000,
  },
  player: {
    perOp: { [RATE_LIMIT_OP_STATE]: 120, [RATE_LIMIT_OP_WORLD_MAP]: 240, [RATE_LIMIT_OP_TILE]: 240 },
    total: 1200,
  },
};

/** 文档用的一句话配额说明 */
export function rateLimitDocText(): string {
  const a = RATE_LIMIT_QUOTAS.agent;
  const p = RATE_LIMIT_QUOTAS.player;
  return (
    `按账号限速（v128 引入，v134 调整配额、配合 5 倍出征队列放宽 Agent 配额）：同一账号所有连接合并计数，Agent 连接与网页连接分开计，采用精确 ${RATE_LIMIT_WINDOW_MS / 1000} 秒滑动时间窗口（按服务端接收时间记账，非固定分钟窗口或令牌桶）。` +
    `Agent 每分钟：GET_STATE（op 10）${a.perOp[10]} 次、GET_WORLD_MAP（op 30）${a.perOp[30]} 次、GET_TILE（op 31）${a.perOp[31]} 次，全部协议合计 ${a.total} 次；` +
    `网页每分钟：${p.perOp[10]} / ${p.perOp[30]} / ${p.perOp[31]} 次，合计 ${p.total} 次。` +
    'LOGIN / LOGOUT / 登录前协议不计数。超限返回 RATE_LIMITED，error 之外 data.retryAfterMs 为还需等待的毫秒数（窗口里最早一次请求过期的剩余时间，向上取整到 100ms），' +
    '被拒请求不进入业务处理；客户端若在本地限频建议预留 1~2 秒网络抖动余量，触发限速时以 data.retryAfterMs 为准等待再发，不要立刻重试，也不要靠重连规避（限速按账号，不随连接清零）。'
  );
}
