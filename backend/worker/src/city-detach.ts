// 分城脱离原主人的公共步骤已抽至 common/src/city-detach.ts（v162 AISLG-343），供 API 与 Worker 共用。
export { detachCityFromOwner, troopsEnterCity, type DetachCityArgs, type DetachCityCause, type DetachCityNotify } from '../../common/src/city-detach';
