// 按账号的高频查询限速配额（v128 引入，v129 全部放大 3 倍，v134 配合 5 倍出征队列调整配额）。API 内存滑动窗口按这些数值判断，
// 协议文档（通用规则、RATE_LIMITED 错误码）也引用这里，保证文档与实现一致。

export const RATE_LIMIT_WINDOW_MS = 60_000;
/** 空闲这么久没有请求的账号条目回收 */
export const RATE_LIMIT_IDLE_MS = 60_000;

export type RateLimitRole = 'agent' | 'player';

interface RateLimitWindow {
  limit: number;
  remaining: number;
  nextRefillInMs: number;
}

export interface RateLimitInfo {
  windowMs: number;
  total: RateLimitWindow;
  op?: RateLimitWindow;
  limitedBy?: 'op' | 'total' | 'both';
}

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

/** 文档用的配额和退避说明 */
export function rateLimitDocText(): string[] {
  const a = RATE_LIMIT_QUOTAS.agent;
  const p = RATE_LIMIT_QUOTAS.player;
  return [
    `按账号限速（v128 引入，v134 调整配额、配合 5 倍出征队列放宽 Agent 配额）：同一账号所有连接合并计数，Agent 连接与网页连接分开计，采用精确 ${RATE_LIMIT_WINDOW_MS / 1000} 秒滑动时间窗口（按服务端接收时间记账，非固定分钟窗口或令牌桶）。` +
    `窗口只看最近 ${RATE_LIMIT_WINDOW_MS / 1000} 秒，每放行一次请求记一笔，满 ${RATE_LIMIT_WINDOW_MS / 1000} 秒的那一笔自动失效，到期逐笔释放，不做整窗口重置。`,
    `Agent 每分钟：GET_STATE（op 10）${a.perOp[10]} 次、GET_WORLD_MAP（op 30）${a.perOp[30]} 次、GET_TILE（op 31）${a.perOp[31]} 次，全部协议合计 ${a.total} 次。` +
    `网页每分钟：${p.perOp[10]} / ${p.perOp[30]} / ${p.perOp[31]} 次，合计 ${p.total} 次。`,
    'LOGIN / LOGOUT / 登录前协议不计数。单项与总量任一触限即返回 RATE_LIMITED。被拒请求不进入业务处理，既不计入窗口，也不会延长已有记录的到期时间。重连或重新登录不会清零。',
    '按账号限速时，data.retryAfterMs 为还需等待的毫秒数。服务端计算各触限队列恢复本次所需额度的时间，普通请求等最早一笔过期，GET_TILES 摘要与 GET_WORLD_MAP 共用额度且整批只占一份（1～32 点同价），详情与 GET_TILE 共用额度且每个不同坐标一份（可能需要等多笔过期），单项和总量同时触限时取较长的时间，向上取整到 100ms，正常最大 60000ms。' +
      `例如 Agent 在 15 秒内用完 GET_WORLD_MAP 的 ${a.perOp[30]} 次额度，总量还有余量，首笔距今正好 15 秒，就要再等 45 秒。届时只恢复已过期的名额，其他连接也可能用掉这些名额。`,
    'v136 起，计数请求的响应顶层附 rateLimit（包括业务失败和限速拒绝，不含推送）。windowMs 为窗口毫秒数，total 为总量，op 仅在该操作有单项配额时返回。两者均含 limit（上限）、remaining（本次放行扣减后或拒绝未扣减的余额）、nextRefillInMs（距下一笔过期的毫秒数，无记录为 0）。这是服务端判定时的快照，并发响应可能乱序，余额不预留。MCP 工具通过 structuredContent.rateLimit 透传，限速时另有 structuredContent.retryAfterMs。',
    '仅按账号限速拒绝时有 rateLimit.limitedBy。op 表示暂停该操作或共用同一额度的操作，total 或 both（同时触限）表示暂停全部计数请求。旧服缺少该字段时可保守暂停全部计数请求。至少等满 data.retryAfterMs 再重试，本地限频建议预留 1~2 秒网络抖动余量。',
    '例如连续收到三条推送需要刷新同一地图窗口，可合并成一次查询。已有相同查询在途时共用结果，后台目标池可短暂缓存，地块变化时更新或失效。额度可用后优先处理实时侦察，再刷新后台目标池。',
  ];
}
