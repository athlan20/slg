// 幕僚令二次确认弹窗的纯计算（AISLG-344，v163）：
// 依据当前赛季结束时刻与当前连接上限，推导剩余时间拆分、上限变化与是否允许确认使用。
// 不依赖 React / DOM / 文案，便于 node --test 直接验证。

export const AGENT_CONN_TOTAL_MAX = 10;

export interface SeasonRemainParts {
  expired: boolean;
  remainMs: number;
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
  /** HH:MM:SS */
  clock: string;
}

export interface AdvisorConfirmState {
  hasSeason: boolean;
  seasonActive: boolean;
  remain: SeasonRemainParts | null;
  /** 使用前的 Agent 连接上限（未知为 null） */
  currentLimit: number | null;
  /** 使用后的 Agent 连接上限（已满额或未知为 null） */
  nextLimit: number | null;
  /** 是否已达到总数上限 10 条（仅当幕僚令仍在生效中时判定已满） */
  maxed: boolean;
  /** 是否允许确认使用 */
  canConfirm: boolean;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 计算距 endsAt 的剩余时间；非法时间返回 null */
export function computeSeasonRemain(endsAt: string, now: number): SeasonRemainParts | null {
  const target = Date.parse(endsAt);
  if (!Number.isFinite(target)) {
    return null;
  }
  const remainMs = target - now;
  const expired = remainMs <= 0;
  const totalSec = Math.max(0, Math.floor(remainMs / 1000));
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  return {
    expired,
    remainMs,
    days,
    hours,
    minutes,
    seconds,
    clock: `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`,
  };
}

/** 汇总幕僚令使用确认框所需的状态 */
export function buildAdvisorConfirmState(input: {
  endsAt: string | null;
  now: number;
  agentSlotUntil: string | null;
  agentSlotCount: number;
  agentConnLimit: number | null;
  busy: boolean;
  owned: number;
}): AdvisorConfirmState {
  const remain = input.endsAt ? computeSeasonRemain(input.endsAt, input.now) : null;
  const hasSeason = remain !== null;
  const seasonActive = remain !== null && !remain.expired;
  const slotActive =
    input.agentSlotUntil !== null && Number.isFinite(Date.parse(input.agentSlotUntil)) && Date.parse(input.agentSlotUntil) > input.now;
  // 已过期时额外条数按 0 计算（与后端 effectiveExtraSlots 一致）
  const activeExtra = slotActive ? Math.max(0, Math.floor(input.agentSlotCount)) : 0;
  const inferredBase = input.agentConnLimit !== null ? Math.max(0, input.agentConnLimit - (slotActive ? activeExtra : 0)) : null;
  const currentLimit = input.agentConnLimit !== null ? input.agentConnLimit : null;
  const effectiveCurrent = inferredBase !== null ? inferredBase + activeExtra : currentLimit;
  const maxed = effectiveCurrent !== null && effectiveCurrent >= AGENT_CONN_TOTAL_MAX;
  const nextLimit = effectiveCurrent !== null && !maxed ? Math.min(AGENT_CONN_TOTAL_MAX, effectiveCurrent + 1) : null;
  return {
    hasSeason,
    seasonActive,
    remain,
    currentLimit: effectiveCurrent,
    nextLimit,
    maxed,
    canConfirm: !input.busy && input.owned > 0 && seasonActive && !maxed,
  };
}
