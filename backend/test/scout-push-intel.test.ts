import test from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { Op } from '../common/src/protocol';
import type { ConnectionRegistry } from '../api/src/connections';
import { CompletionNotifier } from '../api/src/notify';

function makeMarchRow(overrides: Record<string, unknown> = {}) {
  const now = new Date('2026-12-15T01:14:20.925Z');
  return {
    id: 'march-1',
    account_id: 'acc-1',
    from_city_id: 'city-1',
    x: 630,
    y: 867,
    troops: { scout: 1 },
    purpose: 'scout',
    status: 'arrived',
    initiator: 'agent',
    started_at: new Date('2026-12-15T01:13:15.831Z'),
    arrive_at: new Date('2026-12-15T01:14:20.831Z'),
    resolved_at: now,
    target_id: null,
    cargo: null,
    ambush_at: null,
    hero_id: null,
    stratagem_used: false,
    ...overrides,
  };
}

test('AISLG-321: 侦察行军到达推送 PUSH_MARCH_STATE 附带 intel 快照', async () => {
  const broadcasts: Array<{ accountId: string; frame: Record<string, unknown> }> = [];
  const scoutedAt = new Date('2026-12-15T01:14:20.925Z');
  const fakePool = {
    async query(sql: string) {
      if (sql.includes('FROM marches WHERE id = $1')) {
        return { rowCount: 1, rows: [makeMarchRow()] };
      }
      if (sql.includes('FROM scout_intel')) {
        return {
          rowCount: 1,
          rows: [{
            detail: {
              x: 630,
              y: 867,
              kind: 'wilderness',
              terrain: 'lake',
              level: 10,
              owner: { username: 'ld_2es1cn', cityName: '分城(731,767)' },
              garrison: { porter: 182, militia: 1 },
              detail: 'exact',
              garrisonTotal: { min: 183, max: 183 },
              wallDefensePercent: 0,
              npcStock: null,
            },
            scouted_at: scoutedAt,
          }],
        };
      }
      return { rowCount: 0, rows: [] };
    },
  } as unknown as pg.Pool;

  const fakeRegistry = {
    broadcast(accountId: string, frame: Record<string, unknown>) {
      broadcasts.push({ accountId, frame });
    },
  } as unknown as ConnectionRegistry;

  const notifier = new CompletionNotifier(fakePool, fakeRegistry);
  await (notifier as unknown as { pushResolvedMarch: (a: string, m: string) => Promise<void> }).pushResolvedMarch('acc-1', 'march-1');

  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].accountId, 'acc-1');
  assert.equal(broadcasts[0].frame.op, Op.PUSH_MARCH_STATE);
  const data = broadcasts[0].frame.data as Record<string, unknown>;
  assert.equal(data.reason, 'march_arrived');
  const intel = data.intel as Record<string, unknown>;
  assert.ok(intel, '应附带 intel');
  assert.equal(intel.x, 630);
  assert.equal(intel.y, 867);
  assert.equal(intel.scoutedAt, scoutedAt.toISOString());
});

test('AISLG-321: 非侦察行军或返程行军推送不查 scout_intel 且不附带 intel', async () => {
  let scoutQueried = false;
  const broadcasts: Array<Record<string, unknown>> = [];
  const fakePool = {
    async query(sql: string) {
      if (sql.includes('FROM scout_intel')) {
        scoutQueried = true;
      }
      if (sql.includes('FROM marches WHERE id = $1')) {
        return { rowCount: 1, rows: [makeMarchRow({ id: 'march-2', purpose: 'plunder', status: 'arrived' })] };
      }
      return { rowCount: 0, rows: [] };
    },
  } as unknown as pg.Pool;

  const fakeRegistry = {
    broadcast(_accountId: string, frame: Record<string, unknown>) {
      broadcasts.push(frame);
    },
  } as unknown as ConnectionRegistry;

  const notifier = new CompletionNotifier(fakePool, fakeRegistry);
  await (notifier as unknown as { pushResolvedMarch: (a: string, m: string) => Promise<void> }).pushResolvedMarch('acc-1', 'march-2');

  assert.equal(scoutQueried, false);
  assert.equal(broadcasts.length, 1);
  const data = broadcasts[0].data as Record<string, unknown>;
  assert.equal('intel' in data, false);
});
