// 将星塔 101~110 层数据库集成测试（v163，AISLG-345）：
// 验证 GET_STAR_TOWER 下发名将试炼阶段信息与敌方阵型/专长/特技/兵力规模，
// STAR_TOWER_CHALLENGE 101 层同事务发金币/经验/礼金并推 PUSH_ACCOUNT_STATE(items_changed)，
// 110 层首通发 50 礼金 + 全服播报 star_tower_cleared，以及通关后拒绝继续挑战。
// 仅在显式提供 TEST_DATABASE_URL（隔离临时 PG 库）时运行。

import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

import { ensureSchema } from '../common/src/db';
import { Op } from '../common/src/protocol';
import { loadGift } from '../common/src/gift-db';
import { handleGetStarTower, handleStarTowerChallenge } from '../api/src/handlers-star-tower';
import type { HandlerContext } from '../api/src/handlers';
import type { ConnInfo } from '../api/src/connections';

const TEST_DB = process.env.TEST_DATABASE_URL;

interface CapturedFrame {
  op: number;
  ok?: boolean;
  push?: boolean;
  seq?: number;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}

function makeFakeContext(pool: pg.Pool) {
  const sent: CapturedFrame[] = [];
  const broadcasts: CapturedFrame[] = [];
  const accountPushes: CapturedFrame[] = [];
  const registry = {
    send(_conn: ConnInfo, frame: CapturedFrame) {
      sent.push(frame);
    },
    broadcast(_accountId: string, frame: CapturedFrame) {
      accountPushes.push(frame);
    },
    broadcastAll(frame: CapturedFrame) {
      broadcasts.push(frame);
    },
  };
  const ctx = { pool, registry } as unknown as HandlerContext;
  return { ctx, sent, broadcasts, accountPushes };
}

test('将星塔 101~110 数据库链路：礼金同事务发放、推送更新、110 Boss 播报', { skip: !TEST_DB }, async () => {
  const pool = new pg.Pool({ connectionString: TEST_DB });
  try {
    await ensureSchema(pool);
    const username = `tower_high_${Date.now()}`;
    const accRes = await pool.query(
      `INSERT INTO accounts (username, password_hash, gift) VALUES ($1, 'x', 1000) RETURNING id`,
      [username],
    );
    const accountId = (accRes.rows[0] as { id: string }).id;
    const cityRes = await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron)
       VALUES ($1, '主城', 0, 0, 0, 0, 0) RETURNING id`,
      [accountId],
    );
    const cityId = (cityRes.rows[0] as { id: string }).id;
    // 准备 3 名强力武将，保证 101 与 110 首通测试稳定通过
    const heroIds: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const h = await pool.query(
        `INSERT INTO account_heroes (account_id, name, lead, force, wit, level, exp, famous)
         VALUES ($1, $2, 220, 220, 220, 40, 0, true) RETURNING id`,
        [accountId, `测试名将${i}`],
      );
      heroIds.push((h.rows[0] as { id: string }).id);
    }
    await pool.query(
      `INSERT INTO arena_entries (account_id, rank, best_rank, slot1, slot2, slot3, formations)
       VALUES ($1, 1, 1, $2, $3, $4, $5::jsonb)`,
      [accountId, heroIds[0], heroIds[1], heroIds[2], JSON.stringify(['balanced', 'balanced', 'balanced'])],
    );
    await pool.query(
      `INSERT INTO star_tower_progress (account_id, best_floor) VALUES ($1, 100)`,
      [accountId],
    );

    const conn = { accountId, role: 'player' } as unknown as ConnInfo;

    // 1. 查询 101 层：包含名将试炼阶段信息、阵型、兵力与礼金奖励预览
    {
      const { ctx, sent } = makeFakeContext(pool);
      await handleGetStarTower(ctx, conn, Op.GET_STAR_TOWER, 1);
      const res = sent[0];
      assert.equal(res.ok, true);
      const data = res.data as Record<string, unknown>;
      assert.equal(data.nextFloor, 101);
      assert.equal(data.nextBoss, false);
      assert.deepEqual(data.nextReward, { gold: 80_000, exp: 1_500, gift: 10 });
      const stage = data.nextStage as Record<string, unknown>;
      assert.equal(stage.kind, 'famous_trial');
      assert.equal(stage.armyBase, 1000);
      assert.equal(stage.armyPerLead, 16);
      const enemies = data.nextEnemies as Array<Record<string, unknown>>;
      assert.equal(enemies.length, 3);
      assert.ok(enemies.every((e) => typeof e.armySize === 'number' && (e.armySize as number) > 0));
      assert.ok(enemies.every((e) => typeof e.formation === 'string'));
    }

    // 2. 挑战 101 层：首通发放 80k 金币、1500 经验、10 礼金（1000 -> 1010，不被 SEASON_GIFT 封顶），并推送 items_changed
    {
      const { ctx, sent, accountPushes, broadcasts } = makeFakeContext(pool);
      await handleStarTowerChallenge(ctx, conn, Op.STAR_TOWER_CHALLENGE, 2);
      const res = sent[0];
      assert.equal(res.ok, true);
      const data = res.data as Record<string, unknown>;
      assert.equal(data.floor, 101);
      assert.equal(data.won, true);
      assert.equal(data.bestFloor, 101);
      assert.deepEqual(data.reward, { gold: 80_000, exp: 1_500, gift: 10 });
      assert.equal(await loadGift(pool, accountId), 1010);
      const cityAfter = await pool.query(`SELECT gold FROM cities WHERE id = $1`, [cityId]);
      assert.equal(Number((cityAfter.rows[0] as { gold: string }).gold), 80_000);
      assert.equal(accountPushes.length, 1);
      assert.equal(accountPushes[0].op, Op.PUSH_ACCOUNT_STATE);
      assert.equal(accountPushes[0].data?.reason, 'items_changed');
      assert.equal(accountPushes[0].data?.gift, 1010);
      assert.equal(broadcasts.length, 0, '101 层非 Boss 层不触发全服播报');
    }

    // 3. 推进到 109 层后挑战 110 层：验证 uniqueSkill 存在、发 50 礼金、触发全服播报 star_tower_cleared
    await pool.query(`UPDATE star_tower_progress SET best_floor = 109 WHERE account_id = $1`, [accountId]);
    {
      const { ctx, sent } = makeFakeContext(pool);
      await handleGetStarTower(ctx, conn, Op.GET_STAR_TOWER, 3);
      const enemies = (sent[0].data as Record<string, unknown>).nextEnemies as Array<Record<string, unknown>>;
      assert.ok(enemies.every((e) => Boolean(e.uniqueSkill)), '110 层敌将应下发常驻特技');
      assert.ok(enemies.every((e) => Boolean(e.specialty)), '110 层敌将应下发专长');
    }
    {
      const { ctx, sent, accountPushes, broadcasts } = makeFakeContext(pool);
      await handleStarTowerChallenge(ctx, conn, Op.STAR_TOWER_CHALLENGE, 4);
      const res = sent[0];
      assert.equal(res.ok, true);
      const data = res.data as Record<string, unknown>;
      assert.equal(data.floor, 110);
      assert.equal(data.won, true);
      assert.equal(data.bestFloor, 110);
      assert.deepEqual(data.reward, { gold: 500_000, exp: 15_000, gift: 50 });
      assert.equal(await loadGift(pool, accountId), 1060);
      assert.equal(accountPushes.length, 1);
      assert.equal(accountPushes[0].data?.gift, 1060);
      assert.equal(broadcasts.length, 1, '110 层首通应触发全服播报');
      assert.equal(broadcasts[0].op, Op.PUSH_SERVER_BROADCAST);
      const bc = broadcasts[0].data?.broadcast as Record<string, unknown>;
      assert.equal(bc.type, 'star_tower_cleared');
      assert.equal((bc.detail as Record<string, unknown>).floor, 110);
    }

    // 4. 全部通关后再次挑战：返回 STAR_TOWER_CLEARED，礼金不变
    {
      const { ctx, sent } = makeFakeContext(pool);
      await handleStarTowerChallenge(ctx, conn, Op.STAR_TOWER_CHALLENGE, 5);
      assert.equal(sent[0].ok, false);
      assert.equal(sent[0].error?.code, 'STAR_TOWER_CLEARED');
      assert.equal(await loadGift(pool, accountId), 1060);
    }
  } finally {
    await pool.end();
  }
});
