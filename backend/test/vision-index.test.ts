// 空间网格桶视野索引（AISLG-380）：createVisionIndex 与线性扫描 inAnyVision 的边界与全量等价性单测。无需数据库。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createVisionIndex, inAnyVision, type VisionSource } from '../common/src/fog';

/** 确定性伪随机数（LCG），确保每次测试可复现 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertEquivalent(sources: readonly VisionSource[], points: ReadonlyArray<[number, number]>, label: string): void {
  const index = createVisionIndex(sources);
  for (const [x, y] of points) {
    const expected = inAnyVision(sources, x, y);
    const actual = index.has(x, y);
    assert.equal(actual, expected, `${label}: (${x}, ${y}) expected=${expected} actual=${actual}`);
  }
}

describe('createVisionIndex 与 inAnyVision 等价性', () => {
  test('空视野源与小规模视野源（线性快路径）', () => {
    const points: Array<[number, number]> = [
      [0, 0],
      [15, 15],
      [16, 16],
      [500, 500],
      [999, 999],
      [-1, -1],
      [1000, 1000],
    ];
    assertEquivalent([], points, '空数组');
    const small: VisionSource[] = [
      { x: 0, y: 0, radius: 0 },
      { x: 16, y: 16, radius: 3 },
      { x: 999, y: 999, radius: 12 },
    ];
    assertEquivalent(small, points, '3 个源');
  });

  test('地图四角、桶边界（15/16/1023/1024）与半径 0~12 全边界覆盖', () => {
    const sources: VisionSource[] = [];
    for (let r = 0; r <= 12; r += 1) {
      sources.push({ x: 0, y: 0, radius: r });
      sources.push({ x: 999, y: 0, radius: r });
      sources.push({ x: 0, y: 999, radius: r });
      sources.push({ x: 999, y: 999, radius: r });
      sources.push({ x: 15, y: 16, radius: r });
      sources.push({ x: 16, y: 15, radius: r });
      sources.push({ x: 1023, y: 1023, radius: r });
    }
    const coords = new Set<string>();
    const xs = [-13, -12, -1, 0, 1, 11, 12, 13, 14, 15, 16, 17, 27, 28, 29, 986, 987, 998, 999, 1000, 1011, 1012, 1022, 1023, 1024, 1035, 1036];
    const points: Array<[number, number]> = [];
    for (const x of xs) {
      for (const y of xs) {
        const key = `${x},${y}`;
        if (!coords.has(key)) {
          coords.add(key);
          points.push([x, y]);
        }
      }
    }
    assertEquivalent(sources, points, '四角与边界');
  });

  test('重叠视野源、大半径、负坐标与非有限值兜底', () => {
    const sources: VisionSource[] = [
      { x: 500, y: 500, radius: 0 },
      { x: 500, y: 500, radius: 3 },
      { x: 500, y: 500, radius: 12 },
      { x: 502, y: 498, radius: 5 },
      { x: 200, y: 200, radius: 25 },
      { x: -50, y: -50, radius: 10 },
      { x: 1500, y: 1500, radius: 8 },
      { x: 100, y: 100, radius: -1 },
      { x: 300, y: 300, radius: 3 },
      { x: 301, y: 301, radius: 3 },
      { x: 700, y: 700, radius: Number.NaN },
    ];
    const points: Array<[number, number]> = [
      [500, 500], [488, 488], [512, 512], [513, 500], [500, 513],
      [175, 175], [225, 225], [226, 200],
      [-60, -40], [-39, -50], [1492, 1508], [1509, 1500],
      [100, 100], [300, 300], [304, 304], [305, 304], [700, 700],
      [Number.NaN, 500], [500, Number.NaN], [Number.POSITIVE_INFINITY, 0],
    ];
    assertEquivalent(sources, points, '重叠与异常边界');
    const withInfinity: VisionSource[] = [
      ...sources,
      { x: 500, y: 500, radius: Number.POSITIVE_INFINITY },
    ];
    assertEquivalent(withInfinity, [[0, 0], [999, 999], [Number.NaN, 0]], '无穷半径');
  });

  test('1,000 个随机视野源 + 邻域/全图 6,000 个采样点 100% 一致', () => {
    const rand = mulberry32(3802026);
    const radii = [0, 3, 5, 6, 7, 8, 10, 12];
    const sources: VisionSource[] = [];
    for (let i = 0; i < 1000; i += 1) {
      sources.push({
        x: Math.floor(rand() * 1000),
        y: Math.floor(rand() * 1000),
        radius: radii[Math.floor(rand() * radii.length)],
      });
    }
    const points: Array<[number, number]> = [];
    // 2,000 个全图随机点
    for (let i = 0; i < 2000; i += 1) {
      points.push([Math.floor(rand() * 1000), Math.floor(rand() * 1000)]);
    }
    // 围绕每个源的边缘点（半径与半径+1）采样 4,000 个点
    for (let i = 0; i < sources.length; i += 1) {
      const s = sources[i];
      points.push([s.x + s.radius, s.y + s.radius]);
      points.push([s.x + s.radius + 1, s.y]);
      points.push([s.x - s.radius, s.y - s.radius]);
      points.push([s.x, s.y - s.radius - 1]);
    }
    assertEquivalent(sources, points, '1000源随机采样');
  });

  test('浮点坐标（非整数中心与半径）与 inAnyVision 一致', () => {
    const sources: VisionSource[] = [];
    for (let i = 0; i < 12; i += 1) {
      sources.push({ x: 15.9 + i * 0.1, y: 16.0 - i * 0.05, radius: 0.25 + (i % 4) * 0.5 });
    }
    const points: Array<[number, number]> = [];
    for (let x = 14; x <= 19; x += 1) {
      for (let y = 14; y <= 19; y += 1) {
        points.push([x, y]);
      }
    }
    assertEquivalent(sources, points, '浮点边界');
  });
});
