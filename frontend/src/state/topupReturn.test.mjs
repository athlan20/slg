// 充值回跳解析（AISLG-278 起还要带回付款结果）：一次性消费、抹掉地址栏参数、result 取值。
// 每次用新的查询串导入，得到独立的模块实例（consumed 状态按实例保存），与 oauthReturn.test.mjs 同一做法。

import test from 'node:test';
import assert from 'node:assert/strict';

let instance = 0;

async function consume(url) {
  const calls = [];
  globalThis.window = { location: { href: url }, history: { replaceState: (...args) => calls.push(args) } };
  const { takeTopupReturn } = await import(`./topupReturn.ts?instance=${instance++}`);
  const result = takeTopupReturn();
  assert.equal(takeTopupReturn(), null, '回跳参数只消费一次');
  delete globalThis.window;
  return { result, calls };
}

test('?topup=return 默认算 success，并抹掉地址栏参数', async () => {
  const { result, calls } = await consume('https://example.org/?topup=return#overview');
  assert.deepEqual(result, { result: 'success' });
  assert.deepEqual(calls, [[null, '', '/#overview']]);
});

test('?result= 优先（success / cancel），其余查询串保留', async () => {
  assert.deepEqual((await consume('https://example.org/?foo=bar&topup=return&result=cancel')).result, { result: 'cancel' });
  assert.deepEqual((await consume('https://example.org/?topup=return&result=success')).result, { result: 'success' });
});

test('不认识的取值原样带回；没有 topup 参数不算回跳', async () => {
  assert.deepEqual((await consume('https://example.org/?topup=weird')).result, { result: 'weird' });
  assert.deepEqual(await consume('https://example.org/?foo=bar'), { result: null, calls: [] });
});