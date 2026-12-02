// 本机记忆的展开 / 收起开关（AISLG-280：世界地图图例、世界小地图）。读写走 appStorage，微应用版对接内存缓存，
// 与 mapZoom 同一入口。只存 '1' / '0'；无记录或读写失败（隐私模式等）一律回落调用方给的缺省值。纯函数，不依赖 React。

import { appStorage } from '../storage.ts';

/** 两个开关各用一个独立 key，互不影响；微应用的预加载列表（mapp/constants.ts）也引用这里，避免两处漂移 */
export const PERSISTED_TOGGLE_KEYS = {
  worldMapLegend: 'slg.worldMapLegendOpen',
  worldMinimap: 'slg.worldMinimapOpen',
} as const;

/** 读本机记忆的开关状态；无记录或读取失败回落 fallback（屏宽默认） */
export function readPersistedToggle(key: string, fallback: boolean): boolean {
  try {
    const raw = appStorage.getItem(key);
    if (raw === '1') {
      return true;
    }
    if (raw === '0') {
      return false;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

/** 记下玩家手动选择的开关状态；写入失败不影响开关本身 */
export function writePersistedToggle(key: string, open: boolean): void {
  try {
    appStorage.setItem(key, open ? '1' : '0');
  } catch {
    // 隐私模式等存储不可用时静默忽略
  }
}
