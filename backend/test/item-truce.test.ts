// 免战牌（AISLG-342，v158）单元测试：
// 覆盖核心纯规则、USE_ITEM(truce_card) 与 CANCEL_CITY_TRUCE 校验闭环、
// GET_ITEMS/推送字段、免费免战互斥、PvP 攻城与计谋门拦截、NPC/势力不受限及迷雾不泄露。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { WebSocket } from 'ws';
import { ITEM_DEFS, itemDef } from '../common/src/items';
import {
  ITEM_TRUCE_COOLDOWN_MS,
  ITEM_TRUCE_MS,
  cityItemTruce,
  loadItemTruce,
} from '../common/src/item-truce';
import { Op, type ResponseFrame } from '../common/src/protocol';
import { setTimeScaleCache } from '../common/src/time-scale';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { stratagemPvpGate } from '../api/src/stratagem-target';
import { resolveMarchTarget } from '../api/src/march-target';
import type { TileRow } from '../common/src/world-db';

const CITY_A = '11111111-1111-4111-8111-111111111111';
const CITY_B = '22222222-2222-4222-8222-222222222222';
const ACC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

test('免战牌配置与常量：50 礼金/元宝、堆叠 99、生效 6h、共享冷却 24h', () => {
  const def = itemDef('truce_card');
  assert.ok(def, 'ITEM_DEFS 应包含 truce_card');
  assert.equal(def.shopPrice, 50);
  assert.equal(def.ingotPrice, 50);
  assert.equal(def.stackMax, 99);
  assert.equal(ITEM_DEFS.filter((d) => d.id === 'truce_card').length, 1);
  assert.equal(ITEM_TRUCE_MS, 6 * 3600_000);
  assert.equal(ITEM_TRUCE_COOLDOWN_MS, 24 * 3600_000);
});

test('cityItemTruce 仅对挂牌城池返回截止时间', () => {
  const until = new Date('2026-10-03T18:00:00.000Z');
  const row = { item_truce_city_id: CITY_A, item_truce_until: until, item_truce_next_at: null };
  assert.equal(cityItemTruce(row, CITY_A), until);
  assert.equal(cityItemTruce(row, CITY_B), null);
});

test('loadItemTruce：城池失守时清空生效视图但保留共享冷却', async () => {
  const now = new Date('2026-10-03T12:00:00.000Z');
  const futureUntil = new Date('2026-10-03T18:00:00.000Z');
  const futureNext = new Date('2026-10-04T12:00:00.000Z');

  const lostPool = {
    query: async () => ({
      rowCount: 1,
      rows: [{ item_truce_city_id: null, item_truce_until: futureUntil, item_truce_next_at: futureNext, now }],
    }),
  } as unknown as Parameters<typeof loadItemTruce>[0];
  assert.deepEqual(await loadItemTruce(lostPool, ACC_A), {
    itemTruceCityId: null,
    itemTruceUntil: null,
    itemTruceNextAt: futureNext.toISOString(),
  });

  const ownedPool = {
    query: async () => ({
      rowCount: 1,
      rows: [{ item_truce_city_id: CITY_A, item_truce_until: futureUntil, item_truce_next_at: futureNext, now }],
    }),
  } as unknown as Parameters<typeof loadItemTruce>[0];
  assert.deepEqual(await loadItemTruce(ownedPool, ACC_A), {
    itemTruceCityId: CITY_A,
    itemTruceUntil: futureUntil.toISOString(),
    itemTruceNextAt: futureNext.toISOString(),
  });

  const expiredPool = {
    query: async () => ({
      rowCount: 1,
      rows: [{ item_truce_city_id: CITY_A, item_truce_until: new Date(now.getTime() - 1000), item_truce_next_at: new Date(now.getTime() - 1000), now }],
    }),
  } as unknown as Parameters<typeof loadItemTruce>[0];
  assert.deepEqual(await loadItemTruce(expiredPool, ACC_A), {
    itemTruceCityId: null,
    itemTruceUntil: null,
    itemTruceNextAt: null,
  });
});

interface MockState {
  now: Date;
  cityOwned: boolean;
  isMain: boolean;
  cityTruceUntil: Date | null;
  durability: number | null;
  selfTruceUntil: Date | null;
  itemTruceCityId: string | null;
  itemTruceUntil: Date | null;
  itemTruceNextAt: Date | null;
  itemCityOwned: boolean;
  incoming: boolean;
  count: number;
  paidCount: number;
}

function makeMockHarness(initial: Partial<MockState> = {}) {
  const state: MockState = {
    now: new Date('2026-10-03T12:00:00.000Z'),
    cityOwned: true,
    isMain: true,
    cityTruceUntil: null,
    durability: null,
    selfTruceUntil: null,
    itemTruceCityId: null,
    itemTruceUntil: null,
    itemTruceNextAt: null,
    itemCityOwned: false,
    incoming: false,
    count: 1,
    paidCount: 0,
    ...initial,
  };
  const sent: Array<ResponseFrame & { push?: boolean }> = [];
  const socket = { readyState: 1, OPEN: 1, send: (raw: string) => sent.push(JSON.parse(raw)) } as unknown as WebSocket;
  const registry = new ConnectionRegistry();
  const conn: ConnInfo = {
    socket,
    ip: null,
    host: null,
    accountId: ACC_A,
    username: 'playerA',
    role: 'player',
    sessionId: 's1',
    connectedAt: new Date(),
  };
  registry.add(conn);
  registry.bind(conn, ACC_A);

  const query = async (sql: string, params?: unknown[]) => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('SELECT c.id, c.x, c.y, c.truce_until')) {
      if (!state.cityOwned) {
        return { rowCount: 0, rows: [] };
      }
      return {
        rowCount: 1,
        rows: [{
          id: params?.[0] ?? CITY_A,
          x: 20,
          y: 20,
          is_main: state.isMain,
          truce_until: state.cityTruceUntil,
          durability: state.durability,
          durability_settled_at: state.now,
        }],
      };
    }
    if (sql.includes('FROM world_tiles WHERE x = $1 AND y = $2 FOR UPDATE')) {
      return { rowCount: 1, rows: [{ '?column?': 1 }] };
    }
    if (sql.includes('FROM user_items') && sql.includes('FOR UPDATE')) {
      return { rowCount: 1, rows: [{ count: state.count, paid_count: state.paidCount }] };
    }
    if (sql.includes('INSERT INTO user_items')) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('UPDATE user_items') && sql.includes('SET count = count -')) {
      const amount = Number(params?.[2] ?? 1);
      const free = state.count - state.paidCount;
      const takePaid = Math.max(0, amount - free);
      state.count -= amount;
      state.paidCount = Math.max(0, state.paidCount - takePaid);
      return { rowCount: 1, rows: [{ count: state.count, paid_count: state.paidCount }] };
    }
    if (sql.includes('INSERT INTO events')) {
      return { rowCount: 1, rows: [{ id: 1 }] };
    }
    if (sql.includes('FROM accounts') && sql.includes('FOR UPDATE') && sql.includes('item_truce_city_id')) {
      return {
        rowCount: 1,
        rows: [{
          item_truce_city_id: state.itemTruceCityId,
          item_truce_until: state.itemTruceUntil,
          item_truce_next_at: state.itemTruceNextAt,
          self_truce_until: state.selfTruceUntil,
          item_city_owned: state.itemCityOwned,
        }],
      };
    }
    if (sql.includes('SELECT self_truce_until, self_truce_used_at, item_truce_until')) {
      return {
        rowCount: 1,
        rows: [{
          self_truce_until: state.selfTruceUntil,
          self_truce_used_at: null,
          item_truce_until: state.itemTruceUntil,
          item_city_owned: state.itemCityOwned,
        }],
      };
    }
    if (sql.includes('SELECT clock_timestamp() AS now') || sql.includes('SELECT now() AS now')) {
      return { rowCount: 1, rows: [{ now: state.now }] };
    }
    if (sql.includes('FROM marches WHERE account_id <> $1')) {
      return { rowCount: state.incoming ? 1 : 0, rows: state.incoming ? [{ '?column?': 1 }] : [] };
    }
    if (sql.includes('FROM account_techs')) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('UPDATE accounts SET item_truce_city_id = NULL, item_truce_until = NULL')) {
      state.itemTruceCityId = null;
      state.itemTruceUntil = null;
      state.itemCityOwned = false;
      return { rowCount: 1, rows: [] };
    }
    if (sql.includes('UPDATE accounts SET item_truce_city_id = $2')) {
      state.itemTruceCityId = String(params?.[1]);
      state.itemTruceUntil = params?.[2] as Date;
      state.itemTruceNextAt = params?.[3] as Date;
      state.itemCityOwned = true;
      return { rowCount: 1, rows: [] };
    }
    // GET_ITEMS / pushItemsState reads
    if (sql.includes('FROM accounts a LEFT JOIN cities c ON c.id = a.item_truce_city_id')) {
      return {
        rowCount: 1,
        rows: [{
          item_truce_city_id: state.itemCityOwned ? state.itemTruceCityId : null,
          item_truce_until: state.itemTruceUntil,
          item_truce_next_at: state.itemTruceNextAt,
          now: state.now,
        }],
      };
    }
    if (sql.includes('SELECT item_id, count FROM user_items')) {
      return { rowCount: 1, rows: [{ item_id: 'truce_card', count: state.count }] };
    }
    if (sql.includes('SELECT item_id, paid_count FROM user_items')) {
      return { rowCount: 1, rows: [{ item_id: 'truce_card', paid_count: state.paidCount }] };
    }
    if (sql.includes('SELECT gift FROM accounts')) {
      return { rowCount: 1, rows: [{ gift: 100 }] };
    }
    if (sql.includes('SELECT ingot FROM accounts')) {
      return { rowCount: 1, rows: [{ ingot: 200 }] };
    }
    if (sql.includes('agent_slot_until') || sql.includes('server_config') || sql.includes('app_settings')) {
      return { rowCount: 0, rows: [] };
    }
    return { rowCount: 0, rows: [] };
  };

  const pool = {
    query,
    connect: async () => ({ query, release: () => undefined }),
  } as unknown as HandlerContext['pool'];

  const ctx = { pool, registry, passwordDisabledHosts: new Set<string>() };
  const send = async (op: number, data?: Record<string, unknown>) => {
    sent.length = 0;
    await handleMessage(ctx, conn, JSON.stringify({ op, seq: 1, data }));
    return sent;
  };
  return { state, send };
}

test('USE_ITEM(truce_card) 参数、互斥、冷却、来袭、城防、库存与成功闭环', async () => {
  setTimeScaleCache(1);

  // 1) 参数错误
  {
    const h = makeMockHarness();
    const [res] = await h.send(Op.USE_ITEM, { itemId: 'truce_card', cityId: 'bad' });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'INVALID_PARAMS');
  }
  // 2) 非本账号城池
  {
    const h = makeMockHarness({ cityOwned: false });
    const [res] = await h.send(Op.USE_ITEM, { itemId: 'truce_card', cityId: CITY_A });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'INVALID_PARAMS');
  }
  // 3) 已有被动免战
  {
    const until = new Date('2026-10-03T15:00:00.000Z');
    const h = makeMockHarness({ cityTruceUntil: until });
    const [res] = await h.send(Op.USE_ITEM, { itemId: 'truce_card', cityId: CITY_A });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'ITEM_TRUCE_ACTIVE');
    assert.equal((res.data as Record<string, unknown>).until, until.toISOString());
  }
  // 4) 失守城的残留 item_truce_until 不应拦截新开免战牌（冷却已过）
  {
    const h = makeMockHarness({
      itemTruceCityId: CITY_B,
      itemTruceUntil: new Date('2026-10-03T15:00:00.000Z'),
      itemCityOwned: false,
      itemTruceNextAt: null,
      count: 1,
    });
    const [res] = await h.send(Op.USE_ITEM, { itemId: 'truce_card', cityId: CITY_A });
    assert.equal(res.ok, true);
    assert.equal(h.state.itemTruceCityId, CITY_A);
  }
  // 5) 账号共享冷却中
  {
    const nextAt = new Date('2026-10-04T06:00:00.000Z');
    const h = makeMockHarness({ itemTruceNextAt: nextAt });
    const [res] = await h.send(Op.USE_ITEM, { itemId: 'truce_card', cityId: CITY_A });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'ITEM_TRUCE_COOLDOWN');
    assert.equal((res.data as Record<string, unknown>).nextAvailableAt, nextAt.toISOString());
  }
  // 6) 在途来袭拦截
  {
    const h = makeMockHarness({ incoming: true });
    const [res] = await h.send(Op.USE_ITEM, { itemId: 'truce_card', cityId: CITY_A });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'ITEM_TRUCE_INCOMING');
  }
  // 7) 分城城防未满拦截
  {
    const h = makeMockHarness({ isMain: false, durability: 65 });
    const [res] = await h.send(Op.USE_ITEM, { itemId: 'truce_card', cityId: CITY_A });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'ITEM_TRUCE_DURABILITY');
    assert.equal((res.data as Record<string, unknown>).durability, 65);
  }
  // 8) 道具不足
  {
    const h = makeMockHarness({ count: 0 });
    const [res] = await h.send(Op.USE_ITEM, { itemId: 'truce_card', cityId: CITY_A });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'INSUFFICIENT_ITEM');
  }
  // 9) 成功使用 + 推送含 itemTruce* 字段 + CANCEL_CITY_TRUCE 保留冷却
  {
    const h = makeMockHarness({ count: 2, paidCount: 1 });
    const frames = await h.send(Op.USE_ITEM, { itemId: 'truce_card', cityId: CITY_A });
    const res = frames.find((f) => f.op === Op.USE_ITEM)!;
    assert.ok(res, '应收到 USE_ITEM 响应');
    assert.equal(res.ok, true);
    const data = res.data as Record<string, unknown>;
    assert.equal(data.itemId, 'truce_card');
    assert.equal(data.cityId, CITY_A);
    assert.equal(data.count, 1);
    assert.equal(data.paidCount, 1);
    assert.equal(data.itemTruceUntil, new Date(h.state.now.getTime() + ITEM_TRUCE_MS).toISOString());
    assert.equal(data.itemTruceNextAt, new Date(h.state.now.getTime() + ITEM_TRUCE_COOLDOWN_MS).toISOString());

    const cityPush = frames.find((f) => f.op === Op.PUSH_CITY_STATE);
    assert.ok(cityPush, '应推送 PUSH_CITY_STATE');
    assert.equal((cityPush.data as Record<string, unknown>).reason, 'item_truce_changed');

    const itemsPush = frames.find((f) => f.op === Op.PUSH_ACCOUNT_STATE);
    assert.ok(itemsPush, '应推送 PUSH_ACCOUNT_STATE');
    assert.equal((itemsPush.data as Record<string, unknown>).itemTruceCityId, CITY_A);
    assert.equal((itemsPush.data as Record<string, unknown>).itemTruceUntil, data.itemTruceUntil);
    assert.equal((itemsPush.data as Record<string, unknown>).itemTruceNextAt, data.itemTruceNextAt);

    // 取消错城 → ITEM_TRUCE_NOT_ACTIVE
    const [badCancel] = await h.send(Op.CANCEL_CITY_TRUCE, { cityId: CITY_B });
    assert.equal(badCancel.ok, false);
    assert.equal(badCancel.error?.code, 'ITEM_TRUCE_NOT_ACTIVE');

    // 免费免战互斥
    const [freeTruce] = await h.send(Op.TRUCE, {});
    assert.equal(freeTruce.ok, false);
    assert.equal(freeTruce.error?.code, 'ITEM_TRUCE_ACTIVE');

    // GET_ITEMS 返回免战牌状态
    const [itemsRes] = await h.send(Op.GET_ITEMS, {});
    assert.equal(itemsRes.ok, true);
    assert.equal((itemsRes.data as Record<string, unknown>).itemTruceCityId, CITY_A);
    assert.equal((itemsRes.data as Record<string, unknown>).itemTruceUntil, data.itemTruceUntil);
    assert.equal((itemsRes.data as Record<string, unknown>).itemTruceNextAt, data.itemTruceNextAt);

    // 正确取消：清空保护、保留冷却
    const [cancelRes] = await h.send(Op.CANCEL_CITY_TRUCE, { cityId: CITY_A });
    assert.equal(cancelRes.ok, true);
    assert.equal((cancelRes.data as Record<string, unknown>).itemTruceUntil, null);
    assert.equal((cancelRes.data as Record<string, unknown>).itemTruceNextAt, data.itemTruceNextAt);
    assert.equal(h.state.itemTruceCityId, null);
    assert.equal(h.state.itemTruceUntil, null);
  }
});

test('stratagemPvpGate 与 resolveMarchTarget：单城道具免战拦截目标城，不波及同账号其他城', async () => {
  const now = new Date('2026-10-03T12:00:00.000Z');
  const until = new Date('2026-10-03T18:00:00.000Z');
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('item_truce_until') && sql.includes('FROM accounts a LEFT JOIN cities c')) {
        const targetCityId = params?.[1];
        return {
          rowCount: 1,
          rows: [{
            newbie_until: null,
            self_truce_until: null,
            city_truce_until: null,
            item_truce_until: targetCityId === CITY_A ? until : null,
          }],
        };
      }
      if (sql.includes('FROM cities c JOIN accounts a')) {
        const cityId = params?.[0];
        return {
          rowCount: 1,
          rows: [{
            id: cityId,
            account_id: ACC_B,
            truce_until: null,
            famous_name: null,
            newbie_until: null,
            self_truce_until: null,
            item_truce_until: cityId === CITY_A ? until : null,
          }],
        };
      }
      if (sql.includes('SELECT self_truce_until FROM accounts')) {
        return { rowCount: 1, rows: [{ self_truce_until: null }] };
      }
      if (sql.includes('FROM alliance_members') || sql.includes('FROM alliance_relations')) {
        return { rowCount: 0, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    },
  } as unknown as Parameters<typeof stratagemPvpGate>[0];

  const gateBlocked = await stratagemPvpGate(client, ACC_A, ACC_B, CITY_A, now);
  assert.equal(gateBlocked?.code, 'TARGET_PROTECTED');
  assert.equal(gateBlocked?.until?.toISOString(), until.toISOString());

  const gateOtherCity = await stratagemPvpGate(client, ACC_A, ACC_B, CITY_B, now);
  assert.equal(gateOtherCity, null);

  const gateMarch = await stratagemPvpGate(client, ACC_A, ACC_B, null, now);
  assert.equal(gateMarch, null);

  const tileA: TileRow = {
    x: 20,
    y: 20,
    terrain: 'plain',
    level: 1,
    kind: 'city',
    owner_city_id: CITY_A,
    plundered_at: null,
    npc: null,
  };
  const marchBlocked = await resolveMarchTarget(client, ACC_A, CITY_B, tileA, 'plunder', 5, now);
  assert.equal(marchBlocked.purpose, null);
  assert.equal(marchBlocked.reason, 'TARGET_IN_TRUCE');
  assert.equal(marchBlocked.protectedUntil?.toISOString(), until.toISOString());
});

test('NPC 与势力目标查询不受道具免战限制，且迷雾下不泄露 TARGET_IN_TRUCE', () => {
  const npcAttack = readFileSync(path.resolve(__dirname, '../worker/src/npc-attack.ts'), 'utf8');
  const factionSiege = readFileSync(path.resolve(__dirname, '../common/src/faction-siege-target-db.ts'), 'utf8');
  const worldHandler = readFileSync(path.resolve(__dirname, '../api/src/handlers-world.ts'), 'utf8');
  const battleHandler = readFileSync(path.resolve(__dirname, '../api/src/handlers-battle.ts'), 'utf8');

  assert.equal(npcAttack.includes('item_truce_until'), false, 'NPC 袭击不应被道具免战屏蔽');
  assert.equal(factionSiege.includes('item_truce_until'), false, '势力围攻不应被道具免战屏蔽');
  assert.equal(worldHandler.includes('!target.itemTruceBlocked'), false, 'handleMarch 迷雾下不应绕过 fogDenied 泄露 TARGET_IN_TRUCE');
  assert.ok(battleHandler.indexOf('hideTargetDenial') > battleHandler.indexOf('cardTarget'), 'handleScout 应在 hideTargetDenial 之后再对外拒绝道具免战');
});
