// 只由压测子进程调用，保留真实的解析、滑窗、业务查询与回包路径。
import { RateLimiter } from '../api/src/rate-limit';
import { setFogEnabledCache } from '../common/src/fog-config';
import { Op } from '../common/src/protocol';
import { RATE_LIMIT_QUOTAS } from '../common/src/rate-limit-config';

const candidate = { perOp: { [Op.GET_WORLD_MAP]: 300, [Op.GET_TILE]: 900, [Op.GET_STATE]: 180 }, total: 3000 };
export const variants = {
  current: { ...RATE_LIMIT_QUOTAS.agent, detailDivisor: 1 },
  candidate: { ...candidate, detailDivisor: 1 },
  'candidate-group4': { ...candidate, detailDivisor: 4 },
};
export type Variant = keyof typeof variants;

export function configureMixedApi(variant: Variant, fog: boolean): void {
  setFogEnabledCache(fog);
  if (variant === 'current') return;
  const { perOp, total, detailDivisor } = variants[variant];
  Object.assign(RATE_LIMIT_QUOTAS.agent, { perOp, total });
  if (detailDivisor === 1) return;
  const check = RateLimiter.prototype.check;
  RateLimiter.prototype.check = function (accountId, role, op, pointCount = 1, detail = false) {
    // 接收真实解析器去重后的点数。非法批次由原入口按一份记账，单格与玩家端沿用原规则。
    if (role === 'agent' && op === Op.GET_TILES && detail) pointCount = Math.ceil(pointCount / detailDivisor);
    return check.call(this, accountId, role, op, pointCount, detail);
  };
}
