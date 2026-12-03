// AISLG-287：北京日 → [0 点, 次日 0 点) 范围；与原 (created_at AT TIME ZONE 'Asia/Shanghai')::date 写法等价
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shanghaiDayRange } from '../common/src/quest';

// 与旧写法等价的归日（纯函数参考实现）：UTC 加 8 小时取日期
const oldDay = (iso: string) => new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 10);
const inRange = (iso: string, day: string) => {
  const { start, end } = shanghaiDayRange(day);
  const t = Date.parse(iso);
  return t >= Date.parse(start) && t < Date.parse(end);
};

test('范围边界为上海 0 点（UTC 前一日 16:00）', () => {
  assert.deepEqual(shanghaiDayRange('2026-12-02'), { start: '2026-12-01T16:00:00.000Z', end: '2026-12-02T16:00:00.000Z' });
});

test('跨上海零点：23:59 归当天，00:01 归次日，零点整归次日（左闭右开）', () => {
  const late = '2026-12-02T23:59:00+08:00';
  const early = '2026-12-03T00:01:00+08:00';
  const edge = '2026-12-03T00:00:00+08:00';
  assert.equal(inRange(late, '2026-12-02'), true);
  assert.equal(inRange(late, '2026-12-03'), false);
  assert.equal(inRange(early, '2026-12-03'), true);
  assert.equal(inRange(early, '2026-12-02'), false);
  assert.equal(inRange(edge, '2026-12-03'), true);
  assert.equal(inRange(edge, '2026-12-02'), false);
});

test('与旧写法逐点等价（每 7 分钟采样，跨月跨年）', () => {
  for (let t = Date.parse('2026-12-30T00:00:00Z'); t < Date.parse('2027-01-03T00:00:00Z'); t += 7 * 60000) {
    const iso = new Date(t).toISOString();
    const day = oldDay(iso);
    assert.equal(inRange(iso, day), true, iso);
  }
});

test('非法日期抛错', () => {
  assert.throws(() => shanghaiDayRange('2026-13-40'));
  assert.throws(() => shanghaiDayRange('bad'));
});
