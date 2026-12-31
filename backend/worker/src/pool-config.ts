// AISLG-394：Worker 主结算连接池上限配置。
// 默认由 2 提升至 4（独立 slg-retention 清理池与维护池仍各自隔离）；支持 WORKER_POOL_MAX（1..10）。

export const DEFAULT_WORKER_POOL_MAX = 4;
export const MIN_WORKER_POOL_MAX = 1;
export const MAX_WORKER_POOL_MAX = 10;

export function readWorkerPoolMax(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WORKER_POOL_MAX;
  if (raw === undefined || !/^\d+$/.test(raw.trim())) {
    return DEFAULT_WORKER_POOL_MAX;
  }
  const value = Number(raw.trim());
  return value >= MIN_WORKER_POOL_MAX && value <= MAX_WORKER_POOL_MAX
    ? value
    : DEFAULT_WORKER_POOL_MAX;
}
