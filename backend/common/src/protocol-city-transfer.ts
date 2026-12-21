// 固定城联盟转让的协议载荷类型与常量（v162，AISLG-343）。
// 仅开放本季登记清单中的 51 座固定城（fixed_cities）；主城、普通分城、旧名城均不可转让。
// 申请有效期（24h）与单城转让冷却（48h）随 time_scale 缩放；同盟 24h 关系时长按现实时间计（与联盟协议一致）。
// 前端镜像：frontend/src/api/protocol-city-transfer.ts。

export const CITY_TRANSFER_STATUSES = ['pending', 'completed', 'rejected', 'cancelled', 'expired'] as const;
export type CityTransferStatus = (typeof CITY_TRANSFER_STATUSES)[number];

/** 转让申请有效期基准：24 小时（随 time_scale 缩放） */
export const CITY_TRANSFER_TTL_MS = 24 * 3600 * 1000;
/** 单城成功转让后的冷却基准：48 小时 / 2 天（随 time_scale 缩放） */
export const CITY_TRANSFER_COOLDOWN_MS = 48 * 3600 * 1000;
/** 双方处于同一联盟的最短时长：24 小时（现实时间，与 protocol-alliance.ts 同口径） */
export const CITY_TRANSFER_ALLY_MIN_MS = 24 * 3600 * 1000;
/** 查询历史记录条数上限 */
export const CITY_TRANSFER_HISTORY_LIMIT = 20;

export interface CityTransferView {
  id: string;
  cityId: string;
  cityName: string;
  fixedCityId: number;
  x: number;
  y: number;
  allianceId: string;
  fromAccountId: string;
  fromUsername: string;
  toAccountId: string;
  toUsername: string;
  status: CityTransferStatus;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
}

export interface GetCityTransfersResponseData {
  incoming: CityTransferView[];
  sent: CityTransferView[];
  history: CityTransferView[];
}

export interface CityTransferCreateRequestData {
  cityId: string;
  toAccountId: string;
}

export interface CityTransferCancelRequestData {
  transferId: string;
}

export interface CityTransferRespondRequestData {
  transferId: string;
  accept: boolean;
}

export type CityTransferPushReason = 'created' | 'cancelled' | 'rejected' | 'completed' | 'expired';

export interface PushCityTransferData {
  reason: CityTransferPushReason;
  transferId: string;
  cityId: string;
  status: CityTransferStatus;
}
