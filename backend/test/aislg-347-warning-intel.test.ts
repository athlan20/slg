// AISLG-347 回归单测：
// 1. parseBattleReportFilter 与 listBattleReports 按 category / kinds 过滤；
// 2. listEvents 按 excludeInitiator 排除且保留系统事件（initiator IS DISTINCT FROM）；
// 3. handleGetBattleReports / handleGetEvents 参数校验（非法取值返回 INVALID_PARAMS）；
// 4. insertAttackWarning 在详情/推送中补带 targetCityId 与 targetCityName。

import test from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import type { WebSocket } from 'ws';
import { Op, EventType, type ResponseFrame } from '../common/src/protocol';
import { listBattleReports, parseBattleReportFilter } from '../common/src/battle-db';
import { listEvents } from '../common/src/events';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { insertAttackWarning } from '../api/src/pvp';
import type { MarchRow } from '../api/src/views';

function makeAuthedConn(): { registry: ConnectionRegistry; conn: ConnInfo; sent: ResponseFrame[] } {
  const sent: ResponseFrame[] = [];
  const socket = { readyState: 1, OPEN: 1, send: (raw: string) => sent.push(JSON.parse(raw)) } as unknown as WebSocket;
  const registry = new ConnectionRegistry();
  const conn: ConnInfo = {
    socket,
    ip: null,
    host: null,
    accountId: '00000000-0000-4000-8000-000000000001',
    username: 'u1',
    role: 'player',
    sessionId: 's1',
    connectedAt: new Date(),
  };
  registry.add(conn);
  return { registry, conn, sent };
}

test('parseBattleReportFilter 支持 all / pvp / city / kinds 与交集，并拒绝非法参数', () => {
  assert.deepEqual(parseBattleReportFilter(undefined), { ok: true, kinds: undefined });
  assert.deepEqual(parseBattleReportFilter({ category: 'all' }), { ok: true, kinds: undefined });
  assert.deepEqual(parseBattleReportFilter({ category: 'pvp' }), {
    ok: true,
    kinds: ['pvp_raid', 'pvp_conquest', 'pvp_wilderness'],
  });
  assert.deepEqual(parseBattleReportFilter({ category: 'city' }), {
    ok: true,
    kinds: ['pvp_raid', 'pvp_conquest', 'city_raid'],
  });
  assert.deepEqual(parseBattleReportFilter({ kinds: ['pvp_conquest', 'pvp_conquest', 'battlefield'] }), {
    ok: true,
    kinds: ['pvp_conquest', 'battlefield'],
  });
  assert.deepEqual(parseBattleReportFilter({ category: 'pvp', kinds: ['pvp_conquest', 'wilderness'] }), {
    ok: true,
    kinds: ['pvp_conquest'],
  });
  assert.deepEqual(parseBattleReportFilter({ category: 'bogus' }), { ok: false });
  assert.deepEqual(parseBattleReportFilter({ kinds: [] }), { ok: false });
  assert.deepEqual(parseBattleReportFilter({ kinds: ['not_a_kind'] }), { ok: false });
  assert.deepEqual(parseBattleReportFilter({ kinds: 'pvp_raid' }), { ok: false });
});

test('listBattleReports 传入 kinds 时走 ANY($N::text[])，空数组直接返回空列表', async () => {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [] };
    },
  } as unknown as pg.Pool;

  await listBattleReports(pool, 'acc-1', { limit: 20, beforeId: 99, kinds: ['pvp_raid', 'pvp_conquest'] });
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /kind = ANY\(\$3::text\[\]\)/);
  assert.deepEqual(calls[0].params, ['acc-1', 99, ['pvp_raid', 'pvp_conquest'], 20]);

  const empty = await listBattleReports(pool, 'acc-1', { limit: 20, kinds: [] });
  assert.deepEqual(empty, []);
  assert.equal(calls.length, 1);
});

test('listEvents 传入 excludeInitiator 时使用 IS DISTINCT FROM 以保留系统事件', async () => {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [] };
    },
  } as unknown as pg.Pool;

  await listEvents(pool, 'acc-1', { limit: 20, beforeId: 500, excludeInitiator: 'agent' });
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /initiator IS DISTINCT FROM \$2/);
  assert.deepEqual(calls[0].params, ['acc-1', 'agent', 500, 20]);
});

test('handleMessage 对 GET_BATTLE_REPORTS / GET_EVENTS 的非法过滤参数返回 INVALID_PARAMS', async () => {
  const { registry, conn, sent } = makeAuthedConn();
  const pool = {
    query: async () => ({ rowCount: 0, rows: [] }),
  } as unknown as HandlerContext['pool'];
  const ctx: HandlerContext = { pool, registry, passwordDisabledHosts: new Set() };

  await handleMessage(ctx, conn, JSON.stringify({ op: Op.GET_BATTLE_REPORTS, seq: 1, data: { category: 'invalid' } }));
  await handleMessage(ctx, conn, JSON.stringify({ op: Op.GET_BATTLE_REPORTS, seq: 2, data: { kinds: [] } }));
  await handleMessage(ctx, conn, JSON.stringify({ op: Op.GET_EVENTS, seq: 3, data: { excludeInitiator: 'system' } }));

  assert.equal(sent.length, 3);
  for (const frame of sent) {
    assert.equal(frame.ok, false);
    assert.equal(frame.error?.code, 'INVALID_PARAMS');
  }
});

test('insertAttackWarning 在 event detail 与返回载荷中补带 targetCityId 与 targetCityName', async () => {
  const inserted: Array<{ type: string; detail: Record<string, unknown> }> = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO events')) {
        inserted.push({
          type: String(params?.[3]),
          detail: JSON.parse(String(params?.[5])) as Record<string, unknown>,
        });
        return { rows: [{ id: 1 }] };
      }
      if (sql.includes('city_buildings')) {
        return { rowCount: 1, rows: [{ kind: 'beacon', level: 2 }] };
      }
      return { rowCount: 0, rows: [] };
    },
  } as unknown as pg.PoolClient;

  const march = {
    id: 'march-1',
    account_id: 'attacker-acc',
    arrive_at: new Date('2026-12-23T02:00:00.000Z'),
  } as unknown as MarchRow;

  const detail = await insertAttackWarning(
    client,
    march,
    { militia: 10 },
    {
      accountId: 'defender-acc',
      cityId: '92e23fda-0be3-47c3-8b6e-887e49954904',
      cityName: '姑臧',
      x: 50,
      y: 216,
      kind: 'city',
      terrain: null,
      level: 0,
    },
    { username: 'Cuteboss', cityId: 'atk-city', cityName: '许昌' },
  );

  assert.equal(detail.targetCityId, '92e23fda-0be3-47c3-8b6e-887e49954904');
  assert.equal(detail.targetCityName, '姑臧');
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].type, EventType.PLAYER_ATTACK_WARNING);
  assert.equal(inserted[0].detail.targetCityId, '92e23fda-0be3-47c3-8b6e-887e49954904');
  assert.equal(inserted[0].detail.targetCityName, '姑臧');
});
