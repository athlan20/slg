import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAdvisorConfirmState, computeSeasonRemain } from './advisorOrderConfirm.ts';

test('computeSeasonRemain: 正常倒计时拆分与补零', () => {
  const now = Date.parse('2026-12-22T00:00:00.000Z');
  const endsAt = '2026-12-25T05:09:07.000Z';
  const remain = computeSeasonRemain(endsAt, now);
  assert.deepEqual(remain, {
    expired: false,
    remainMs: (3 * 86_400 + 5 * 3600 + 9 * 60 + 7) * 1000,
    days: 3,
    hours: 5,
    minutes: 9,
    seconds: 7,
    clock: '05:09:07',
  });
});

test('computeSeasonRemain: 已结束与非法时间', () => {
  const now = Date.parse('2026-12-22T00:00:00.000Z');
  assert.equal(computeSeasonRemain('2026-12-22T00:00:00.000Z', now)?.expired, true);
  assert.equal(computeSeasonRemain('2026-12-21T23:59:59.000Z', now)?.clock, '00:00:00');
  assert.equal(computeSeasonRemain('not-a-date', now), null);
});

test('buildAdvisorConfirmState: 可使用、已满额、赛季已结束、过期后可重新叠加', () => {
  const now = Date.parse('2026-12-22T00:00:00.000Z');
  const futureSeason = '2027-01-17T04:01:30.671Z';
  const futureSlot = '2027-01-17T04:01:30.671Z';

  const ok = buildAdvisorConfirmState({
    endsAt: futureSeason,
    now,
    agentSlotUntil: null,
    agentSlotCount: 0,
    agentConnLimit: 3,
    busy: false,
    owned: 2,
  });
  assert.equal(ok.canConfirm, true);
  assert.equal(ok.maxed, false);
  assert.equal(ok.currentLimit, 3);
  assert.equal(ok.nextLimit, 4);

  const maxed = buildAdvisorConfirmState({
    endsAt: futureSeason,
    now,
    agentSlotUntil: futureSlot,
    agentSlotCount: 7,
    agentConnLimit: 10,
    busy: false,
    owned: 1,
  });
  assert.equal(maxed.maxed, true);
  assert.equal(maxed.nextLimit, null);
  assert.equal(maxed.canConfirm, false);

  const ended = buildAdvisorConfirmState({
    endsAt: '2026-12-21T00:00:00.000Z',
    now,
    agentSlotUntil: null,
    agentSlotCount: 0,
    agentConnLimit: 3,
    busy: false,
    owned: 1,
  });
  assert.equal(ended.seasonActive, false);
  assert.equal(ended.canConfirm, false);

  const missingSeason = buildAdvisorConfirmState({
    endsAt: null,
    now,
    agentSlotUntil: null,
    agentSlotCount: 0,
    agentConnLimit: 3,
    busy: false,
    owned: 1,
  });
  assert.equal(missingSeason.hasSeason, false);
  assert.equal(missingSeason.canConfirm, false);
});
