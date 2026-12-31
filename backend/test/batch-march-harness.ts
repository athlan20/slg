// AISLG-393 临时 PostgreSQL 测试辅助：建库、SQL/连接池打点与基础账号城池/野地造数。

import assert from 'node:assert/strict';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import type { ResponseFrame } from '../common/src/protocol';
import { setFogEnabledCache } from '../common/src/fog-config';
import { setFactionEnabledCache } from '../common/src/faction-config';
import { setTimeScaleCache } from '../common/src/time-scale';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import { setMaintenanceCacheForTest } from '../api/src/maintenance-gate';
import { rememberAgentSlot } from '../api/src/agent-quota';
import type { ConnInfo } from '../api/src/connections';
import { createTempDatabase } from './season-test-db';

export interface SqlTracker {
  writeQueries: string[];
  readQueries: string[];
  writeCheckouts: number;
  readCheckouts: number;
  onWriteQuery?: (sql: string, values: unknown[], query: Promise<pg.QueryResult>) => void;
  reset: () => void;
}

function instrumentPool(pool: pg.Pool, side: 'write' | 'read', tracker: SqlTracker): void {
  const origQuery = pool.query.bind(pool);
  const origConnect = pool.connect.bind(pool);
  (pool as unknown as { query: typeof pool.query }).query = ((...args: unknown[]) => {
    const first = args[0];
    const sql = typeof first === 'string' ? first : (first as { text?: string } | undefined)?.text ?? '';
    (side === 'write' ? tracker.writeQueries : tracker.readQueries).push(sql);
    return (origQuery as (...a: unknown[]) => unknown)(...args);
  }) as typeof pool.query;
  (pool as unknown as { connect: typeof pool.connect }).connect = ((...args: unknown[]) => {
    if (typeof args[0] === 'function') return (origConnect as (...a: unknown[]) => unknown)(...args);
    if (side === 'write') tracker.writeCheckouts += 1;
    else tracker.readCheckouts += 1;
    return (origConnect as () => Promise<pg.PoolClient>)().then((client) => {
      const oq = client.query.bind(client);
      const or = client.release.bind(client);
      (client as unknown as { query: typeof client.query }).query = ((...qa: unknown[]) => {
        const first = qa[0];
        const sql = typeof first === 'string' ? first : (first as { text?: string } | undefined)?.text ?? '';
        (side === 'write' ? tracker.writeQueries : tracker.readQueries).push(sql);
        const query = (oq as (...a: unknown[]) => Promise<pg.QueryResult>)(...qa);
        if (side === 'write' && tracker.onWriteQuery) {
          const values = typeof first === 'string' ? qa[1] : (first as pg.QueryConfig | undefined)?.values;
          tracker.onWriteQuery(sql, (values as unknown[] | undefined) ?? [], query);
        }
        return query;
      }) as typeof client.query;
      (client as unknown as { release: typeof client.release }).release = ((err?: Error | boolean) => {
        (client as unknown as { query: typeof client.query }).query = oq;
        (client as unknown as { release: typeof client.release }).release = or;
        return or(err);
      }) as typeof client.release;
      return client;
    });
  }) as typeof pool.connect;
}

export interface BatchMarchHarness {
  setupPool: pg.Pool;
  writePool: pg.Pool;
  readPool: pg.Pool;
  tracker: SqlTracker;
  send: (
    accountId: string,
    op: number,
    data?: Record<string, unknown>,
    role?: 'agent' | 'player',
  ) => Promise<{ frame: ResponseFrame; pushes: unknown[] }>;
  close: () => Promise<void>;
}

export async function createBatchMarchHarness(label: string): Promise<BatchMarchHarness> {
  const tmp = await createTempDatabase(process.env.TEST_DATABASE_URL!, label);
  const setupPool = new pg.Pool({ connectionString: tmp.url, max: 6 });
  const writePool = new pg.Pool({ connectionString: tmp.url, max: 6 });
  const readPool = new pg.Pool({ connectionString: tmp.url, max: 4 });
  const tracker: SqlTracker = {
    writeQueries: [],
    readQueries: [],
    writeCheckouts: 0,
    readCheckouts: 0,
    reset() {
      tracker.writeQueries.length = 0;
      tracker.readQueries.length = 0;
      tracker.writeCheckouts = 0;
      tracker.readCheckouts = 0;
    },
  };
  instrumentPool(writePool, 'write', tracker);
  instrumentPool(readPool, 'read', tracker);
  await ensureSchema(setupPool);
  setFogEnabledCache(false);
  setFactionEnabledCache(false);
  setTimeScaleCache(1);
  setMaintenanceCacheForTest(false);
  await setupPool.query(
    `INSERT INTO settings (key, value) VALUES ('time_scale', '1')
     ON CONFLICT (key) DO UPDATE SET value = '1'`,
  );

  const send: BatchMarchHarness['send'] = async (accountId, op, data, role = 'agent') => {
    rememberAgentSlot(accountId, 3, null);
    const frames: ResponseFrame[] = [];
    const pushes: unknown[] = [];
    const conn = { accountId, role, connectedAt: new Date() } as ConnInfo;
    const ctx = {
      pool: writePool,
      readPool,
      passwordDisabledHosts: new Set<string>(),
      registry: {
        send(_: ConnInfo, frame: ResponseFrame) { frames.push(frame); },
        broadcast(_acc: string, frame: unknown) { pushes.push(frame); },
      },
    } as unknown as HandlerContext;
    await handleMessage(ctx, conn, JSON.stringify({ op, seq: 1, data }));
    assert.equal(frames.length, 1, `expected 1 response frame for op ${op}, got ${frames.length}`);
    return { frame: frames[0], pushes };
  };

  return {
    setupPool,
    writePool,
    readPool,
    tracker,
    send,
    close: async () => {
      await Promise.all([setupPool.end(), writePool.end(), readPool.end()]);
      await tmp.drop();
    },
  };
}

export async function seedAccountCity(
  pool: pg.Pool,
  name: string,
  x: number,
  y: number,
  opts: { gov?: number; parade?: number; militia?: number; archer?: number } = {},
): Promise<{ accountId: string; cityId: string }> {
  const gov = opts.gov ?? 5;
  const parade = opts.parade ?? 5;
  const accId = (await pool.query(
    `INSERT INTO accounts (username, password_hash, newbie_until)
     VALUES ($1, 'x', now() - interval '1 day') RETURNING id`,
    [name],
  )).rows[0].id as string;
  const cityId = (await pool.query(
    `INSERT INTO cities (account_id, name, x, y, gold, wood, food, stone, iron, settled_at)
     VALUES ($1, $2, $3, $4, 100000, 100000, 100000, 100000, 100000, now()) RETURNING id`,
    [accId, `${name}_city`, x, y],
  )).rows[0].id as string;
  await pool.query(
    `INSERT INTO world_tiles (x, y, kind, terrain, level, owner_city_id)
     VALUES ($1, $2, 'city', 'plain', 1, $3)
     ON CONFLICT (x, y) DO UPDATE SET kind = 'city', owner_city_id = $3, npc = NULL`,
    [x, y, cityId],
  );
  await pool.query(
    `INSERT INTO city_buildings (city_id, kind, level) VALUES ($1, 'government', $2), ($1, 'parade_ground', $3)
     ON CONFLICT (city_id, kind) DO UPDATE SET level = EXCLUDED.level`,
    [cityId, gov, parade],
  );
  if ((opts.militia ?? 0) > 0) {
    await pool.query(`INSERT INTO city_army (city_id, troop, count) VALUES ($1, 'militia', $2)`, [cityId, opts.militia]);
  }
  if ((opts.archer ?? 0) > 0) {
    await pool.query(`INSERT INTO city_army (city_id, troop, count) VALUES ($1, 'archer', $2)`, [cityId, opts.archer]);
  }
  return { accountId: accId, cityId };
}

export async function seedWildernessRange(pool: pg.Pool, coords: Array<{ x: number; y: number }>, level = 1): Promise<void> {
  if (coords.length === 0) return;
  await pool.query(
    `INSERT INTO world_tiles (x, y, kind, terrain, level)
     SELECT x, y, 'wilderness', 'forest', $3
     FROM unnest($1::int[], $2::int[]) AS t(x, y)
     ON CONFLICT (x, y) DO UPDATE SET kind = 'wilderness', owner_city_id = NULL, npc = NULL, plundered_at = NULL, wild_hero = NULL`,
    [coords.map((c) => c.x), coords.map((c) => c.y), level],
  );
}
