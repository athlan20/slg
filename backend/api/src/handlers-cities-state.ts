// GET_CITIES_STATE（op 161，v149，AISLG-328）：账号内多城经营状态批量查询。
// 参数校验在分发层（parseCitiesStateSelection）完成；这里只负责调用批量读取与响应 / 错误映射。
// 限流（v178，AISLG-401）在 handleMessage 按 GET_STATE（op 10）与 total 严格 1:1 计费（非法参数与超上限防死锁扣 1 份，限流拒绝不扣费）。

import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';
import { Op } from '../../common/src/protocol';
import type { CitiesStateSelection } from '../../common/src/batch-cities';
import { respondError, respondOk } from './frames';
import { readPoolOf } from './pool-config';
import { loadCitiesState } from './cities-state-load';
import { toCitiesStateResponse } from './views-cities-state';

export async function handleGetCitiesState(
  ctx: HandlerContext,
  conn: ConnInfo,
  seq: number | undefined,
  selection: CitiesStateSelection,
): Promise<void> {
  const result = await loadCitiesState(readPoolOf(ctx), conn.accountId as string, selection);
  if (result.kind === 'invalid') {
    respondError(ctx.registry, conn, Op.GET_CITIES_STATE, seq, 'INVALID_PARAMS');
    return;
  }
  if (result.kind === 'internal') {
    respondError(ctx.registry, conn, Op.GET_CITIES_STATE, seq, 'INTERNAL');
    return;
  }
  respondOk(ctx.registry, conn, Op.GET_CITIES_STATE, seq, toCitiesStateResponse(result.data) as unknown as Record<string, unknown>);
}
