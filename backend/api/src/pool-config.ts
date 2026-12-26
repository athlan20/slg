// API 运行期连接池上限（AISLG-282，AISLG-319 拆出独立只读池，AISLG-353 调大默认写池）：
// 写池环境变量 DB_POOL_MAX 默认 24、只读池环境变量 DB_READ_POOL_MAX 默认 16，非正整数回落默认。

import type pg from 'pg';

export const DEFAULT_API_POOL_MAX = 24;
export const DEFAULT_API_READ_POOL_MAX = 16;

function parsePoolMax(raw: string | undefined, fallback: number): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) {
    return fallback;
  }
  const value = Number(raw.trim());
  return value >= 1 && value <= 200 ? value : fallback;
}

export function readApiPoolMax(env: NodeJS.ProcessEnv = process.env): number {
  return parsePoolMax(env.DB_POOL_MAX, DEFAULT_API_POOL_MAX);
}

export function readApiReadPoolMax(env: NodeJS.ProcessEnv = process.env): number {
  return parsePoolMax(env.DB_READ_POOL_MAX, DEFAULT_API_READ_POOL_MAX);
}

/** 高频只读查询优先走独立读池，未配置（如单测）时回退到主池 */
export function readPoolOf(ctx: { pool: pg.Pool; readPool?: pg.Pool }): pg.Pool {
  return ctx.readPool ?? ctx.pool;
}
