// 按账号的高频查询限速配额（v128 引入，v129 全部放大 3 倍，v134 配合 5 倍出征队列调整配额，
// v144 幕僚令提升 Agent 额度）。API 内存滑动窗口按这些数值判断，协议文档（通用规则、RATE_LIMITED
// 错误码）也引用这里，保证文档与实现一致。

import { ADVISOR_QUOTA_MAX } from './items';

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

/** Agent 基础额度（没有生效中的幕僚令时） */
export const AGENT_QUOTA_BASE: RateLimitQuota = {
  perOp: { [RATE_LIMIT_OP_STATE]: 200, [RATE_LIMIT_OP_WORLD_MAP]: 200, [RATE_LIMIT_OP_TILE]: 600 },
  total: 2000,
};

/** 每张生效中的幕僚令给 Agent 加的额度（AISLG-318；最多计 ADVISOR_QUOTA_MAX 张） */
export const AGENT_QUOTA_PER_ORDER: RateLimitQuota = {
  perOp: { [RATE_LIMIT_OP_STATE]: 200, [RATE_LIMIT_OP_WORLD_MAP]: 200, [RATE_LIMIT_OP_TILE]: 600 },
  total: 1000,
};

/** 网页（玩家）额度：不随幕僚令变化（AISLG-318 只提升 Agent） */
export const PLAYER_QUOTA: RateLimitQuota = {
  perOp: { [RATE_LIMIT_OP_STATE]: 120, [RATE_LIMIT_OP_WORLD_MAP]: 240, [RATE_LIMIT_OP_TILE]: 240 },
  total: 1200,
};

/**
 * 生效中的幕僚令张数（任何值都会截断到 0..ADVISOR_QUOTA_MAX 的整数）→ Agent 的限速配额。
 * 1 / 2 / 3 张时：GET_STATE 400 / 600 / 800，GET_WORLD_MAP 400 / 600 / 800，
 * GET_TILE 1200 / 1800 / 2400，合计 3000 / 4000 / 5000。
 */
export function agentRateLimitQuota(orders: number): RateLimitQuota {
  const n = Number.isFinite(orders) ? Math.min(Math.max(0, Math.floor(orders)), ADVISOR_QUOTA_MAX) : 0;
  const add = (base: number | undefined, per: number | undefined): number => (base ?? 0) + (per ?? 0) * n;
  return {
    perOp: {
      [RATE_LIMIT_OP_STATE]: add(AGENT_QUOTA_BASE.perOp[RATE_LIMIT_OP_STATE], AGENT_QUOTA_PER_ORDER.perOp[RATE_LIMIT_OP_STATE]),
      [RATE_LIMIT_OP_WORLD_MAP]: add(AGENT_QUOTA_BASE.perOp[RATE_LIMIT_OP_WORLD_MAP], AGENT_QUOTA_PER_ORDER.perOp[RATE_LIMIT_OP_WORLD_MAP]),
      [RATE_LIMIT_OP_TILE]: add(AGENT_QUOTA_BASE.perOp[RATE_LIMIT_OP_TILE], AGENT_QUOTA_PER_ORDER.perOp[RATE_LIMIT_OP_TILE]),
    },
    total: add(AGENT_QUOTA_BASE.total, AGENT_QUOTA_PER_ORDER.total),
  };
}

export const RATE_LIMIT_QUOTAS: Readonly<Record<RateLimitRole, RateLimitQuota>> = {
  agent: agentRateLimitQuota(0),
  player: PLAYER_QUOTA,
};

/** 文档用的配额和退避说明 */
export function rateLimitDocText(): string[] {
  const a = RATE_LIMIT_QUOTAS.agent;
  const o = AGENT_QUOTA_PER_ORDER;
  const p = RATE_LIMIT_QUOTAS.player;
  const totalAt = (orders: number): number => agentRateLimitQuota(orders).total;
  return [
    `按账号限速（v128 引入，v134 / v144 调整配额）：同一账号所有连接合并计数，Agent 连接与网页连接分开计，采用精确 ${RATE_LIMIT_WINDOW_MS / 1000} 秒滑动时间窗口（按服务端接收时间记账，非固定分钟窗口或令牌桶）。` +
    `窗口只看最近 ${RATE_LIMIT_WINDOW_MS / 1000} 秒，每放行一次请求记一笔，满 ${RATE_LIMIT_WINDOW_MS / 1000} 秒的那一笔自动失效，到期逐笔释放，不做整窗口重置。`,
    `Agent 基础额度（没有生效中的幕僚令）每分钟：GET_STATE（op 10）${a.perOp[10]} 次、GET_WORLD_MAP（op 30）${a.perOp[30]} 次、GET_TILE（op 31）${a.perOp[31]} 次，全部协议合计 ${a.total} 次。` +
    `v178（AISLG-401）起，全部批量协议限流统一收口为严格 1:1 扣费（同时作用于 op 单项额度与 total 总额度，拒绝零扣费）：` +
    `GET_TILES（op 160）摘要模式（detail=false，1～32 点）共用 GET_WORLD_MAP（op 30）额度，详情模式（detail=true，1～16 点）共用 GET_TILE（op 31）额度，两者 op 与 total 均按去重后坐标数 Math.max(1, pointCount) 1:1 扣减（非法参数各扣 1 份）；` +
    `GET_CITIES_STATE（op 161）共用 GET_STATE（op 10）额度，显式传 cityIds 按去重后城数 1:1 同时扣减 op 与 total，省略 / null 查全城按账号实际城数（至少 1）1:1 同时扣减 op 与 total（若城数超过当前窗口 GET_STATE 或 total 上限，为防死锁扣 1 份额度后返回 INVALID_PARAMS，提示分批传 cityIds 查询），非法参数各扣 1 份；` +
    `BATCH_MARCH（op 180，v176）按请求队数 marches.length 1:1 扣减 total 总额度（派 10 队扣 10 份；非法参数扣 1 份；余额不足触发 RATE_LIMITED 且零扣费，不额外放宽总量上限）。` +
    `每张生效中的幕僚令（advisor_order）再给 Agent 加 GET_STATE ${o.perOp[10]} / GET_WORLD_MAP ${o.perOp[30]} / GET_TILE ${o.perOp[31]} 次、合计 +${o.total} 次，最多计 ${ADVISOR_QUOTA_MAX} 张（第 ${ADVISOR_QUOTA_MAX + 1} 张起只加 Agent 连接名额，不再加请求额度）：` +
    `1 / 2 / 3 张时合计 ${totalAt(1)} / ${totalAt(2)} / ${totalAt(3)} 次。只看账号生效中的幕僚令、与本账号当前实际在线的 Agent 连接数无关；所有 Agent 连接共享同一份账号额度。` +
    `使用成功立即按新额度判定，到期自动回到基础值；额度变化（含重连、加成增减）都不清空窗口里已有的记录。网页每分钟：${p.perOp[10]} / ${p.perOp[30]} / ${p.perOp[31]} 次，合计 ${p.total} 次，不随幕僚令变化。`,
    'LOGIN / LOGOUT / 登录前协议不计数。单项与总量任一触限即返回 RATE_LIMITED。被拒请求不进入业务处理，既不计入窗口，也不会延长已有记录的到期时间。重连或重新登录不会清零。',
    '按账号限速时，data.retryAfterMs 为还需等待的毫秒数。服务端按当前额度计算队列要降到上限以下所需的时间——普通请求等最早的一笔过期即可，队列里的记录已多于当前上限（例如幕僚令刚到期、额度从 5000 降回 2000）时则要等到多出来的那些记录逐笔过期；' +
      '批量协议（GET_TILES 摘要 / 详情、GET_CITIES_STATE、BATCH_MARCH）按缺少的最后一份精确计算（可能需要等多笔过期），单项和总量同时触限时取较长的时间，向上取整到 100ms，正常最大 60000ms。' +
      `例如 Agent 在 15 秒内用完 GET_WORLD_MAP 的 ${a.perOp[30]} 次额度，总量还有余量，首笔距今正好 15 秒，就要再等 45 秒。届时只恢复已过期的名额，其他连接也可能用掉这些名额。`,
    'v136 起，计数请求的响应顶层附 rateLimit（包括业务失败和限速拒绝，不含推送）。windowMs 为窗口毫秒数，total 为总量，op 仅在该操作有单项配额时返回。两者均含 limit（当前上限，含幕僚令加成）、remaining（本次放行扣减后或拒绝未扣减的余额，历史用量超过当前上限时为 0）、nextRefillInMs（距下一笔过期的毫秒数，无记录为 0）。这是服务端判定时的快照，并发响应可能乱序，余额不预留。MCP 工具通过 structuredContent.rateLimit 透传，限速时另有 structuredContent.retryAfterMs。',
    '仅按账号限速拒绝时有 rateLimit.limitedBy。op 表示暂停该操作或共用同一额度的操作，total 或 both（同时触限）表示暂停全部计数请求。旧服缺少该字段时可保守暂停全部计数请求。至少等满 data.retryAfterMs 再重试，本地限频建议预留 1~2 秒网络抖动余量。',
    '例如连续收到三条推送需要刷新同一地图窗口，可合并成一次查询。已有相同查询在途时共用结果，后台目标池可短暂缓存，地块变化时更新或失效。额度可用后优先处理实时侦察，再刷新后台目标池。',
  ];
}