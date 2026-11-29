// 访问统计（AISLG-278）的单元测试：追踪函数在 umami 未加载 / 抛错时静默，
// 以及「本机按账号只记一次」的 localStorage 行为。Node 原生去除类型直接跑 .ts
// （见 package.json 的 test 脚本 src/state/*.test.mjs）；localStorage 用内存桩模拟。

import test from 'node:test';
import assert from 'node:assert/strict';
import { setStorageProvider } from '../storage.ts';
import { analyticsOnceKey, track, trackOncePerAccount, trackPageView } from '../analytics.ts';

/** 内存版 StorageProvider 桩 */
function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    /** 测试用：已写入的键 */
    keys: () => [...data.keys()],
  };
}

/** 记录 umami.track 的调用 */
function fakeUmami() {
  const calls = [];
  return {
    calls,
    api: {
      track: (nameOrResolver, data) => {
        if (typeof nameOrResolver === 'function') {
          calls.push(nameOrResolver({ url: '/', title: 'SLG' }));
          return;
        }
        calls.push(data === undefined ? [nameOrResolver] : [nameOrResolver, data]);
      },
    },
  };
}

test('track：umami 未加载 / 未加载完 / 抛错时都不报错', () => {
  delete globalThis.window;
  assert.doesNotThrow(() => track('login_click', { method: 'password' }), '无 window');
  globalThis.window = {};
  assert.doesNotThrow(() => track('login_ok'), 'window.umami 不存在');
  globalThis.window = { umami: {} };
  assert.doesNotThrow(() => track('signup_ok'), 'umami 没有 track');
  globalThis.window = {
    umami: {
      track: () => {
        throw new Error('blocked');
      },
    },
  };
  assert.doesNotThrow(() => track('redeem_ok'), '统计脚本抛错');
  assert.doesNotThrow(() => trackPageView('map'), '切页时脚本抛错');
  delete globalThis.window;
});

test('track：把事件名与数据原样交给 umami（数据键小写下划线）', () => {
  const umami = fakeUmami();
  globalThis.window = { umami: umami.api };
  track('login_click', { method: 'github' });
  track('topup_click', { pack: 'topup_199' });
  track('redeem_ok');
  assert.deepEqual(umami.calls, [
    ['login_click', { method: 'github' }],
    ['topup_click', { pack: 'topup_199' }],
    ['redeem_ok'],
  ]);
  delete globalThis.window;
});

test('trackPageView：函数式上报把 url 覆盖成 /#<page>', () => {
  const umami = fakeUmami();
  globalThis.window = { umami: umami.api };
  trackPageView('map');
  trackPageView('starTower');
  assert.deepEqual(umami.calls, [
    { url: '/#map', title: 'SLG' },
    { url: '/#starTower', title: 'SLG' },
  ]);
  delete globalThis.window;
});

test('trackOncePerAccount：同一账号只记一次，换账号可以再记一次', () => {
  const storage = memoryStorage();
  setStorageProvider(storage);
  const umami = fakeUmami();
  globalThis.window = { umami: umami.api };

  trackOncePerAccount('account-a', 'signup', 'signup_ok', { method: 'password' });
  trackOncePerAccount('account-a', 'signup', 'signup_ok', { method: 'password' });
  assert.equal(umami.calls.length, 1, '同一账号第二次不再上报');
  assert.deepEqual(umami.calls[0], ['signup_ok', { method: 'password' }]);
  assert.deepEqual(storage.keys(), [analyticsOnceKey('signup', 'account-a')], '只写存储键，不带账号信息到事件');

  trackOncePerAccount('account-b', 'signup', 'signup_ok', { method: 'github' });
  assert.equal(umami.calls.length, 2, '换账号是另一个名额');

  trackOncePerAccount(null, 'signup', 'signup_ok', { method: 'password' });
  assert.equal(umami.calls.length, 2, '没有账号 id 时不上报');

  delete globalThis.window;
});

test('trackOncePerAccount：统计未加载时不占用「只记一次」的名额', () => {
  const storage = memoryStorage();
  setStorageProvider(storage);
  delete globalThis.window;
  trackOncePerAccount('account-a', 'agent_connected', 'agent_connected');
  assert.deepEqual(storage.keys(), [], '没上报就不写键');

  const umami = fakeUmami();
  globalThis.window = { umami: umami.api };
  trackOncePerAccount('account-a', 'agent_connected', 'agent_connected');
  assert.equal(umami.calls.length, 1, '脚本可用后仍然能补记一次');
  delete globalThis.window;
});

test('trackOncePerAccount：存储读写抛错时静默，不上报也不崩溃', () => {
  setStorageProvider({
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
    removeItem: () => {
      throw new Error('denied');
    },
  });
  const umami = fakeUmami();
  globalThis.window = { umami: umami.api };
  assert.doesNotThrow(() => trackOncePerAccount('account-a', 'signup', 'signup_ok', { method: 'password' }));
  assert.equal(umami.calls.length, 0, '记不住就不冒重复上报的风险');
  delete globalThis.window;
});