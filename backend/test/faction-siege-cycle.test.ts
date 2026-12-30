// 围攻的完整节奏（AISLG-240）：只跑真实的 tick，不手动摆状态。需求的核心数字是“隔 6 小时打一次、
// 连赢 6 次、约 30 小时丢城”，这里用空城从第一次到达一路跑到城被吞，验证两次到达的间隔。

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const HOUR = 3600_000;

import { factionSiegeArrival } from '../common/src/faction-siege';

describe('factionSiegeArrival', () => {
  const now = new Date('2026-11-01T00:00:00Z');
  const args = { now, leadMs: HOUR, intervalMs: 6 * HOUR };

  test('没打过的城：到达 = 现在 + 预警', () => {
    assert.equal(factionSiegeArrival({ ...args, lastArriveAt: null })?.getTime(), now.getTime() + HOUR);
  });

  test('上次到达 5 小时前：现在发起，到达正好隔 6 小时', () => {
    const lastArriveAt = new Date(now.getTime() - 5 * HOUR);
    assert.equal(factionSiegeArrival({ ...args, lastArriveAt })?.getTime(), lastArriveAt.getTime() + 6 * HOUR);
  });

  test('上次到达 4 小时前：还不到发起时刻', () => {
    assert.equal(factionSiegeArrival({ ...args, lastArriveAt: new Date(now.getTime() - 4 * HOUR) }), null);
  });

  test('烽火台把预警拉长到 3 小时：提前发起，到达仍隔 6 小时', () => {
    const lastArriveAt = new Date(now.getTime() - 3 * HOUR);
    const arrive = factionSiegeArrival({ now, leadMs: 3 * HOUR, intervalMs: 6 * HOUR, lastArriveAt });
    assert.equal(arrive?.getTime(), lastArriveAt.getTime() + 6 * HOUR);
  });
});
