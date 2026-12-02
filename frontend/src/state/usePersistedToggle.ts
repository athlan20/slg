// 可本机记忆的展开 / 收起状态 hook（AISLG-280）：初值优先取本机记录，没有记录用屏宽默认；
// 玩家每次手动切换都写回本机，刷新后按上次选择恢复。读写细节见 persistedToggle.ts。

import { useCallback, useState } from 'react';
import { readPersistedToggle, writePersistedToggle } from './persistedToggle.ts';

/** 宽屏阈值（px）：不小于它默认展开，窄屏默认收起（不遮地图） */
export const WIDE_SCREEN_MIN_PX = 1024;

/** 屏宽默认：宽屏展开、窄屏收起 */
export function defaultOpenForScreen(): boolean {
  return window.innerWidth >= WIDE_SCREEN_MIN_PX;
}

export function usePersistedToggle(key: string, defaultOpen: boolean): [boolean, (open: boolean) => void] {
  const [open, setOpenState] = useState(() => readPersistedToggle(key, defaultOpen));
  const setOpen = useCallback(
    (next: boolean) => {
      setOpenState(next);
      writePersistedToggle(key, next);
    },
    [key],
  );
  return [open, setOpen];
}
