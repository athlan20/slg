// AISLG-330：隔离压测夹具：在专用临时库中创建不同城数 / 幕僚令张数的账号与分城。
// 不输出账号令牌或密码；账号不设密码，仅用随机 Agent 令牌登录。

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { insertAccountWithCity } from '../api/src/auth';
import { INITIAL_POPULATION, INITIAL_RESOURCES } from '../common/src/rules';
import type { PollFixtureAccount } from './bench-poll-config';

interface FixtureCombo {
  cities: number;
  orders: number;
}

export interface PollFixtureSet {
  accounts: Map<string, PollFixtureAccount>;
  probe: PollFixtureAccount;
}

export async function seedPollFixture(
  db: pg.Pool,
  cityCounts: readonly number[],
  orderCounts: readonly number[],
  tag: string,
): Promise<PollFixtureSet> {
  const combos: FixtureCombo[] = [];
  for (const cities of cityCounts) {
    for (const orders of orderCounts) {
      combos.push({ cities, orders });
    }
  }
  const extraTotal = combos.reduce((sum, combo) => sum + Math.max(0, combo.cities - 1), 0);
  // 不做 ORDER BY：world_tiles 有 100 万行，排序会明显拖慢夹具准备；取任意空闲格即可。
  const freeTiles = await db.query<{ x: number; y: number }>(`
    SELECT x, y FROM world_tiles
    WHERE kind = 'wilderness' AND owner_city_id IS NULL AND npc IS NULL
      AND faction_lair IS NULL AND wild_hero IS NULL
    LIMIT $1`, [extraTotal + 64]);
  assert.ok(freeTiles.rows.length >= extraTotal, `空闲地块不足：需要 ${extraTotal}，仅找到 ${freeTiles.rows.length}`);

  const fixtures = new Map<string, PollFixtureAccount>();
  let cursor = 0;
  const create = async (combo: FixtureCombo, username: string): Promise<PollFixtureAccount> => {
    const client = await db.connect();
    let accountId = '';
    try {
      await client.query('BEGIN');
      const account = await insertAccountWithCity(client, { username, passwordHash: null, signupIp: null });
      accountId = account.id;
      const tokenRes = await client.query<{ token: string }>(
        `SELECT token FROM agent_tokens WHERE account_id = $1`, [accountId],
      );
      const token = tokenRes.rows[0]?.token;
      assert.ok(token, '账号缺少 Agent 令牌');

      const extra = Math.max(0, combo.cities - 1);
      const slices = freeTiles.rows.slice(cursor, cursor + extra);
      cursor += extra;
      const extraIds: string[] = [];
      for (let i = 0; i < extra; i += 1) {
        const spot = slices[i];
        const inserted = await client.query<{ id: string }>(`
          INSERT INTO cities (account_id, name, gold, wood, food, stone, iron, population, created_at, x, y)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
                  now() + make_interval(secs => $9::double precision / 1000), $10, $11)
          RETURNING id`, [
          accountId, `分城${i + 1}`,
          INITIAL_RESOURCES.gold, INITIAL_RESOURCES.wood, INITIAL_RESOURCES.food,
          INITIAL_RESOURCES.stone, INITIAL_RESOURCES.iron, INITIAL_POPULATION,
          i + 1, spot.x, spot.y,
        ]);
        extraIds.push(inserted.rows[0].id);
      }
      if (extraIds.length > 0) {
        await client.query(
          `INSERT INTO city_buildings (city_id, kind, level)
           SELECT unnest($1::uuid[]), 'government', 1`, [extraIds],
        );
        const updated = await client.query(
          `UPDATE world_tiles wt
           SET kind = 'city', level = 0, owner_city_id = m.city_id, npc = NULL
           FROM (SELECT unnest($1::uuid[]) AS city_id, unnest($2::int[]) AS x, unnest($3::int[]) AS y) m
           WHERE wt.x = m.x AND wt.y = m.y
             AND wt.kind = 'wilderness' AND wt.owner_city_id IS NULL`,
          [extraIds, slices.map((s) => s.x), slices.map((s) => s.y)],
        );
        assert.equal(updated.rowCount, extraIds.length, '分城地块占位数量不一致');
      }
      await client.query(
        `UPDATE accounts
         SET agent_slot_count = $2,
             agent_slot_until = CASE WHEN $2::int > 0 THEN now() + interval '7 days' ELSE NULL END
         WHERE id = $1`, [accountId, combo.orders],
      );
      const cityRes = await client.query<{ id: string }>(
        `SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at, id`, [accountId],
      );
      assert.equal(cityRes.rows.length, combo.cities, '城池数量与夹具配置不一致');
      await client.query('COMMIT');
      return {
        cities: combo.cities,
        orders: combo.orders,
        accountId,
        username,
        token,
        cityIds: cityRes.rows.map((row) => row.id),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  };

  for (const combo of combos) {
    const username = `p330_${tag}_c${combo.cities}_o${combo.orders}`;
    fixtures.set(`${combo.cities}:${combo.orders}`, await create(combo, username));
  }
  const probe = await create({ cities: 1, orders: 0 }, `p330_${tag}_probe`);
  return { accounts: fixtures, probe };
}

export function fixtureTag(): string {
  return randomBytes(4).toString('hex');
}
