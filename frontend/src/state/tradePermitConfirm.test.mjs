import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTradePermitConfirmState } from './tradePermitConfirm.ts';

test('buildTradePermitConfirmState: 可使用、已生效不可叠加、赛季已结束、无赛季、库存为 0', () => {
  const now = Date.parse('2026-12-25T00:00:00.000Z');
  const futureSeason = '2027-01-20T00:00:00.000Z';

  const ok = buildTradePermitConfirmState({
    endsAt: futureSeason,
    now,
    tradePermitUntil: null,
    busy: false,
    owned: 1,
  });
  assert.equal(ok.canConfirm, true);
  assert.equal(ok.alreadyActive, false);
  assert.equal(ok.seasonActive, true);

  const active = buildTradePermitConfirmState({
    endsAt: futureSeason,
    now,
    tradePermitUntil: futureSeason,
    busy: false,
    owned: 2,
  });
  assert.equal(active.alreadyActive, true);
  assert.equal(active.canConfirm, false);

  const ended = buildTradePermitConfirmState({
    endsAt: '2026-12-24T00:00:00.000Z',
    now,
    tradePermitUntil: null,
    busy: false,
    owned: 1,
  });
  assert.equal(ended.seasonActive, false);
  assert.equal(ended.canConfirm, false);

  const noSeason = buildTradePermitConfirmState({
    endsAt: null,
    now,
    tradePermitUntil: null,
    busy: false,
    owned: 1,
  });
  assert.equal(noSeason.hasSeason, false);
  assert.equal(noSeason.canConfirm, false);

  const noneOwned = buildTradePermitConfirmState({
    endsAt: futureSeason,
    now,
    tradePermitUntil: null,
    busy: false,
    owned: 0,
  });
  assert.equal(noneOwned.canConfirm, false);
});
