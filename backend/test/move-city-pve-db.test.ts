import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { setFogEnabledCache } from '../common/src/fog-config';
import { setFactionEnabledCache } from '../common/src/faction-config';
import { FACTIONS } from '../common/src/faction';
import { ensureFactions } from '../common/src/faction-db';
import { ROUTE_STEPS, type MovingKind } from '../common/src/moving-target';
import { EventType, Op, type MarchTask, type Resources } from '../common/src/protocol';
import { setTimeScaleCache } from '../common/src/time-scale';
import { npcSnapshot } from '../common/src/world';
import type { ConnInfo, ConnectionRegistry } from '../api/src/connections';
import type { HandlerContext } from '../api/src/handlers';
import { runWithCity } from '../api/src/city-scope';
import { handleMarch } from '../api/src/handlers-world';
import { handleScout } from '../api/src/handlers-battle';
import { handleEnterBattlefield } from '../api/src/handlers-battlefield-entry';
import { handleMoveCity } from '../api/src/handlers-move-city';
import { handleBuyMarketOrder, handleCreateMarketOrder } from '../api/src/handlers-market';
import { detachCityFromOwner } from '../worker/src/city-detach';
import { processDueMarches } from '../worker/src/world-tick';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;
type City = { accountId: string; cityId: string };
type Frame = {
  ok: boolean;
  error?: { code: string };
  data?: {
    march?: { id: string; purpose: string; ambushAt: string | null };
    order?: { id: string };
    retryAfterSeconds?: number;
    moveLockUntil?: string;
  };
};

describe('指定坐标迁城后的 PvE（AISLG-314 / AISLG-315）', { skip: !dbUrl }, () => {
  let db: TempDatabase;
  let pool: pg.Pool;

  before(async () => {
    setTimeScaleCache(1);
    db = await createTempDatabase(dbUrl!, 'move-pve');
    pool = new pg.Pool({ connectionString: db.url });
    await ensureSchema(pool);
  });
  after(async () => {
    setFogEnabledCache(null);
    setFactionEnabledCache(null);
    await pool?.end();
    await db?.drop();
  });

  async function makeCity(x: number, y: number, accountId?: string, locked = false): Promise<City> {
    const owner = accountId ?? (await pool.query(
      `INSERT INTO accounts (username, password_hash, newbie_until) VALUES ($1, 'x', NULL) RETURNING id`,
      [`pve-${x}-${y}`],
    )).rows[0].id as string;
    const city = (await pool.query(
      `INSERT INTO cities (account_id, name, x, y, gold, wood, food, move_lock_until)
       VALUES ($1, '城', $2, $3, 10000, 10000, 10000, CASE WHEN $4 THEN now() + interval '12 hours' END)
       RETURNING id`,
      [owner, x, y, locked],
    )).rows[0].id as string;
    await pool.query(
      `INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', 10), ($1, 'parade_ground', 10)`, [city],
    );
    await pool.query(
      `INSERT INTO city_army (city_id, troop, count) VALUES ($1, 'militia', 10000), ($1, 'scout', 100)`, [city],
    );
    await pool.query(`INSERT INTO world_tiles (x,y,terrain,kind,level,owner_city_id) VALUES ($1,$2,'plain','city',0,$3)`, [x, y, city]);
    return { accountId: owner, cityId: city };
  }

  async function wilderness(x: number, y: number, owner?: City): Promise<void> {
    await pool.query(
      `INSERT INTO world_tiles (x,y,terrain,kind,level,owner_city_id) VALUES ($1,$2,'plain','wilderness',1,$3)
       ON CONFLICT (x,y) DO UPDATE SET terrain = 'plain', kind = 'wilderness', level = 1,
                                       owner_city_id = EXCLUDED.owner_city_id, npc = NULL`,
      [x, y, owner?.cityId ?? null],
    );
  }

  async function perform(city: City, handler: (ctx: HandlerContext, conn: ConnInfo) => Promise<void>): Promise<Frame> {
    const frames: Frame[] = [];
    const registry = { send: (_conn: ConnInfo, frame: Frame) => frames.push(frame), broadcast: () => 0 } as unknown as ConnectionRegistry;
    const conn = { accountId: city.accountId, role: 'player' } as ConnInfo;
    await runWithCity(city.cityId, () => handler({ pool, registry } as HandlerContext, conn));
    assert.equal(frames.length, 1);
    return frames[0];
  }

  function march(city: City, x: number, y: number, task: MarchTask = 'plunder', count = 750,
      cargo: Resources | null = null, targetId: string | null = null): Promise<Frame> {
    return perform(city, (ctx, conn) => handleMarch(ctx, conn, Op.MARCH, 1, x, y, { militia: count }, task, cargo, targetId));
  }

  function scout(city: City, x: number, y: number): Promise<Frame> {
    return perform(city, (ctx, conn) => handleScout(ctx, conn, Op.SCOUT, 1, x, y, 1));
  }

  function marchOf(frame: Frame) {
    assert.equal(frame.ok, true, JSON.stringify(frame));
    assert.ok(frame.data?.march);
    return frame.data.march;
  }

  async function arrive(ids: string[]): Promise<void> {
    await pool.query(`UPDATE marches SET started_at = now() - interval '2 minutes', arrive_at = now() - interval '1 second' WHERE id = ANY($1)`, [ids]);
    assert.ok(await processDueMarches(pool) >= ids.length);
  }

  async function result(id: string) {
    const { rows } = await pool.query(`SELECT detail FROM events WHERE build_id = $1 AND type = $2`, [id, EventType.MARCH_COMPLETED]);
    assert.equal(rows.length, 1);
    return rows[0].detail;
  }

  test('普通野地与普通 NPC 城按原规则结算，运输调兵增援照常，冷却和兵力门槛仍生效', async () => {
    const from = await makeCity(100, 100, undefined, true);
    const own = await makeCity(106, 100, from.accountId);
    await wilderness(101, 100);
    await wilderness(102, 100);
    await wilderness(103, 100, own);
    for (const x of [104, 105]) {
      await pool.query(
        `INSERT INTO world_tiles (x,y,terrain,kind,level,npc) VALUES ($1,100,'plain','npc_city',1,$2)`,
        [x, { ...npcSnapshot(1), garrison: {} }],
      );
    }
    // v143（AISLG-316）：普通随机 NPC 城不能再转分城；105 是固定城，仍可占领，用来验证锁内 PvE 照常。
    await pool.query(`INSERT INTO fixed_cities (id, name, tier, x, y) VALUES (9001, '测试固定城', 'A', 105, 100)`);

    const plunder = marchOf(await march(from, 101, 100));
    const occupy = marchOf(await march(from, 102, 100, 'occupy'));
    const raidNpc = marchOf(await march(from, 104, 100));
    const occupyNpc = marchOf(await march(from, 105, 100, 'occupy'));
    const intel = marchOf(await scout(from, 104, 100));
    assert.equal(marchOf(await march(from, 103, 100)).purpose, 'reinforce');
    assert.equal(marchOf(await march(from, 106, 100)).purpose, 'transfer');
    assert.equal(marchOf(await march(from, 106, 100, 'transport', 1, { gold: 1, wood: 0, food: 0, stone: 0, iron: 0 })).purpose, 'transport');
    assert.equal((await march(from, 101, 100, 'plunder', 100000)).error?.code, 'INSUFFICIENT_TROOPS');

    await arrive([plunder.id, occupy.id, raidNpc.id, occupyNpc.id, intel.id]);
    assert.equal((await result(plunder.id)).outcome, 'plunder_won');
    assert.equal((await result(occupy.id)).occupied, true);
    assert.equal((await result(raidNpc.id)).outcome, 'plunder_won');
    assert.equal((await result(occupyNpc.id)).occupied, true);
    assert.equal((await result(intel.id)).outcome, 'scouted');
    assert.equal((await march(from, 101, 100)).error?.code, 'PLUNDER_COOLDOWN');
  });

  test('AISLG-332：野地与 NPC 城冷却分流，发兵剩余秒数与在途结算都按缩放计算', async () => {
    const first = await makeCity(800, 800);
    const other = await makeCity(801, 800);
    await wilderness(802, 800);
    await pool.query(
      `INSERT INTO world_tiles (x,y,terrain,kind,level,npc) VALUES (803,800,'plain','npc_city',1,$1)`,
      [{ ...npcSnapshot(1), garrison: {} }],
    );
    setTimeScaleCache(50);
    try {
      await pool.query(`UPDATE world_tiles SET plundered_at = now() - interval '17 hours' / 50 WHERE y=800 AND x IN (802,803)`);
      const denied = await march(first, 802, 800);
      assert.equal(denied.error?.code, 'PLUNDER_COOLDOWN');
      assert.ok((denied.data?.retryAfterSeconds ?? 0) >= 65 && denied.data!.retryAfterSeconds! <= 72);
      await pool.query(`UPDATE world_tiles SET plundered_at = now() - interval '19 hours' / 50 WHERE y=800 AND x IN (802,803)`);
      assert.equal((await march(other, 803, 800)).error?.code, 'PLUNDER_COOLDOWN');
      const wild = marchOf(await march(other, 802, 800));
      await pool.query(`UPDATE world_tiles SET plundered_at = now() - interval '25 hours' / 50 WHERE y=800 AND x=803`);
      const npc = marchOf(await march(first, 803, 800));
      await pool.query(`UPDATE world_tiles SET plundered_at = now() - interval '19 hours' / 50 WHERE y=800 AND x=803`);
      await arrive([wild.id, npc.id]);
      assert.equal((await result(wild.id)).outcome, 'plunder_won');
      assert.equal((await result(npc.id)).outcome, 'plunder_won');
      const accounts = await pool.query(`SELECT id, plunder_day_count FROM accounts WHERE id=ANY($1)`, [[first.accountId, other.accountId]]);
      assert.equal(accounts.rows.find(row => row.id === first.accountId)?.plunder_day_count, 0, 'NPC 城到达时仍在冷却');
      assert.equal(accounts.rows.find(row => row.id === other.accountId)?.plunder_day_count, 1, '野地到达时冷却已结束');
    } finally { setTimeScaleCache(1); }
  });

  test('有效迁城锁拦住玩家城、野地、协防、战场入场和可见特殊目标', async () => {
    const from = await makeCity(200, 200, undefined, true);
    const other = await makeCity(202, 200);
    await wilderness(201, 200, other);
    await wilderness(204, 200);
    await wilderness(205, 200);
    await pool.query(
      `INSERT INTO world_tiles (x,y,terrain,kind,level,npc) VALUES (206,200,'plain','npc_city',1,$1),(207,200,'plain','npc_city',1,$2)`,
      [{ ...npcSnapshot(1), famous: { name: '洛阳' } }, { ...npcSnapshot(1), faction: 'liangzhou' }],
    );
    await pool.query(`UPDATE world_tiles SET wild_hero = '吕布' WHERE x = 205 AND y = 200`);
    const ev = await pool.query(`INSERT INTO yt_events (ends_at,total_camps) VALUES (now() + interval '1 hour',1) RETURNING id`);
    await pool.query(`INSERT INTO yt_camps (event_id,x,y,tier) VALUES ($1,204,200,'boss')`, [ev.rows[0].id]);
    setFactionEnabledCache(true);
    try {
      for (const x of [201, 202, 204, 205, 206, 207]) {
        const attack = await march(from, x, 200);
        assert.equal(attack.error?.code, 'MOVE_CITY_ATTACK_LOCK', `MARCH x=${x}`);
        assert.ok((attack.data?.retryAfterSeconds ?? 0) > 43000);
        assert.ok(attack.data?.moveLockUntil);
        assert.equal((await scout(from, x, 200)).error?.code, 'MOVE_CITY_ATTACK_LOCK', `SCOUT x=${x}`);
      }
      assert.equal((await march(from, 201, 200, 'occupy')).error?.code, 'MOVE_CITY_ATTACK_LOCK');
      assert.equal((await march(from, 202, 200, 'assist')).error?.code, 'MOVE_CITY_ATTACK_LOCK');
      const battlefield = await pool.query(
        `INSERT INTO battlefield_events (signup_start,start_at,end_at)
         VALUES (now(),now() + interval '1 hour',now() + interval '2 hours') RETURNING id`,
      );
      await pool.query(
        `INSERT INTO battlefield_participants (event_id,account_id,camp,main_city_id) VALUES ($1,$2,'yuan',$3)`,
        [battlefield.rows[0].id, from.accountId, from.cityId],
      );
      const entry = await perform(from, (ctx, conn) => handleEnterBattlefield(ctx, conn, Op.ENTER_BATTLEFIELD, 1, { troops: { militia: 1 } }));
      assert.equal(entry.error?.code, 'MOVE_CITY_ATTACK_LOCK');
      assert.ok(entry.data?.moveLockUntil);
    } finally {
      setFactionEnabledCache(null);
      await pool.query(`DELETE FROM yt_events WHERE id = $1`, [ev.rows[0].id]);
    }
  });

  async function seedFactionLairs(): Promise<void> {
    const client = await pool.connect();
    try {
      await ensureFactions(client);
    } finally {
      client.release();
    }
  }

  test('五方老巢可在锁内攻打和侦察，占领与废墟仍拒绝，老巢在途中灭亡则原路返回', async () => {
    setFactionEnabledCache(true);
    try {
      await seedFactionLairs();
      for (const { key, lair: { x, y } } of FACTIONS) {
        const from = await makeCity(x - 6, y, undefined, true);
        const attack = marchOf(await march(from, x, y));
        const intel = marchOf(await scout(from, x, y));
        assert.equal((await march(from, x, y, 'occupy')).error?.code, 'FACTION_LAIR_TARGET');
        await arrive([attack.id, intel.id]);
        const battle = await result(attack.id);
        const scoutResult = await result(intel.id);
        assert.match(battle.outcome, /^lair_(won|lost)$/);
        assert.equal(battle.faction.key, key);
        assert.equal(scoutResult.outcome, 'scouted');
        assert.ok(scoutResult.intel.garrisonTotal.max > 0);
        assert.equal((await pool.query(`SELECT kind FROM battle_reports WHERE id = $1`, [battle.reportId])).rows[0].kind, 'faction_lair');
      }

      const from = await makeCity(901, 920, undefined, true);
      const attack = marchOf(await march(from, 920, 920));
      const intel = marchOf(await scout(from, 920, 920));
      await pool.query(`UPDATE faction_lairs SET destroyed_at = now(), camps_remaining = 0 WHERE key = 'shanyue'`);
      await arrive([attack.id, intel.id]);
      assert.equal((await result(attack.id)).outcome, 'aborted');
      assert.equal((await result(intel.id)).outcome, 'aborted');
      assert.equal((await march(from, 920, 920)).error?.code, 'FACTION_LAIR_TARGET');
      assert.equal((await scout(from, 920, 920)).error?.code, 'FACTION_LAIR_TARGET');
    } finally {
      setFactionEnabledCache(null);
    }
  });

  async function movingTarget(kind: MovingKind, status = 'active'): Promise<string> {
    const route = Array.from({ length: ROUTE_STEPS }, (_, i) => [490 + i, 500]);
    const { rows } = await pool.query(
      `INSERT INTO moving_targets (kind, level, status, route, started_at, ends_at, garrison, stock)
       VALUES ($1, 1, $2, $3, now() - interval '5 minutes', now() + interval '67 minutes', '{"militia":5}', '{"food":100}') RETURNING id`,
      [kind, status, JSON.stringify(route)],
    );
    return rows[0].id;
  }

  async function arriveIntercept(id: string, targetId: string, lateBySeconds = 0): Promise<void> {
    // 将行军和移动目标的时刻表等量前移，保留发起时计算的接战位置。
    await pool.query(
      `UPDATE moving_targets t SET started_at = t.started_at - (m.arrive_at - now() + make_interval(secs => $3)),
                                   ends_at = t.ends_at - (m.arrive_at - now() + make_interval(secs => $3))
       FROM marches m WHERE m.id = $1 AND t.id = $2`,
      [id, targetId, 2 + lateBySeconds],
    );
    await arrive([id]);
  }

  test('高迁后可截击运粮商队和流寇，只结算移动目标，按路线与时刻拒绝无效目标', async () => {
    const from = await makeCity(470, 500);
    const other = await makeCity(509, 500);
    await wilderness(494, 500);
    await wilderness(498, 500, other);
    await wilderness(502, 500);
    await pool.query(`INSERT INTO user_items (account_id, item_id, count) VALUES ($1, 'city_order_adv', 1)`, [from.accountId]);
    setFactionEnabledCache(true);
    try {
      await seedFactionLairs();
      const lairBefore = (await pool.query(`SELECT last_battle_at FROM faction_lairs WHERE key = 'heishan'`)).rows[0].last_battle_at;
      const moved = await perform(from, (ctx, conn) => handleMoveCity(ctx, conn, Op.MOVE_CITY, 1, {
        cityId: from.cityId, mode: 'pointing', x: 494, y: 500, confirm: true,
      }));
      assert.equal(moved.ok, true, JSON.stringify(moved));
      assert.ok(moved.data?.moveLockUntil);
      setFogEnabledCache(true);
      await pool.query(`INSERT INTO fog_relics (x,y,tier,kind) VALUES (502,500,'common','ruin')`);
      const expired = await movingTarget('caravan', 'expired');
      const future = await movingTarget('caravan');
      await pool.query(`UPDATE moving_targets SET started_at = now() + interval '1 minute' WHERE id = $1`, [future]);
      for (const id of [expired, future, '00000000-0000-0000-0000-000000000001']) {
        assert.equal((await march(from, 498, 500, 'plunder', 1, null, id)).error?.code, 'MOVING_TARGET_GONE');
      }

      for (const [kind, x] of [['caravan', 498], ['bandit', 500], ['caravan', 502]] as const) {
        const target = await movingTarget(kind);
        assert.equal((await march(from, 490, 500, 'plunder', 1, null, target)).error?.code, 'INVALID_PARAMS', '目标已走过');
        assert.equal((await march(from, x, 501, 'plunder', 1, null, target)).error?.code, 'INVALID_PARAMS', '坐标偏离路线');
        const intercept = marchOf(await march(from, x, 500, 'plunder', 750, null, target));
        assert.equal(intercept.purpose, 'intercept');
        assert.ok(intercept.ambushAt, '按时刻表提前到达时原地埋伏');
        await arriveIntercept(intercept.id, target);
        const outcome = await result(intercept.id);
        assert.equal(outcome.outcome, 'intercepted');
        assert.equal(outcome.targetId, target);
        assert.equal((await pool.query(`SELECT defeated_by FROM moving_targets WHERE id = $1`, [target])).rows[0].defeated_by, from.accountId);
      }

      for (const [contact, late] of [['gone', 0], ['missed', 600]] as const) {
        const target = await movingTarget('caravan');
        const intercept = marchOf(await march(from, 500, 500, 'plunder', 750, null, target));
        if (contact === 'gone') {
          await pool.query(`UPDATE moving_targets SET status = 'defeated' WHERE id = $1`, [target]);
        }
        await arriveIntercept(intercept.id, target, late);
        const outcome = await result(intercept.id);
        assert.equal(outcome.outcome, 'intercept_' + contact);
        assert.ok(outcome.returning);
      }

      const { rows } = await pool.query(
        `SELECT (SELECT owner_city_id FROM world_tiles WHERE x = 498 AND y = 500) AS owner,
                (SELECT last_battle_at FROM faction_lairs WHERE key = 'heishan') AS lair_battle,
                (SELECT claimed_by FROM fog_relics WHERE x = 502 AND y = 500) AS relic,
                ARRAY(SELECT kind FROM battle_reports WHERE account_id = $1 ORDER BY id) AS reports`,
        [from.accountId],
      );
      assert.deepEqual(rows[0], { owner: other.cityId, lair_battle: lairBefore, relic: null, reports: Array(5).fill('intercept') });
    } finally {
      setFactionEnabledCache(null);
      setFogEnabledCache(null);
    }
  });

  test('锁内不能截击交易所生成的玩家商队，成交双方照常交割', async () => {
    const seller = await makeCity(700, 700);
    const buyer = await makeCity(720, 700, undefined, true);
    const order = await perform(seller, (ctx, conn) => handleCreateMarketOrder(ctx, conn, Op.CREATE_MARKET_ORDER, 1, {
      sellResource: 'wood', buyResource: 'gold', amount: 1000, unitPrice: 0.4,
    }));
    assert.equal(order.ok, true, JSON.stringify(order));
    assert.ok(order.data?.order);
    const orderId = order.data.order.id;
    const trade = await perform(buyer, (ctx, conn) => handleBuyMarketOrder(ctx, conn, Op.BUY_MARKET_ORDER, 1, { orderId, quantity: 1000 }));
    assert.equal(trade.ok, true, JSON.stringify(trade));
    const { rows } = await pool.query(
      `SELECT m.id, m.x, m.y, m.purpose FROM market_trades t JOIN marches m ON m.id IN (t.goods_march_id, t.payment_march_id)
       WHERE t.order_id = $1`, [orderId],
    );
    assert.equal(rows.length, 2);
    for (const { id, x, y, purpose } of rows) {
      assert.equal(purpose, 'caravan');
      assert.equal((await march(buyer, x, y, 'plunder', 1, null, id)).error?.code, 'MOVING_TARGET_GONE');
    }
    const balances = async () => (await pool.query(
      `SELECT (SELECT gold::int FROM cities WHERE id = $1) AS seller_gold,
              (SELECT wood::int FROM cities WHERE id = $2) AS buyer_wood`,
      [seller.cityId, buyer.cityId],
    )).rows[0];
    const before = await balances();
    const ids = rows.map(({ id }) => id);
    await arrive(ids);
    assert.equal((await pool.query(`SELECT id FROM marches WHERE id = ANY($1) AND status = 'completed'`, [ids])).rowCount, 2);
    assert.deepEqual(await balances(), { seller_gold: before.seller_gold + 380, buyer_wood: before.buyer_wood + 950 });
  });

  test('未知格与已探索的历史格不泄漏当前目标，普通 PvE 的盲派仍可正常结算', async () => {
    const from = await makeCity(400, 400, undefined, true);
    const hidden = await makeCity(445, 400);
    await wilderness(415, 400, hidden); // 新账号起始探索范围内，实时视野外
    await wilderness(446, 400);
    await wilderness(405, 400, hidden);
    await pool.query(`UPDATE accounts SET newbie_until = now() + interval '1 hour' WHERE id = $1`, [from.accountId]);
    setFogEnabledCache(true);
    try {
      const denied = [
        marchOf(await march(from, 445, 400)),
        marchOf(await march(from, 415, 400, 'occupy')),
        marchOf(await scout(from, 445, 400)),
        marchOf(await scout(from, 415, 400)),
      ];
      const normal = marchOf(await scout(from, 446, 400));
      assert.equal((await scout(from, 405, 400)).error?.code, 'MOVE_CITY_ATTACK_LOCK');
      assert.equal((await march(from, 405, 400, 'occupy')).error?.code, 'MOVE_CITY_ATTACK_LOCK');
      const marked = await pool.query(`SELECT id FROM marches WHERE id = ANY($1) AND fog_denied`, [[...denied.map((m) => m.id), normal.id]]);
      assert.equal(marked.rowCount, denied.length);
      const start = await pool.query(
        `SELECT
          (SELECT newbie_until > now() FROM accounts WHERE id = $1) AS protected,
          (SELECT count(*)::int FROM events WHERE account_id = $2 AND type = $3) AS warnings`,
        [from.accountId, hidden.accountId, EventType.PLAYER_ATTACK_WARNING],
      );
      assert.deepEqual(start.rows[0], { protected: true, warnings: 0 });
      await arrive([...denied.map((m) => m.id), normal.id]);
      for (const m of denied) {
        assert.equal((await result(m.id)).outcome, 'aborted');
        assert.equal((await result(m.id)).cause, undefined);
      }
      assert.equal((await result(normal.id)).outcome, 'scouted');
    } finally {
      setFogEnabledCache(null);
    }
  });

  test('锁内行军在锁到期与返程城变更后仍复核，易主和变为特殊目标都安全返程', async () => {
    const main = await makeCity(600, 600);
    const from = await makeCity(605, 600, main.accountId, true);
    const other = await makeCity(620, 600);
    for (const x of [606, 607, 608, 609, 610, 611]) {
      await wilderness(x, 600);
    }

    setFogEnabledCache(true);
    try {
      const sent = [
        marchOf(await march(from, 606, 600)),
        marchOf(await march(from, 607, 600, 'occupy')),
        marchOf(await scout(from, 608, 600)),
        marchOf(await march(from, 609, 600)),
        marchOf(await scout(from, 610, 600)),
        marchOf(await march(from, 611, 600)),
      ];
      await pool.query(`UPDATE cities SET move_lock_until = now() - interval '1 second' WHERE id = $1`, [from.cityId]);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT id FROM cities WHERE id IN ($1, $2) FOR UPDATE`, [from.cityId, main.cityId]);
        await client.query(`SELECT x FROM world_tiles WHERE x = 605 AND y = 600 FOR UPDATE`);
        await detachCityFromOwner(client, {
          cityId: from.cityId, mainCityId: main.cityId, prevOwnerAccountId: from.accountId,
          cityName: '城', x: 605, y: 600, cause: 'conquest', attackerUsername: 'pve-620-600',
          keepMarchId: null, notifies: [],
        });
        await client.query(`UPDATE cities SET account_id = $2 WHERE id = $1`, [from.cityId, other.accountId]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      await pool.query(`UPDATE world_tiles SET owner_city_id = $1 WHERE x IN (607,608) AND y = 600`, [other.cityId]);
      const branch = await pool.query(
        `INSERT INTO cities (account_id,name,gold,wood,food,x,y) VALUES ($1,'新城',0,0,0,606,600) RETURNING id`,
        [other.accountId],
      );
      await pool.query(`UPDATE world_tiles SET kind = 'city', owner_city_id = $1 WHERE x = 606 AND y = 600`, [branch.rows[0].id]);
      await pool.query(`INSERT INTO fog_relics (x,y,tier,kind) VALUES (609,600,'common','ruin')`);
      await pool.query(
        `UPDATE world_tiles SET kind = 'npc_city', npc = $1 WHERE x = 610 AND y = 600`,
        [{ ...npcSnapshot(1), famous: { name: '洛阳' } }],
      );
      const ev = await pool.query(`INSERT INTO yt_events (ends_at,total_camps) VALUES (now() + interval '1 hour',1) RETURNING id`);
      await pool.query(`INSERT INTO yt_camps (event_id,x,y,tier) VALUES ($1,611,600,'small')`, [ev.rows[0].id]);

      await arrive(sent.map((m) => m.id));
      for (const m of sent) {
        const outcome = await result(m.id);
        assert.equal(outcome.outcome, 'aborted');
        assert.ok(outcome.returning, '仍有返程行军');
        const returning = await pool.query(`SELECT from_city_id FROM marches WHERE id = $1`, [outcome.returning]);
        assert.equal(returning.rows[0].from_city_id, main.cityId);
      }
      const sideEffects = await pool.query(
        `SELECT
          (SELECT count(*)::int FROM battle_reports WHERE account_id IN ($1, $2)) AS battles,
          (SELECT count(*)::int FROM scout_intel WHERE account_id = $1) AS intel,
          (SELECT claimed_by FROM fog_relics WHERE x = 609 AND y = 600) AS relic,
          (SELECT cleared_camps FROM yt_events WHERE id = $3) AS cleared`,
        [from.accountId, other.accountId, ev.rows[0].id],
      );
      assert.deepEqual(sideEffects.rows[0], { battles: 0, intel: 0, relic: null, cleared: 0 });
      const tile = await pool.query(`SELECT owner_city_id, plundered_at FROM world_tiles WHERE x = 607 AND y = 600`);
      assert.deepEqual(tile.rows[0], { owner_city_id: other.cityId, plundered_at: null });
      await pool.query(`DELETE FROM yt_events WHERE id = $1`, [ev.rows[0].id]);
    } finally {
      setFogEnabledCache(null);
    }
  });
});
