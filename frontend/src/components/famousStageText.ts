// 名城阶段文案：stage 为 null = 已探索但不在视野内（迷雾下阶段不下发），不能当作城守阶段。

import type { FamousTileView } from '../api/protocol';
import type { CITY_COPY } from '../copy-cities';

export function famousStageText(stage: FamousTileView['stage'], copy: Pick<typeof CITY_COPY.famous, 'stageOuter' | 'stageKeeper' | 'stageUnknown'>): string {
  if (stage === null) {
    return copy.stageUnknown;
  }
  return stage === 'outer' ? copy.stageOuter : copy.stageKeeper;
}

export function famousHintText(stage: FamousTileView['stage'], copy: Pick<typeof CITY_COPY.famous, 'hintOuter' | 'hintKeeper' | 'hintUnknown'>): string {
  if (stage === null) {
    return copy.hintUnknown;
  }
  return stage === 'outer' ? copy.hintOuter : copy.hintKeeper;
}
