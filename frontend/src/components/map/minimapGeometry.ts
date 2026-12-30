// 世界小地图的纯几何换算（AISLG-384 抽出便于单测）：视野框位置与点击跳转目标。
// 组件只负责 canvas 绘制与事件接线，跨区域点击换算和视野框越界钳制都在这里。

/** 小图边长（CSS 像素，世界为正方形） */
export const MINIMAP_SIZE_PX = 160;

export interface MinimapWindow {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 视野框的像素位置：最小 10px，并夹在小地图内（视野贴边时不外溢，否则会撑出画布容器的滚动高度） */
export function minimapViewBoxStyle(win: MinimapWindow, worldSize: number): { left: number; top: number; width: number; height: number } {
  const scale = MINIMAP_SIZE_PX / worldSize;
  const width = Math.min(MINIMAP_SIZE_PX, Math.max(10, win.w * scale));
  const height = Math.min(MINIMAP_SIZE_PX, Math.max(10, win.h * scale));
  const left = Math.min(Math.max(0, win.x * scale), MINIMAP_SIZE_PX - width);
  const top = Math.min(Math.max(0, win.y * scale), MINIMAP_SIZE_PX - height);
  return { left, top, width, height };
}

/** 点击小图上的局部像素坐标 → 主地图窗口左上角目标位置（让被点击的格子落在视野中央；越界由服务端钳制） */
export function minimapPanTarget(
  localX: number,
  localY: number,
  rectWidth: number,
  rectHeight: number,
  worldSize: number,
  win: Pick<MinimapWindow, 'w' | 'h'>,
): { x: number; y: number } | null {
  if (worldSize <= 0 || rectWidth <= 0 || rectHeight <= 0) {
    return null;
  }
  const tileX = (localX / rectWidth) * worldSize;
  const tileY = (localY / rectHeight) * worldSize;
  return { x: Math.floor(tileX - win.w / 2), y: Math.floor(tileY - win.h / 2) };
}
