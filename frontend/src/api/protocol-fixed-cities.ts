// 固定城池（AISLG-316）的视图镜像：与 GET_STATE 的 fixedCities 对齐。
// 静态坐标表只存在于服务端配置（backend/common/src/fixed-cities.ts），浏览器只消费本季接口下发的数据，
// 不内置副本，避免两边漂移；接口未给出该字段时前端按「没有固定城」处理（见 state/fixedCities.ts）。

import type { BuildingKind, FamousEffectView } from './protocol';

/** 建议分级（仅供玩法设计，不代表历史行政等级）：A 普通城 / S 战略重镇 / SS 王都 / SSS 帝都 */
export type FixedCityTier = 'A' | 'S' | 'SS' | 'SSS';

export const FIXED_CITY_TIERS = ['A', 'S', 'SS', 'SSS'] as const;

/** GET_STATE 的 fixedCities 元素：本季刷出的固定城与当前归属（全服共用同一份坐标与编号） */
export interface FixedCityView {
  /** 固定编号（跨季不变） */
  id: number;
  /** 历史城名（跨季不变） */
  name: string;
  tier: FixedCityTier;
  x: number;
  y: number;
  /** 当前城主的账号 id；无主（NPC 驻守）为 null */
  ownerId: string | null;
  /** 当前城主的账号昵称；无主为 null */
  ownerName: string | null;
  /** 是否由本人持有（与 ownerId === 本账号 id 等价；字段缺省时前端按 ownerId 自行判断） */
  mine: boolean;
  /** 占领该固定城后生效的特色效果（AISLG-338；非 8 座特色城为 null） */
  famousEffect?: FamousEffectView | null;
  /** 占领该固定城后上限提升至 25 级的主题建筑（AISLG-338；非 8 座特色城为 null） */
  themeBuilding?: BuildingKind | null;
}
