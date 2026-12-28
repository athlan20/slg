// 数据库锁等待采样（AISLG-327）：只在有借出连接时查询、返回等待 Lock 的 pid、
// 失败回调 null 并限流日志、停止后不再采样、DIAG_LOG=0 不启动不查询。

import test from 'node:test';
import assert from 'node:assert/strict';
import { startLockWaitSampler } from '../api/src/lock-wait-sampler';
import { captureConsole, withEnv } from './diag-capture';

function make(options: { active?: number[]; fail?: boolean } = {}) {
  const clock = { now: 1_000_000 };
  let active = options.active ?? [101, 202];
  let fail = options.fail ?? false;
  const queries: number[][] = [];
  const samples: Array<{ waiting: number[] | null; dt: number }> = [];
  const sampler = startLockWaitSampler({
    name: 'test-lock',
    activePids: () => active,
    onSample: (waiting, dtMs) => samples.push({ waiting: waiting ? [...waiting] : null, dt: dtMs }),
    queryWaitingPids: async (pids) => {
      queries.push([...pids]);
      if (fail) {
        throw Object.assign(new Error('boom'), { code: '08006' });
      }
      return [101];
    },
    intervalMs: 200,
    clock: () => clock.now,
    startTimer: false,
  });
  return {
    sampler,
    clock,
    queries,
    samples,
    setActive: (pids: number[]) => {
      active = pids;
    },
    setFail: (value: boolean) => {
      fail = value;
    },
  };
}

test('有借出连接时按间隔查询并返回等待 pid；无借出连接跳过查询', async () => {
  const { sampler, clock, queries, samples, setActive } = make();
  clock.now += 200;
  await sampler.tick();
  assert.deepEqual(queries, [[101, 202]]);
  assert.deepEqual(samples, [{ waiting: [101], dt: 200 }]);

  setActive([]);
  clock.now += 200;
  await sampler.tick();
  assert.equal(queries.length, 1, '空闲时不查库');
  assert.equal(samples.length, 1);
  sampler.stop();
});

test('采样失败：回调 null（无法归因）、错误日志限流，下一轮可恢复', async () => {
  const { sampler, clock, samples, setFail } = make({ fail: true });
  clock.now += 200;
  const lines = await captureConsole(async () => {
    await sampler.tick();
  });
  assert.deepEqual(samples, [{ waiting: null, dt: 200 }]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[lock-wait\] sample-failed name=test-lock code=08006 msg="boom"$/);

  setFail(false);
  clock.now += 200;
  await captureConsole(async () => {
    await sampler.tick();
  });
  assert.deepEqual(samples[1], { waiting: [101], dt: 200 });
  sampler.stop();
});

test('stop 后不再查询；tick 不重复并发执行', async () => {
  const { sampler, clock, queries } = make();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  const slowQueries: number[][] = [];
  const slow = startLockWaitSampler({
    name: 'test-lock-busy',
    activePids: () => [1],
    onSample: () => undefined,
    queryWaitingPids: async (pids) => {
      slowQueries.push([...pids]);
      if (first) {
        first = false;
        await gate;
      }
      return [];
    },
    clock: () => clock.now,
    startTimer: false,
  });
  clock.now += 100;
  const running = slow.tick();
  clock.now += 100;
  await slow.tick(); // 上一轮未结束：跳过
  release();
  await running;
  assert.equal(slowQueries.length, 1);
  slow.stop();
  clock.now += 100;
  await slow.tick();
  assert.equal(slowQueries.length, 1);

  sampler.stop();
  clock.now += 200;
  await sampler.tick();
  assert.equal(queries.length, 0);
});

test('DIAG_LOG=0：不启动采样，不查询', async () => {
  await withEnv({ DIAG_LOG: '0' }, async () => {
    let queries = 0;
    const sampler = startLockWaitSampler({
      name: 'test-lock-off',
      activePids: () => [1],
      onSample: () => undefined,
      queryWaitingPids: async () => {
        queries += 1;
        return [];
      },
      startTimer: false,
    });
    await sampler.tick();
    sampler.stop();
    assert.equal(queries, 0);
  });
});

test('AISLG-367 连续采样返回固定等待锁路径，非白名单表名归 other', async () => {
  const clock = { now: 2_000_000 };
  const samples: Array<{ waiting: number[] | null; dt: number; paths: Array<[number, string]> | null }> = [];
  const sampler = startLockWaitSampler({
    name: 'test-lock-path',
    activePids: () => [101, 202, 303],
    onSample: (waiting, dtMs, paths) => samples.push({
      waiting: waiting ? [...waiting] : null,
      dt: dtMs,
      paths: paths ? [...paths.entries()] : null,
    }),
    queryWaitingLocks: async () => [
      { pid: 101, locktype: 'relation', relation: 'accounts' },
      { pid: 202, locktype: 'relation', relation: 'private_player_table' },
      { pid: 303, locktype: 'transactionid', relation: null },
    ],
    intervalMs: 200,
    clock: () => clock.now,
    startTimer: false,
  });
  clock.now += 200;
  await sampler.tick();
  assert.deepEqual(samples, [{
    waiting: [101, 202, 303],
    dt: 200,
    paths: [[101, 'relation_accounts'], [202, 'relation_other'], [303, 'transaction']],
  }]);
  sampler.stop();
});
