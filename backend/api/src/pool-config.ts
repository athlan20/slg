// API 运行期连接池上限（AISLG-282）：环境变量 DB_POOL_MAX，默认 16，非正整数回落默认。

export const DEFAULT_API_POOL_MAX = 16;

export function readApiPoolMax(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DB_POOL_MAX;
  if (raw === undefined || !/^\d+$/.test(raw.trim())) {
    return DEFAULT_API_POOL_MAX;
  }
  const value = Number(raw.trim());
  return value >= 1 && value <= 200 ? value : DEFAULT_API_POOL_MAX;
}
