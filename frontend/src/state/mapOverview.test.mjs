// AISLG-384：世界小地图总览的请求参数、展开 / 周期刷新策略，以及视野框 / 跨区域点击跳转几何换算。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MAP_OVERVIEW_REQUEST, OVERVIEW_REFETCH_MS, mapOverviewPolling } from './mapOverviewPolicy.ts';
import { MINIMAP_SIZE_PX, minimapPanTarget, minimapViewBoxStyle } from '../components/map/minimapGeometry.ts';

describe('世界小地图总览策略与几何换算', () => {
  test('小地图显式 includeNpc=false（省略普通 NPC），刷新间隔保持 30 秒', () => {
    assert.deepEqual(MAP_OVERVIEW_REQUEST, { includeNpc: false });
    assert.equal(OVERVIEW_REFETCH_MS, 30_000);
  });

  test('展开 / 收起 / 离线轮询决策：展开且在线才拉取，离线清空，收起停止', () => {
    assert.equal(mapOverviewPolling(true, true), 'poll');
    assert.equal(mapOverviewPolling(true, false), 'idle');
    assert.equal(mapOverviewPolling(false, true), 'clear');
    assert.equal(mapOverviewPolling(false, false), 'clear');
  });

  test('视野框按世界窗口比例缩放并限制最小 10px、贴边时不越出小地图', () => {
    const worldSize = 1000;
    assert.deepEqual(minimapViewBoxStyle({ x: 0, y: 0, w: 1000, h: 500 }, worldSize), {
      left: 0,
      top: 0,
      width: 160,
      height: 80,
    });
    // 世界窗口很小时至少 10px
    assert.deepEqual(minimapViewBoxStyle({ x: 0, y: 0, w: 10, h: 10 }, worldSize), {
      left: 0,
      top: 0,
      width: 10,
      height: 10,
    });
    // 视野贴近右下边缘：left / top 被钳制在 160 - width / height 内，不外溢
    const edge = minimapViewBoxStyle({ x: 980, y: 980, w: 100, h: 100 }, worldSize);
    assert.ok(Math.abs(edge.width - 16) < 1e-9);
    assert.ok(Math.abs(edge.height - 16) < 1e-9);
    assert.equal(edge.left, MINIMAP_SIZE_PX - edge.width);
    assert.equal(edge.top, MINIMAP_SIZE_PX - edge.height);
    // 视野部分超出右边界时也夹在小地图内
    const overflow = minimapViewBoxStyle({ x: 2000, y: 2000, w: 400, h: 400 }, worldSize);
    assert.equal(overflow.left, MINIMAP_SIZE_PX - overflow.width);
    assert.equal(overflow.top, MINIMAP_SIZE_PX - overflow.height);
  });

  test('点击小图任意区域跳转到对应世界位置，并让点击格落在当前视野中央', () => {
    const worldSize = 2000;
    const rect = 160;
    const win = { w: 200, h: 120 };
    // 小图右下区域的点击（120/160 = 0.75 → 世界坐标 1500）减去视野一半
    assert.deepEqual(minimapPanTarget(120, 120, rect, rect, worldSize, win), {
      x: 1400,
      y: 1440,
    });
    // 左上角跨区域点击（0,0）也按同一公式返回目标（负值由服务端钳制）
    assert.deepEqual(minimapPanTarget(0, 0, rect, rect, worldSize, win), {
      x: -100,
      y: -60,
    });
    // 画布中点对应世界中点附近
    assert.deepEqual(minimapPanTarget(80, 80, rect, rect, worldSize, win), {
      x: 900,
      y: 940,
    });
    // 无效尺寸不触发跳转
    assert.equal(minimapPanTarget(10, 10, 0, 160, worldSize, win), null);
    assert.equal(minimapPanTarget(10, 10, 160, 160, 0, win), null);
  });
});
