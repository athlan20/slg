import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WORKER_POOL_MAX,
  MAX_WORKER_POOL_MAX,
  MIN_WORKER_POOL_MAX,
  readWorkerPoolMax,
} from '../worker/src/pool-config';
import {
  HIGH_FREQ_EVENT_RETAIN_DAYS,
  MARCH_RETAIN_DAYS,
  readHighFreqEventRetainDays,
  readMarchRetainDays,
} from '../common/src/retention-db';

test('readWorkerPoolMax 默认 4，合法范围 1..10，非法值回退默认', () => {
  assert.equal(DEFAULT_WORKER_POOL_MAX, 4);
  assert.equal(readWorkerPoolMax({}), 4);
  assert.equal(readWorkerPoolMax({ WORKER_POOL_MAX: undefined }), 4);
  assert.equal(readWorkerPoolMax({ WORKER_POOL_MAX: '' }), 4);
  assert.equal(readWorkerPoolMax({ WORKER_POOL_MAX: String(MIN_WORKER_POOL_MAX) }), 1);
  assert.equal(readWorkerPoolMax({ WORKER_POOL_MAX: ' 6 ' }), 6);
  assert.equal(readWorkerPoolMax({ WORKER_POOL_MAX: String(MAX_WORKER_POOL_MAX) }), 10);

  for (const invalid of ['0', '-1', '11', '100', '2.5', 'abc', '4x']) {
    assert.equal(readWorkerPoolMax({ WORKER_POOL_MAX: invalid }), 4, `expected fallback for ${invalid}`);
  }
});

test('readMarchRetainDays 默认 7，合法范围 1..365，非法值回退默认', () => {
  assert.equal(MARCH_RETAIN_DAYS, 7);
  assert.equal(readMarchRetainDays({}), 7);
  assert.equal(readMarchRetainDays({ MARCH_RETAIN_DAYS: '1' }), 1);
  assert.equal(readMarchRetainDays({ MARCH_RETAIN_DAYS: ' 14 ' }), 14);
  assert.equal(readMarchRetainDays({ MARCH_RETAIN_DAYS: '365' }), 365);

  for (const invalid of ['0', '-5', '366', '7.5', 'week', '']) {
    assert.equal(readMarchRetainDays({ MARCH_RETAIN_DAYS: invalid }), 7, `expected fallback for ${invalid}`);
  }
});

test('readHighFreqEventRetainDays 默认 1，合法范围 1..365，非法值回退默认', () => {
  assert.equal(HIGH_FREQ_EVENT_RETAIN_DAYS, 1);
  assert.equal(readHighFreqEventRetainDays({}), 1);
  assert.equal(readHighFreqEventRetainDays({ EVENTS_HIGH_FREQ_RETAIN_DAYS: '1' }), 1);
  assert.equal(readHighFreqEventRetainDays({ EVENTS_HIGH_FREQ_RETAIN_DAYS: ' 3 ' }), 3);
  assert.equal(readHighFreqEventRetainDays({ EVENTS_HIGH_FREQ_RETAIN_DAYS: '365' }), 365);

  for (const invalid of ['0', '-1', '366', '1.5', 'day', '']) {
    assert.equal(
      readHighFreqEventRetainDays({ EVENTS_HIGH_FREQ_RETAIN_DAYS: invalid }),
      1,
      `expected fallback for ${invalid}`,
    );
  }
});
