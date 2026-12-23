/** 来袭预警的受袭城池解析与文案拼接（AISLG-347）：
 *  优先使用服务端下发的 targetCityId / targetCityName；历史旧事件缺省时按 (x, y) 从己方 cityList 反查兜底，
 *  避免把分城被袭一律误标成「你的主城」。 */

import type { CityRefView, NpcAttackWarningPushData } from '../api/protocol';
import { tName } from '../i18n/names';

export interface ResolvedWarningCity {
  cityId?: string;
  cityName?: string;
  isMain?: boolean;
}

export function resolveWarningCity(
  warning: Pick<NpcAttackWarningPushData, 'targetCityId' | 'targetCityName' | 'x' | 'y' | 'siege'>,
  cities?: readonly CityRefView[],
): ResolvedWarningCity {
  const byId = warning.targetCityId && cities
    ? cities.find((city) => city.id === warning.targetCityId)
    : undefined;
  const byCoords = !byId && cities
    ? cities.find((city) => city.x === warning.x && city.y === warning.y)
    : undefined;
  const matched = byId ?? byCoords;
  const cityId = warning.targetCityId ?? matched?.id;
  const cityName = warning.targetCityName ?? warning.siege?.cityName ?? matched?.name;
  return {
    ...(cityId ? { cityId } : {}),
    ...(cityName ? { cityName } : {}),
    ...(matched ? { isMain: matched.isMain } : {}),
  };
}

/** 城池目标显示文案：「姑臧 (50,216)」；查不到城名时退回 fallback（如「你的城 (50,216)」）。 */
export function formatWarningCityLabel(
  warning: Pick<NpcAttackWarningPushData, 'targetCityId' | 'targetCityName' | 'x' | 'y' | 'siege'>,
  cities: readonly CityRefView[] | undefined,
  fallbackWithCoords: (pos: string) => string,
): string {
  const resolved = resolveWarningCity(warning, cities);
  const pos = `(${warning.x},${warning.y})`;
  if (resolved.cityName) {
    return `${tName(resolved.cityName)} ${pos}`;
  }
  return fallbackWithCoords(pos);
}
