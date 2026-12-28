import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { redeemCode } from '../common/src/redeem-db';
import { createTempDatabase } from './season-test-db';

const url = process.env.TEST_DATABASE_URL;

async function withLegacyDb(run: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const db = await createTempDatabase(url!, 'unique_upgrade');
  const pool = new pg.Pool({ connectionString: db.url });
  try {
    await ensureSchema(pool);
    await pool.query("INSERT INTO accounts(username) VALUES ('first'), ('second')");
    await run(pool);
  } finally {
    await pool.end();
    await db.drop();
  }
}

// 仅让指定的建索引语句在 PostgreSQL 内失败，不要求测试账号有创建事件触发器的超级用户权限。
// 其余 DDL、咨询锁和事务边界全部沿用 ensureSchema。
async function failIndex(pool: pg.Pool, index: string): Promise<void> {
  const failingPool = {
    async connect() {
      const client = await pool.connect();
      return {
        query(sql: string, args?: unknown[]) {
          if (sql.includes('CREATE UNIQUE INDEX IF NOT EXISTS ' + index + ' ')) {
            return client.query(sql.replace(/ ON \w+/, ' ON missing_test_table_367'));
          }
          return client.query(sql, args);
        },
        release: () => client.release(),
      };
    },
  };
  await assert.rejects(ensureSchema(failingPool as unknown as pg.Pool), {
    code: '42P01', message: /missing_test_table_367/,
  });
}

test('AISLG-367 通用码索引创建中断仍防止重复领元宝，重启后只放宽一次性码', { skip: !url }, async () => {
  await withLegacyDb(async (pool) => {
    await pool.query(`
      DROP INDEX uq_redeem_claims_shared_account;
      ALTER TABLE redeem_claims ADD CONSTRAINT redeem_claims_batch_account_key UNIQUE(batch_id, account_id);
      INSERT INTO redeem_batches(name,kind,rewards,max_redemptions) VALUES ('test','shared','{"ingot":100}',10);
      INSERT INTO redeem_codes(code,batch_id) SELECT 'AAAAAAAAAAAAAAAA',id FROM redeem_batches;
    `);
    const accountId = (await pool.query("SELECT id FROM accounts WHERE username='first'")).rows[0].id;
    const redeem = () => redeemCode(pool, { accountId, code: 'AAAAAAAAAAAAAAAA' });
    assert.ok((await redeem()).ok);
    await failIndex(pool, 'uq_redeem_claims_shared_account');
    for (const retry of [false, true]) {
      if (retry) await ensureSchema(pool);
      assert.deepEqual(await redeem(), { ok: false, code: 'CODE_BATCH_CLAIMED' });
      const balance = await pool.query('SELECT ingot FROM accounts WHERE id=$1', [accountId]);
      assert.equal(Number(balance.rows[0].ingot), 100);
    }
    await pool.query(`
      INSERT INTO redeem_batches(name,kind,rewards) VALUES ('single','single','{"ingot":100}');
      INSERT INTO redeem_codes(code,batch_id)
      SELECT code,id FROM redeem_batches CROSS JOIN (VALUES ('BBBBBBBBBBBBBBBB'),('CCCCCCCCCCCCCCCC')) v(code)
      WHERE kind='single';
    `);
    for (const code of ['BBBBBBBBBBBBBBBB', 'CCCCCCCCCCCCCCCC']) {
      assert.ok((await redeemCode(pool, { accountId, code })).ok);
    }
  });
});

test('AISLG-367 名将索引创建中断仍限制唯一归属，重启后在野名将可以分属不同账号', { skip: !url }, async () => {
  await withLegacyDb(async (pool) => {
    await pool.query(`
      DROP INDEX uq_famous_heroes_sole_owner;
      ALTER TABLE famous_heroes DROP CONSTRAINT famous_heroes_pkey, ADD PRIMARY KEY(name);
      INSERT INTO account_heroes(account_id,name,famous,lead,force,wit)
      SELECT id,'unique',true,50,50,50 FROM accounts;
      INSERT INTO famous_heroes(name,source,hero_id,owner_account_id)
      SELECT h.name,'faction',h.id,h.account_id FROM account_heroes h JOIN accounts a ON a.id=h.account_id
      WHERE a.username='first';
    `);
    await failIndex(pool, 'uq_famous_heroes_sole_owner');
    for (const retry of [false, true]) {
      if (retry) await ensureSchema(pool);
      const duplicate = await pool.query(`
        INSERT INTO famous_heroes(name,source,hero_id,owner_account_id)
        SELECT h.name,'faction',h.id,h.account_id FROM account_heroes h JOIN accounts a ON a.id=h.account_id
        WHERE a.username='second' ON CONFLICT DO NOTHING
      `);
      assert.equal(duplicate.rowCount, 0);
    }
    const wild = await pool.query(`
      WITH heroes AS (
        INSERT INTO account_heroes(account_id,name,famous,lead,force,wit)
        SELECT id,'wild',true,50,50,50 FROM accounts RETURNING *
      )
      INSERT INTO famous_heroes(name,source,hero_id,owner_account_id)
      SELECT name,'wild',id,account_id FROM heroes
    `);
    assert.equal(wild.rowCount, 2);
    await ensureSchema(pool);
  });
});
