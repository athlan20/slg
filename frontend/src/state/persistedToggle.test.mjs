// 地图图例 / 小地图展开状态本机记忆（AISLG-280）的单元测试：没记录回落屏宽默认、记录优先、
// 两个 key 互不影响、存储抛错时静默回落。Node 原生去除类型直接跑 .ts（见 package.json 的 test 脚本）；
// localStorage 用内存桩模拟。

import test from 'node:test';
import assert from 'node:assert/strict';
import { getStorageProvider, setStorageProvider } from '../storage.ts';
import { PERSISTED_TOGGLE_KEYS, readPersistedToggle, writePersistedToggle } from './persistedToggle.ts';

/** 内存版 StorageProvider 桩 */
function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
}

/** 每个用例结束后还原全局存储，避免串到其他测试 */
function withStorage(provider, fn) {
  const previous = getStorageProvider();
  setStorageProvider(provider);
  try {
    fn();
  } finally {
    setStorageProvider(previous);
  }
}

test('没有记录时回落缺省值（宽屏展开 true / 窄屏收起 false）', () => {
  withStorage(memoryStorage(), () => {
    assert.equal(readPersistedToggle(PERSISTED_TOGGLE_KEYS.worldMapLegend, true), true);
    assert.equal(readPersistedToggle(PERSISTED_TOGGLE_KEYS.worldMapLegend, false), false);
  });
});

test('写入后以记录为准，覆盖屏宽默认', () => {
  withStorage(memoryStorage(), () => {
    writePersistedToggle(PERSISTED_TOGGLE_KEYS.worldMinimap, false);
    assert.equal(readPersistedToggle(PERSISTED_TOGGLE_KEYS.worldMinimap, true), false);
    writePersistedToggle(PERSISTED_TOGGLE_KEYS.worldMinimap, true);
    assert.equal(readPersistedToggle(PERSISTED_TOGGLE_KEYS.worldMinimap, false), true);
  });
});

test('图例与小地图各用独立 key，互不影响', () => {
  assert.notEqual(PERSISTED_TOGGLE_KEYS.worldMapLegend, PERSISTED_TOGGLE_KEYS.worldMinimap);
  withStorage(memoryStorage(), () => {
    writePersistedToggle(PERSISTED_TOGGLE_KEYS.worldMapLegend, false);
    assert.equal(readPersistedToggle(PERSISTED_TOGGLE_KEYS.worldMinimap, true), true);
    assert.equal(readPersistedToggle(PERSISTED_TOGGLE_KEYS.worldMapLegend, true), false);
  });
});

test('存储读写抛错时静默，读取回落屏宽默认', () => {
  const throwing = {
    getItem: () => {
      throw new Error('storage disabled');
    },
    setItem: () => {
      throw new Error('quota exceeded');
    },
    removeItem: () => {},
  };
  withStorage(throwing, () => {
    assert.doesNotThrow(() => writePersistedToggle(PERSISTED_TOGGLE_KEYS.worldMapLegend, false));
    assert.equal(readPersistedToggle(PERSISTED_TOGGLE_KEYS.worldMapLegend, true), true);
    assert.equal(readPersistedToggle(PERSISTED_TOGGLE_KEYS.worldMapLegend, false), false);
  });
});
