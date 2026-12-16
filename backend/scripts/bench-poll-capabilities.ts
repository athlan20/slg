// AISLG-330：从运行中的 API `/agent-api.json` 发现新接口能力，避免把未集成分支的协议号写死。
// - 全量 / 轻量：GET_STATE（op 10）；light 需要文档请求字段含 cityOnly（AISLG-329，v150）。
// - 批量：名字为 GET_CITIES_STATE 的协议（AISLG-328，v149）。

import assert from 'node:assert/strict';
import type { PollCapabilities } from './bench-poll-config';

interface ManifestOp {
  op?: number;
  name?: string;
  requestFields?: Array<{ name?: string }>;
}

interface Manifest {
  version?: number;
  ops?: ManifestOp[];
}

export async function detectPollCapabilities(apiPort: number): Promise<PollCapabilities> {
  const response = await fetch(`http://127.0.0.1:${apiPort}/agent-api.json`);
  assert.ok(response.ok, `读取 /agent-api.json 失败：HTTP ${response.status}`);
  const manifest = await response.json() as Manifest;
  const ops = Array.isArray(manifest.ops) ? manifest.ops : [];
  const getState = ops.find((op) => op.name === 'GET_STATE');
  assert.ok(getState && typeof getState.op === 'number', '协议清单缺少 GET_STATE');
  const stateFields = (getState.requestFields ?? []).map((field) => field.name ?? '');
  const citiesState = ops.find((op) => op.name === 'GET_CITIES_STATE');
  const citiesFields = (citiesState?.requestFields ?? []).map((field) => field.name ?? '');
  return {
    protocolVersion: Number(manifest.version ?? 0),
    getStateOp: getState.op,
    hasCityOnly: stateFields.includes('cityOnly'),
    citiesStateOp: typeof citiesState?.op === 'number' ? citiesState.op : null,
    citiesStateRequestFields: citiesFields,
  };
}

/** 按清单构造 GET_CITIES_STATE 请求体；集成后如参数名特殊，可用 --batch-data 显式覆盖（值 "$cityIds" 会替换为本组城池 id） */
export function buildBatchRequestData(
  capabilities: PollCapabilities,
  cityIds: readonly string[],
  override?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (override) {
    const resolved: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(override)) {
      resolved[key] = value === '$cityIds' ? [...cityIds] : value;
    }
    return resolved;
  }
  const data: Record<string, unknown> = {};
  for (const field of capabilities.citiesStateRequestFields) {
    if (/^(cityIds|cityIdList|ids|cities)$/i.test(field)) {
      data[field] = [...cityIds];
    }
  }
  return data;
}

export function unsupportedModeReason(mode: 'full' | 'light' | 'batch', capabilities: PollCapabilities): string | null {
  if (mode === 'light' && !capabilities.hasCityOnly) {
    return `当前协议 v${capabilities.protocolVersion} 的 GET_STATE 无 cityOnly 字段（待 AISLG-329 集成）`;
  }
  if (mode === 'batch' && capabilities.citiesStateOp === null) {
    return `当前协议 v${capabilities.protocolVersion} 无 GET_CITIES_STATE（待 AISLG-328 集成）`;
  }
  return null;
}
