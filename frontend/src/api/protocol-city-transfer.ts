// 固定城联盟转让的协议载荷类型与常量（v162，AISLG-343）。
// 镜像 backend/common/src/protocol-city-transfer.ts。

export const CITY_TRANSFER_STATUSES = ['pending', 'completed', 'rejected', 'cancelled', 'expired'] as const;
export type CityTransferStatus = (typeof CITY_TRANSFER_STATUSES)[number];

export const CITY_TRANSFER_TTL_MS = 24 * 3600 * 1000;
export const CITY_TRANSFER_COOLDOWN_MS = 48 * 3600 * 1000;
export const CITY_TRANSFER_ALLY_MIN_MS = 24 * 3600 * 1000;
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
