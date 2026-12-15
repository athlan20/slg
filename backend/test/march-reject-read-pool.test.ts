import test from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { Op } from '../common/src/protocol';
import type { ConnInfo, ConnectionRegistry } from '../api/src/connections';
import type { HandlerContext } from '../api/src/handlers';
import { handleGetMovingTargets } from '../api/src/handlers-moving';
import { handleGetServerBroadcasts } from '../api/src/handlers-server';
import { handleGetYellowTurban } from '../api/src/handlers-yt';
import { marchTargetRejectNeedsCityState } from '../api/src/handlers-world';

function makeFakePool(onQuery: () => void): pg.Pool {
  return {
    async query() {
      onQuery();
      return { rowCount: 0, rows: [] };
    },
    async connect() {
      onQuery();
      return {
        async query() {
          return { rowCount: 0, rows: [] };
        },
        release() {},
      };
    },
  } as unknown as pg.Pool;
}

test('AISLG-323: GET_MOVING_TARGETS / GET_SERVER_BROADCASTS / GET_YELLOW_TURBAN 走独立只读池，不碰写池', async () => {
  let writeHits = 0;
  let readHits = 0;
  const sent: unknown[] = [];
  const ctx = {
    pool: makeFakePool(() => {
      writeHits += 1;
    }),
    readPool: makeFakePool(() => {
      readHits += 1;
    }),
    registry: {
      send(_conn: ConnInfo, frame: unknown) {
        sent.push(frame);
      },
    } as unknown as ConnectionRegistry,
  } as unknown as HandlerContext;
  const conn = { accountId: 'acc-1', role: 'agent' } as ConnInfo;

  await handleGetMovingTargets(ctx, conn, Op.GET_MOVING_TARGETS, 1);
  await handleGetServerBroadcasts(ctx, conn, Op.GET_SERVER_BROADCASTS, 2, { limit: 10 });
  await handleGetYellowTurban(ctx, conn, Op.GET_YELLOW_TURBAN, 3);

  assert.equal(writeHits, 0, '纯只读查询不应占用写池');
  assert.ok(readHits >= 3, '应使用独立只读池');
  assert.equal(sent.length, 3);
});

test('AISLG-323: marchTargetRejectNeedsCityState 仅对本城限制类拒绝返回 true，冷却/保护/不可攻返回 false', () => {
  for (const skip of [
    undefined,
    'PLUNDER_COOLDOWN',
    'TARGET_NOT_ATTACKABLE',
    'TASK_INVALID_FOR_TARGET',
    'TILE_PROTECTED',
    'NEWBIE_PROTECTED',
    'TARGET_IN_TRUCE',
    'SELF_TRUCE_ACTIVE',
    'FAMOUS_BANNED',
    'OUTER_NOT_CLEARED',
    'MOVING_TARGET_GONE',
    'ALLY_NOT_ATTACKABLE',
    'FACTION_LAIR_TARGET',
    'NPC_CITY_NOT_OCCUPIABLE',
    'WILD_HERO_UNOCCUPIABLE',
    'DISCARD_COOLDOWN',
    'LUOYANG_CLOSED',
  ]) {
    assert.equal(marchTargetRejectNeedsCityState(skip), false, `${String(skip)} 不应触发二次 loadCityState`);
  }
  for (const need of [
    'TERRITORY_LIMIT',
    'GOVERNMENT_TOO_LOW',
    'BRANCH_LIMIT',
    'TARGET_LEVEL_TOO_HIGH',
    'FAMOUS_LIMIT',
  ]) {
    assert.equal(marchTargetRejectNeedsCityState(need), true, `${need} 应附带最新城池快照`);
  }
});
