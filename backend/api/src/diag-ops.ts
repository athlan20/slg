// 诊断指标的共享键规范（AISLG-327）：op 只保留协议清单里的已知号，未知号统一记 0；
// 角色固定为 agent / player / anon 三种。这样按 op×角色聚合的基数有上界，
// 客户端伪造任意 op 号也不会撑大内存或日志行数。

import { Op } from '../../common/src/protocol';

export const DIAG_UNKNOWN_OP = 0;

export type MetricRole = 'agent' | 'player' | 'anon';

const KNOWN_OPS: ReadonlySet<number> = new Set(Object.values(Op));

/** 诊断用的 op 键：已知协议号原样返回，其余（含非法值）统一归到 0 */
export function metricOp(op: number): number {
  return Number.isInteger(op) && KNOWN_OPS.has(op) ? op : DIAG_UNKNOWN_OP;
}

/** 诊断用的角色键：连接未登录 / 角色缺失时记 anon */
export function metricRole(role: string | null | undefined): MetricRole {
  return role === 'agent' || role === 'player' ? role : 'anon';
}
