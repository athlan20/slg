// GET_CITIES_STATE（op 161，v149，AISLG-328）的请求与响应类型：镜像 backend/common/src/protocol-cities-state.ts。
// 账号公共信息只在 account 下发一次；cities[] 为与 GET_STATE 的 city 同名同口径的紧凑经营视图。

import type { ArmyCounts, CityView, Resources, TechLevels } from './protocol';

/** GET_CITIES_STATE 请求载荷：cityIds 省略 / null = 全部城；指定时 1..100 个本账号城 UUID */
export interface GetCitiesStateRequestData {
  cityIds?: string[];
}

/** 账号级公共信息（整批只出现一次） */
export interface CitiesStateAccountView {
  nobility: CityView['nobility'];
  techs: TechLevels;
  timeScale: number;
  luoyangBonusPercent: number;
  newbieUntil: string | null;
  shieldUntil: string | null;
  shieldNextAt: string | null;
  itemTruceNextAt?: string | null;
}

/** 逐城经营状态（与 GET_STATE 的 city 同名字段同口径；不含 territory / costs / defenses 等明细） */
export interface CityOperatingStateView {
  id: string;
  name: string;
  isMain: boolean;
  level: number;
  title: string;
  x: number | null;
  y: number | null;
  famousName: string | null;
  famousExpiresAt: string | null;
  productionBonusPercent: number;
  famousEffect: CityView['famousEffect'];
  resources: Resources;
  buildings: CityView['buildings'];
  levels: CityView['levels'];
  production: CityView['production'];
  population: CityView['population'];
  storage: CityView['storage'];
  army: ArmyCounts;
  armyFoodUsePerHour: number;
  inBattle: boolean;
  deploy: CityView['deploy'];
  truceUntil: string | null;
  itemTruceUntil?: string | null;
  harvestOrderUntil?: string | null;
  durability: number | null;
  starveAt: string | null;
  mutinyNextAt: string | null;
  queue: CityView['queue'];
  building: CityView['building'];
  recruitQueue: CityView['recruitQueue'];
  marches: CityView['marches'];
  guard: CityView['guard'];
}

/** GET_CITIES_STATE 响应载荷 */
export interface GetCitiesStateResponseData {
  account: CitiesStateAccountView;
  cities: CityOperatingStateView[];
}
