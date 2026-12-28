import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { Op } from '../common/src/protocol';
import { setTimeScaleCache } from '../common/src/time-scale';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import type { ConnInfo } from '../api/src/connections';
import { createTempDatabase } from './season-test-db';

/**
 * AISLG-367：启动建表（ensureSchema）与出征前置校验并发。
 * 用真正的多语句建表脚本，在 accounts 之后的 google/oauth 语句上人为暂停，
 * 让 MARCH 先进入前置校验并等待 accounts；随后放行建表脚本走到 cities，
 * 复现「MARCH 持 cities 行锁等 accounts 表锁，建表事务持 accounts 表锁等 cities」的锁环。
 * 修复后建表语句逐条提交，不再跨表持有 ACCESS EXCLUSIVE，MARCH 正常成功且只扣一次兵与资源。
 */
test('AISLG-367 启动建表与出征前置校验并发不构成死锁，扣兵/资源/事件只提交一次', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const db = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'march_precheck');
  const setup = new pg.Pool({ connectionString: db.url, max: 4, application_name: 'test-setup' });
  const apiPool = new pg.Pool({ connectionString: db.url, max: 2, application_name: 'test-march-api' });
  const ddlPool = new pg.Pool({ connectionString: db.url, max: 2, application_name: 'test-ensure-schema' });
  const gatePool = new pg.Pool({ connectionString: db.url, max: 1, application_name: 'test-gate' });
  let gate: pg.PoolClient | undefined;
  try {
    setTimeScaleCache(1);
    await ensureSchema(setup);
    const accountId = (await setup.query(
      `INSERT INTO accounts(username,password_hash) VALUES ('precheck-lock','x') RETURNING id`,
    )).rows[0].id as string;
    const homeId = (await setup.query(
      `INSERT INTO cities(account_id,name,gold,wood,food,stone,iron,x,y)
       VALUES ($1,'主城',1000,1000,1000,100,100,300,300) RETURNING id`,
      [accountId],
    )).rows[0].id as string;
    const destId = (await setup.query(
      `INSERT INTO cities(account_id,name,gold,wood,food,stone,iron,x,y)
       VALUES ($1,'分城',1000,1000,1000,100,100,302,300) RETURNING id`,
      [accountId],
    )).rows[0].id as string;
    await setup.query(
      `INSERT INTO city_buildings(city_id,kind,level)
       VALUES ($1,'government',5),($1,'parade_ground',5),($2,'government',1)`,
      [homeId, destId],
    );
    await setup.query(
      `INSERT INTO city_army(city_id,troop,count) VALUES ($1,'militia',50)`,
      [homeId],
    );
    await setup.query(
      `INSERT INTO world_tiles(x,y,terrain,kind,level,owner_city_id) VALUES
       (300,300,'plain','city',0,$1),(302,300,'plain','city',0,$2),(301,300,'plain','wilderness',1,NULL)`,
      [homeId, destId],
    );

    // 人为把建表脚本停在 accounts 之后、cities 之前：oauth_identities 的 SELECT/INSERT 需要该表访问锁。
    gate = await gatePool.connect();
    const gatePid = (gate as unknown as { processID: number }).processID;
    await gate.query('BEGIN');
    await gate.query('LOCK TABLE oauth_identities IN ACCESS EXCLUSIVE MODE');

    const ddlResult = ensureSchema(ddlPool).then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    );
    let ddlPid = 0;
    for (let i = 0; i < 300; i += 1) {
      const r = await setup.query(
        `SELECT pid FROM pg_stat_activity
         WHERE datname = current_database() AND application_name = 'test-ensure-schema'
           AND $1 = ANY(pg_blocking_pids(pid)) LIMIT 1`,
        [gatePid],
      );
      if (r.rowCount) {
        ddlPid = Number((r.rows[0] as { pid: number }).pid);
        break;
      }
      await delay(10);
    }
    assert.ok(ddlPid > 0, 'ensureSchema 应停在 accounts 之后、cities 之前的建表语句');

    type Frame = { ok?: boolean; error?: { code?: string }; data?: Record<string, unknown> };
    const frames: Frame[] = [];
    const ctx = {
      pool: apiPool,
      registry: {
        send: (_conn: unknown, frame: Frame) => frames.push(frame),
        broadcast: () => 0,
      },
    } as unknown as HandlerContext;
    let settled = false;
    const marchPromise = handleMessage(
      ctx,
      { accountId, role: 'player' } as ConnInfo,
      JSON.stringify({
        op: Op.MARCH,
        seq: 1,
        data: { x: 302, y: 300, task: 'transport', cargo: { wood: 10 }, troops: { militia: 5 } },
      }),
    ).then(() => {
      settled = true;
      return frames.at(-1);
    });
    let marchWaitedOnDdl = false;
    for (let i = 0; i < 300 && !settled; i += 1) {
      const r = await setup.query(
        `SELECT pid FROM pg_stat_activity
         WHERE datname = current_database() AND application_name = 'test-march-api'
           AND $1 = ANY(pg_blocking_pids(pid)) LIMIT 1`,
        [ddlPid],
      );
      if (r.rowCount) {
        marchWaitedOnDdl = true;
        break;
      }
      await delay(10);
    }
    // 放行建表脚本：若 MARCH 已先等 accounts，建表脚本到 cities 时形成锁环（旧实现会由 MARCH 报 40P01）。
    await gate.query('ROLLBACK');
    gate.release();
    gate = undefined;

    const frame = await marchPromise;
    const ddl = await ddlResult;
    assert.equal(ddl.ok, true, ddl.ok ? '' : `ensureSchema 失败：${String((ddl.err as { code?: string })?.code)}`);
    assert.equal(marchWaitedOnDdl || frame?.ok === true, true);
    assert.equal(frame?.ok, true, `并发建表期间 MARCH 应成功，实际为 ${JSON.stringify(frame)}`);

    const army = await setup.query(
      `SELECT count FROM city_army WHERE city_id = $1 AND troop = 'militia'`, [homeId],
    );
    assert.equal(Number(army.rows[0].count), 45, '只扣一次 5 兵');
    const city = await setup.query(`SELECT wood FROM cities WHERE id = $1`, [homeId]);
    assert.equal(Number(city.rows[0].wood), 990, '只扣一次 10 木（无木产建筑，生产不足 1）');
    const marches = await setup.query(
      `SELECT purpose, cargo FROM marches WHERE from_city_id = $1`, [homeId],
    );
    assert.equal(marches.rowCount, 1);
    assert.equal(marches.rows[0].purpose, 'transport');
    assert.equal(Number(marches.rows[0].cargo.wood), 10);
    const events = await setup.query(
      `SELECT type, detail FROM events WHERE account_id = $1 AND type = 'march_started'`, [accountId],
    );
    assert.equal(events.rowCount, 1);
    assert.equal(events.rows[0].detail.purpose, 'transport');
    assert.equal(Number(events.rows[0].detail.cargo.wood), 10);
  } finally {
    if (gate) {
      await gate.query('ROLLBACK').catch(() => undefined);
      gate.release(true);
    }
    await Promise.all([setup.end(), apiPool.end(), ddlPool.end(), gatePool.end()]);
    await db.drop();
  }
});
