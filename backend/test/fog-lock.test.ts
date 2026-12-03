// AISLG-286：看地图的读请求不再锁 fog_explored 行。
// 需要真实 PostgreSQL：设置 TEST_DATABASE_URL（一次性临时库，别指向开发库），否则跳过。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { setFogEnabledCache } from '../common/src/fog-config';
import { ensureFogState, readFogBits } from '../common/src/fog-db';
import { isCellExplored } from '../common/src/fog';
import { withFogRequest } from '../api/src/fog-view';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;

describe('迷雾维护先读后锁（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  let account: string;
  let city: string;
  const tag = `foglock-${Date.now()}`;

  /** 记录 SQL 的客户端包装 */
  function recording(client: pg.PoolClient, log: string[]): pg.PoolClient {
    return new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === 'query') {
          return (text: unknown, ...rest: unknown[]) => {
            log.push(typeof text === 'string' ? text : String((text as { text?: string }).text ?? ''));
            return (target.query as (...args: unknown[]) => unknown)(text, ...rest);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  async function maintain(opts: { holdLock?: boolean } = {}) {
    const raw = await pool.connect();
    const log: string[] = [];
    try {
      await raw.query('BEGIN');
      const state = await ensureFogState(recording(raw, log), account, new Date(), opts);
      await raw.query('COMMIT');
      return { state, locks: log.filter((sql) => /FOR UPDATE/i.test(sql)).length };
    } catch (err) {
      await raw.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      raw.release();
    }
  }

  async function ownWild(x: number, y: number): Promise<void> {
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id) VALUES ($1, $2, 'plain', 'wilderness', 1, $3)
       ON CONFLICT (x, y) DO UPDATE SET kind = 'wilderness', owner_city_id = EXCLUDED.owner_city_id`,
      [x, y, city],
    );
  }

  before(async () => {
    setTimeScaleCache(1);
    setFogEnabledCache(true);
    tmp = await createTempDatabase(dbUrl as string, 'fog_lock');
    pool = new pg.Pool({ connectionString: tmp.url, max: 6 });
    await ensureSchema(pool);
    account = (await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [tag])).rows[0].id as string;
    city = (await pool.query(`INSERT INTO cities (account_id, name, gold, wood, food, x, y) VALUES ($1, '主城', 0, 0, 0, 300, 300) RETURNING id`, [account])).rows[0].id as string;
  });

  after(async () => {
    setFogEnabledCache(null);
    await pool?.end();
    await tmp?.drop();
  });

  test('没有行时初始化要锁；之后无新区块不发 FOR UPDATE，并返回视野来源', async () => {
    const first = await maintain();
    assert.ok(first.locks > 0);
    assert.ok(first.state.fresh.length > 0);
    const second = await maintain();
    assert.equal(second.locks, 0, '稳定状态不加锁');
    assert.equal(second.state.fresh.length, 0);
    assert.ok(second.state.sources.length >= 1);
    assert.equal(isCellExplored(second.state.bits, 300, 300), true);
  });

  test('holdLock（Worker 路径）无新区块也要锁行', async () => {
    const held = await maintain({ holdLock: true });
    assert.ok(held.locks > 0);
  });

  test('有新区块：加锁、合并并写库；再次维护又回到无锁', async () => {
    await ownWild(700, 700);
    const grown = await maintain();
    assert.ok(grown.locks > 0);
    assert.ok(grown.state.fresh.length > 0);
    assert.equal(isCellExplored(grown.state.bits, 700, 700), true);
    const stored = await readFogBits(pool, account);
    assert.equal(isCellExplored(stored as Uint8Array, 700, 700), true);
    assert.equal((await maintain()).locks, 0);
  });

  test('两个并发维护各带新区块，不丢区块', async () => {
    await ownWild(100, 900);
    await ownWild(900, 100);
    await Promise.all([maintain(), maintain(), maintain()]);
    const stored = (await readFogBits(pool, account)) as Uint8Array;
    assert.equal(isCellExplored(stored, 100, 900), true);
    assert.equal(isCellExplored(stored, 900, 100), true);
    assert.equal(isCellExplored(stored, 700, 700), true, '旧区块仍在');
  });

  test('读请求之间不互相等锁：A 的 fn 未结束时 B 的请求能完成', async () => {
    await maintain();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const first = withFogRequest(pool, account, async () => { entered(); await gate; return 1; });
    await inside;
    const timeout = new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 3000));
    const second = withFogRequest(pool, account, async () => 2).then(() => 'done');
    const outcome = await Promise.race([second, timeout]);
    release();
    await first;
    assert.equal(outcome, 'done');
  });

  test('读请求在 fn 运行期间不持有 fog_explored 行锁', async () => {
    const out = await withFogRequest(pool, account, async (req) => {
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        await other.query(`SET LOCAL lock_timeout = '1s'`);
        await other.query(`SELECT bits FROM fog_explored WHERE account_id = $1 FOR UPDATE NOWAIT`, [req.accountId]);
        await other.query('COMMIT');
        return 'free';
      } catch {
        await other.query('ROLLBACK').catch(() => undefined);
        return 'locked';
      } finally {
        other.release();
      }
    });
    assert.equal(out, 'free');
  });
});
