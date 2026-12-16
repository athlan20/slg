// AISLG-330：多城轮询压测的固定安全边界与配置类型。
// 只允许连接本文件指定的本地临时专用库与独立端口，避免误压共用 / 测试 / 生产环境。

export const POLL_BENCH = {
  ticket: 'AISLG-330',
  databaseUrl: 'postgresql://slg@127.0.0.1:17330/slg_bench_330',
  clusterName: 'slg_bench_330',
  databaseName: 'slg_bench_330',
  host: '127.0.0.1',
  pgPort: 17330,
  apiPort: 18330,
} as const;

export const DEFAULT_CITY_COUNTS = [1, 35, 43, 100] as const;
export const DEFAULT_ORDER_COUNTS = [0, 1, 2, 3] as const;
export const DEFAULT_CONCURRENCY = [1, 8] as const;
export const DEFAULT_DURATION_MS = 12_000;
export const DEFAULT_TIMEOUT_MS = 10_000;

export type PollMode = 'full' | 'light' | 'batch';

export interface PollGroupConfig {
  cities: number;
  orders: number;
  mode: PollMode;
  concurrency: number;
}

export interface PollCapabilities {
  protocolVersion: number;
  getStateOp: number;
  hasCityOnly: boolean;
  citiesStateOp: number | null;
  citiesStateRequestFields: string[];
}

export interface PollFixtureAccount {
  cities: number;
  orders: number;
  accountId: string;
  username: string;
  token: string;
  cityIds: string[];
}

export function parseNumberList(raw: string | undefined, fallback: readonly number[], min = 1): number[] {
  if (raw === undefined || raw.trim() === '') {
    return [...fallback];
  }
  const values = raw.split(',').map((item) => Number(item.trim()));
  if (values.length === 0 || values.some((value) => !Number.isInteger(value) || value < min)) {
    throw new Error(`非法数字列表：${raw}`);
  }
  return [...new Set(values)].sort((a, b) => a - b);
}

export function parseModeList(raw: string | undefined): PollMode[] {
  if (raw === undefined || raw.trim() === '') {
    return ['full', 'light', 'batch'];
  }
  const allowed: readonly PollMode[] = ['full', 'light', 'batch'];
  const values = raw.split(',').map((item) => item.trim()) as PollMode[];
  if (values.some((value) => !allowed.includes(value))) {
    throw new Error(`非法模式列表：${raw}`);
  }
  return [...new Set(values)];
}
