// 地图窗口和离散点共用同一套地块、探索、侦察、遗迹查询。坐标始终通过参数传入。
import type { Coord } from './fog-db';

export type TileArea = [x: number, y: number, w: number, h: number] | [positions: readonly Coord[]];

export function tileFilter(area: TileArea, first: 1 | 2, alias: '' | 'wt.' = '') {
  const x = alias + 'x';
  const y = alias + 'y';
  if (area.length === 4) {
    const i = first;
    const sql = `${x} >= $${i} AND ${x} < $${i} + $${i + 2} AND ${y} >= $${i + 1} AND ${y} < $${i + 1} + $${i + 3}`;
    return { sql, values: area };
  }
  // 只匹配成对坐标，避免对两个轴做笛卡尔积或读取整个外接矩形。
  const values: number[] = [];
  const pairs = area[0].map(point => {
    const i = first + values.length;
    values.push(point.x, point.y);
    return `($${i}, $${i + 1})`;
  });
  return { sql: pairs.length ? `(${x}, ${y}) IN (${pairs.join(', ')})` : 'FALSE', values };
}
