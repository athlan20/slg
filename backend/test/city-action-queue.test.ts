// 出征与侦察同城进程内排队单元测试（AISLG-353）：
// 验证 FIFO 串行、跨 key 并发、错误隔离与透传、自动清理、key 生成规则。

import test from 'node:test';
import assert from 'node:assert/strict';
import { KeyedSerialQueue, cityMarchQueueKey } from '../api/src/city-action-queue';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('cityMarchQueueKey：有 cityId 按城池隔离，否则按账号隔离', () => {
  assert.equal(cityMarchQueueKey('acc-1', 'city-9'), 'city:city-9');
  assert.equal(cityMarchQueueKey('acc-1', undefined), 'account:acc-1');
  assert.equal(cityMarchQueueKey('acc-1', null), 'account:acc-1');
  assert.equal(cityMarchQueueKey('acc-1', ''), 'account:acc-1');
});

test('KeyedSerialQueue：同 key 严格 FIFO 串行，执行完自动清理', async () => {
  const queue = new KeyedSerialQueue();
  const order: string[] = [];
  const gate1 = deferred();
  const gate2 = deferred();

  const p1 = queue.run('city:1', async () => {
    order.push('1:start');
    await gate1.promise;
    order.push('1:end');
    return 'r1';
  });
  const p2 = queue.run('city:1', async () => {
    order.push('2:start');
    await gate2.promise;
    order.push('2:end');
    return 'r2';
  });
  const p3 = queue.run('city:1', async () => {
    order.push('3:start');
    order.push('3:end');
    return 'r3';
  });

  await Promise.resolve();
  assert.deepEqual(order, ['1:start']);
  assert.equal(queue.size(), 1);

  gate1.resolve();
  assert.equal(await p1, 'r1');
  await Promise.resolve();
  assert.deepEqual(order, ['1:start', '1:end', '2:start']);
  assert.equal(queue.size(), 1);

  gate2.resolve();
  assert.deepEqual(await Promise.all([p2, p3]), ['r2', 'r3']);
  assert.deepEqual(order, ['1:start', '1:end', '2:start', '2:end', '3:start', '3:end']);
  assert.equal(queue.size(), 0);
});

test('KeyedSerialQueue：不同 key 完全并发互不阻塞', async () => {
  const queue = new KeyedSerialQueue();
  const started: string[] = [];
  const gateA = deferred();
  const gateB = deferred();

  const pA = queue.run('city:a', async () => {
    started.push('a');
    await gateA.promise;
  });
  const pB = queue.run('city:b', async () => {
    started.push('b');
    await gateB.promise;
  });

  await Promise.resolve();
  assert.deepEqual(started, ['a', 'b']);
  assert.equal(queue.size(), 2);

  gateB.resolve();
  await pB;
  assert.equal(queue.size(), 1);

  gateA.resolve();
  await pA;
  assert.equal(queue.size(), 0);
});

test('KeyedSerialQueue：中间任务抛错不阻塞后续任务且错误原样透传', async () => {
  const queue = new KeyedSerialQueue();
  const order: string[] = [];
  const boom = new Error('march failed');

  const p1 = queue.run('city:err', async () => {
    order.push('1');
    return 1;
  });
  const p2 = queue.run('city:err', async () => {
    order.push('2:throw');
    throw boom;
  });
  const p3 = queue.run('city:err', async () => {
    order.push('3');
    return 3;
  });

  assert.equal(await p1, 1);
  await assert.rejects(() => p2, (err) => err === boom);
  assert.equal(await p3, 3);
  assert.deepEqual(order, ['1', '2:throw', '3']);
  assert.equal(queue.size(), 0);
});
