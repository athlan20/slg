// GET_CITIES_STATE（op 161，v149，AISLG-328）的请求与响应类型。
// 多城经营状态批量查询：账号公共信息（爵位 / 科技 / 时间缩放 / 账号级保护等）只在 account 下发一次，
// cities[] 只放逐城的经营字段；字段语义与 GET_STATE 的 city 同口径，但不含 territory / defenses /
// costs / levelMax / 伤兵营等大块或独立协议已有的数据（需要时用 GET_STATE / GET_TROOP_POOLS）。

import type { FamousEffectView } from './famous-effects';
import type { PopulationView, ProductionRates, StorageCaps, BuildView, CityView } from './protocol-city';
import type { BuildingCounts } from './protocol';
import type { RecruitView } from './protocol-army';
import type { MarchView } from './protocol-world';
import type { TechLevels } from './tech';
import type { Resources, ArmyCounts, TroopKind } from './protocol';

/** GET_CITIES_STATE（op 161，v149）请求载荷：cityIds 省略 = 账号全部城；指定时 1..100 个本账号城池 UUID */
export interface GetCitiesStateRequestData {
  cityIds?: string[];
}

/** 账号级公共信息：所有城共享，只下发一次（与 GET_STATE 的 city 内同名字段同口径） */
export interface CitiesStateAccountView {
  /** 账号爵位 */
  nobility: CityView['nobility'];
  /** 账号科技等级（全账号共享，已计入各城 production / storage） */
  techs: TechLevels;
  /** 全局时间缩放（客户端本地折算时长用） */
  timeScale: number;
  /** 洛阳之主联盟的全员产量加成（0 或 5，已计入各城 production） */
  luoyangBonusPercent: number;
  newbieUntil: string | null;
  shieldUntil: string | null;
  shieldNextAt: string | null;
  itemTruceNextAt?: string | null;
}

/** GET_CITIES_STATE 的逐城经营状态：字段与 GET_STATE 的 city 同名同口径（仅含经营所需字段） */
export interface CityOperatingStateView {
  id: string;
  name: string;
  /** 是否账号主城（创建时间最早的城） */
  isMain: boolean;
  level: number;
  title: string;
  x: number | null;
  y: number | null;
  famousName: string | null;
  fixedCityId: number | null;
  eliteTroop: TroopKind | null;
  famousExpiresAt: string | null;
  productionBonusPercent: number;
  famousEffect: FamousEffectView | null;
  resources: Resources;
  buildings: Partial<BuildingCounts>;
  levels: Partial<BuildingCounts>;
  production: ProductionRates;
  population: PopulationView;
  storage: StorageCaps;
  army: ArmyCounts;
  armyFoodUsePerHour: number;
  inBattle: boolean;
  deploy: CityView['deploy'];
  truceUntil: string | null;
  itemTruceUntil?: string | null;
  /** 单城丰收令生效截止时刻（v171，AISLG-364；ISO 8601，null = 未生效） */
  harvestOrderUntil?: string | null;
  durability: number | null;
  /** 预计断粮时间（ISO 8601；已断粮 = 当前时刻；不会断粮为 null） */
  starveAt: string | null;
  /** 下一次断粮哗变时刻（已断粮时有值） */
  mutinyNextAt: string | null;
  queue: BuildView[];
  building: BuildView | null;
  recruitQueue: RecruitView[];
  marches: MarchView[];
  guard: CityView['guard'];
}

/** GET_CITIES_STATE（op 161，v149）响应载荷 */
export interface GetCitiesStateResponseData {
  account: CitiesStateAccountView;
  cities: CityOperatingStateView[];
}
