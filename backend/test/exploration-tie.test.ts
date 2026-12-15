// AISLG-325：探索榜同探索度改为按先达到时刻排序（不再按昵称字典序）。
// 覆盖：探索榜同区块数（含 100%）先达到者在前；recordMarchExploration 无新探索区块时不改写
// fog_explored（不改 reached_at）；存量 reached_at IS NULL 的幂等回填。需 TEST_DATABASE_URL，否则跳过。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { setFogEnabledCache } from '../common/src/fog-config';
import { setTimeScaleCache } from '../common/src/time-scale';
import { FOG_BITMAP_BYTES, FOG_CHUNK_COUNT, newFogBits, setChunkExplored, type VisionSource } from '../common/src/fog';
import { ensureFogState, ownVisionSources } from '../common/src/fog-db';
import { recordMarchExploration, type ExplorationTrip } from '../common/src/fog-record';
import { compareLeaderboardRows, refreshLeaderboards } from '../worker/src/leaderboard-tick';
import { createTempDatabase, type TempDatabase } from './season-test-db';

describe('探索榜同分排序（纯函数，无需数据库）', () => {
  test('同区块数按 tie_at 先者在前，不受昵称字典序影响', () => {
    const row = (username: string, value: number, reachedAt: number) => ({
      account_id: username,
      username,
      city_name: '城',
      value,
      agent_model: null,
      tie_at: reachedAt,
    });
    const sorted = [row('aaa', 100, 200), row('zzz', 100, 100), row('mmm', 100, 150)].sort(compareLeaderboardRows);
    assert.deepEqual(sorted.map((r) => r.username), ['zzz', 'mmm', 'aaa']);
  });
});

const dbUrl = process.env.TEST_DATABASE_URL;

describe('探索榜先达到时刻（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let tmp: TempDatabase;
  let pool: pg.Pool;
  let counter = 0;
  const tag = `tie${Date.now()}`;

  async function withTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async function mkAccount(name: string): Promise<string> {
    counter += 1;
    const res = await pool.query(
      `INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`,
      [`${tag}-${name}-${counter}`],
    );
    return res.rows[0].id as string;
  }

  async function mkCity(accountId: string, x: number, y: number): Promise<string> {
    const res = await pool.query(
      `INSERT INTO cities (account_id, name, gold, wood, food, stone, iron, x, y) VALUES ($1, $2, 1000, 1000, 1000, 1000, 1000, $3, $4) RETURNING id`,
      [accountId, `${tag}-城`, x, y],
    );
    return res.rows[0].id as string;
  }

  before(async () => {
    setTimeScaleCache(1);
    tmp = await createTempDatabase(dbUrl as string, 'explore_tie');
    pool = new pg.Pool({ connectionString: tmp.url, max: 4 });
    await ensureSchema(pool);
  });

  after(async () => {
    setFogEnabledCache(null);
    await pool?.end();
    await tmp?.drop();
  });

  test('探索榜同区块数（含 100%）时，先达到（reached_at 更早）的账号排在前面，不受昵称字典序影响', async () => {
    setFogEnabledCache(true);
    // 昵称字典序：z 在 a 之后；达到时刻：z 更早 → z 必须排第一
    const z = await mkAccount('z');
    const a = await mkAccount('a');
    await mkCity(z, 100, 100);
    await mkCity(a, 101, 100);
    const full = Buffer.alloc(FOG_BITMAP_BYTES, 0xff);
    await pool.query(
      `INSERT INTO fog_explored (account_id, bits, updated_at, reached_at)
       VALUES ($1, $3, $4, $4), ($2, $3, $5, $5)`,
      [z, a, full, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-02T00:00:00Z')],
    );
    // 再加一组同探索度但非 100% 的账号：先达到者昵称字典序靠后
    const p = await mkAccount('a-partial');
    const q = await mkAccount('z-partial');
    await mkCity(p, 102, 100);
    await mkCity(q, 103, 100);
    const partial = newFogBits();
    for (let i = 0; i < FOG_CHUNK_COUNT; i += 1) {
      if (i < 3) {
        setChunkExplored(partial, i);
      }
    }
    const partialBuf = Buffer.from(partial);
    await pool.query(
      `INSERT INTO fog_explored (account_id, bits, updated_at, reached_at)
       VALUES ($1, $3, $4, $4), ($2, $3, $5, $5)`,
      [q, p, partialBuf, new Date('2026-02-01T00:00:00Z'), new Date('2026-02-02T00:00:00Z')],
    );
    await refreshLeaderboards(pool);
    const rows = (
      await pool.query(
        `SELECT account_id, username, value FROM leaderboard_snapshots
         WHERE kind = 'exploration' AND account_id = ANY($1::uuid[]) ORDER BY rank`,
        [[z, a, p, q]],
      )
    ).rows as Array<{ account_id: string; username: string; value: string | number }>;
    const rankOf = (id: string): number => rows.findIndex((row) => row.account_id === id);
    assert.equal(Number(rows[rankOf(z)].value), 10000, '100% 满探索');
    assert.equal(Number(rows[rankOf(a)].value), 10000, '100% 满探索');
    assert.ok(rankOf(z) < rankOf(a), 'z 更早达到，排在 a 前面（不吃昵称字典序）');
    assert.equal(Number(rows[rankOf(p)].value), 3, '非 100% 同探索度口径一致');
    assert.ok(rankOf(q) < rankOf(p), 'z-partial 更早达到，排在 a-partial 前面');
    // 其他榜仍可正常兜底（同一批数据里未给 tie_at 的行不报错）
    assert.ok(rows.every((row) => row.username.startsWith(tag)));
  });

  test('recordMarchExploration 在无新探索区块时不再更新 fog_explored（不改写 reached_at）', async () => {
    setFogEnabledCache(true);
    const acc = await mkAccount('stable');
    const city = await mkCity(acc, 500, 500);
    // 初始化开局位图（含主城视野），随后把 reached_at / updated_at 设为很早
    await withTx((client) => ensureFogState(client, acc, new Date()));
    const old = new Date('2020-01-01T00:00:00Z');
    await pool.query(`UPDATE fog_explored SET reached_at = $2, updated_at = $2 WHERE account_id = $1`, [acc, old]);
    const trip: ExplorationTrip = {
      marchId: '00000000-0000-4000-8000-000000000010',
      accountId: acc,
      fromCityId: city,
      homeX: 500,
      homeY: 500,
      targetX: 500,
      targetY: 500,
      troops: { militia: 1 },
    };
    const result = await withTx((client) => recordMarchExploration(client, trip, 1, new Date()));
    assert.equal(result.freshChunks, 0, '目标在已探索范围内，没有新区块');
    const row = (await pool.query(`SELECT reached_at, updated_at FROM fog_explored WHERE account_id = $1`, [acc])).rows[0] as {
      reached_at: Date;
      updated_at: Date;
    };
    assert.equal(row.reached_at.getTime(), old.getTime(), 'reached_at 未被覆写');
    assert.equal(row.updated_at.getTime(), old.getTime(), 'updated_at 未被刷新');

    // 有新区块时才更新 reached_at
    const trip2: ExplorationTrip = { ...trip, marchId: '00000000-0000-4000-8000-000000000011', targetX: 580, targetY: 500 };
    const result2 = await withTx((client) => recordMarchExploration(client, trip2, 1, new Date()));
    assert.ok(result2.freshChunks > 0, '走出已探索范围产生新区块');
    const after = (await pool.query(`SELECT reached_at, updated_at FROM fog_explored WHERE account_id = $1`, [acc])).rows[0] as {
      reached_at: Date;
      updated_at: Date;
    };
    assert.ok(after.reached_at.getTime() > old.getTime(), '有新区块时 reached_at 刷新为当前时刻');
    // 确保源视野口径稳定（防止意外回归到无主城）
    const sources: VisionSource[] = await ownVisionSources(pool, acc);
    assert.ok(sources.length >= 1);
  });

  test('存量 reached_at IS NULL 回填：优先取最新 exploration_report 时间，无事件回落 updated_at', async () => {
    const withEvents = await mkAccount('backfill-events');
    const noEvents = await mkAccount('backfill-none');
    const bits = Buffer.alloc(FOG_BITMAP_BYTES, 0);
    const updated = new Date('2020-03-04T05:06:07Z');
    await pool.query(
      `INSERT INTO fog_explored (account_id, bits, updated_at, reached_at)
       VALUES ($1, $3, $4, NULL), ($2, $3, $5, NULL)`,
      [withEvents, noEvents, bits, updated, new Date('2019-07-08T09:10:11Z')],
    );
    await pool.query(
      `INSERT INTO events (account_id, type, created_at) VALUES ($1, 'exploration_report', $2), ($1, 'exploration_report', $3), ($1, 'build_completed', $4)`,
      [withEvents, new Date('2021-01-01T00:00:00Z'), new Date('2021-06-01T00:00:00Z'), new Date('2022-01-01T00:00:00Z')],
    );
    // 再跑一次 ensureSchema 触发幂等迁移回填
    await ensureSchema(pool);
    const eventRow = (await pool.query(`SELECT reached_at FROM fog_explored WHERE account_id = $1`, [withEvents])).rows[0] as {
      reached_at: Date;
    };
    const noneRow = (await pool.query(`SELECT reached_at, updated_at FROM fog_explored WHERE account_id = $1`, [noEvents])).rows[0] as {
      reached_at: Date;
      updated_at: Date;
    };
    assert.equal(eventRow.reached_at.getTime(), new Date('2021-06-01T00:00:00Z').getTime(), '取最新 exploration_report 时刻');
    assert.equal(noneRow.reached_at.getTime(), noneRow.updated_at.getTime(), '无事件时回落 updated_at');
  });
});
