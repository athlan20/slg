import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { Op } from '../common/src/protocol';
import { buffer, sqlMetric } from '../common/src/perf';
import { classifySql, waitPathOf } from '../common/src/sql-diagnostics';
import { splitSqlStatements } from '../common/src/schema-split';
import { marchStage, reportRouteException } from '../api/src/march-diagnostics';
import { applyLockWaitSample, instrumentPool, noteResponse, runTimed } from '../api/src/request-timing';
import { captureConsole, withEnv } from './diag-capture';

test('AISLG-367 建表脚本拆条：保留 dollar quote、字符串、注释中的分号', () => {
  const script = `
-- 注释里的分号 ;
SELECT 'a;b' AS value;
/* 嵌套 /* 注释 ; */ 仍在注释里 */
CREATE OR REPLACE FUNCTION f() RETURNS void AS $$
BEGIN
  PERFORM 1; -- 函数体内分号
END;
$$ LANGUAGE plpgsql;
DO $harvest_trigger$ BEGIN
  EXECUTE 'DROP TRIGGER IF EXISTS t ON x';
  EXECUTE 'CREATE TRIGGER t BEFORE DELETE ON x FOR EACH ROW EXECUTE FUNCTION f()';
END $harvest_trigger$;
`;
  const statements = splitSqlStatements(script);
  assert.equal(statements.length, 3);
  assert.match(statements[0], /SELECT 'a;b' AS value;$/);
  assert.match(statements[1], /CREATE OR REPLACE FUNCTION f\(\)[\s\S]*LANGUAGE plpgsql;$/s);
  assert.match(statements[2], /^DO \$harvest_trigger\$[\s\S]*END \$harvest_trigger\$;$/s);
});

test('AISLG-367 失败语句类别与等待锁路径只输出固定枚举', () => {
  assert.equal(classifySql(`SELECT item_truce_until FROM accounts WHERE id = $1 AND item_truce_city_id = $2`), 'account_truce_read');
  assert.equal(classifySql(`SELECT until FROM city_stratagem_effects WHERE city_id = $1 AND kind = 'ambush_all_sides'`), 'city_effect_read');
  assert.equal(classifySql(`SELECT * FROM cities WHERE id = $1 FOR UPDATE`), 'city_lock');
  assert.equal(classifySql(`SELECT * FROM world_tiles WHERE x = $1 AND y = $2 FOR UPDATE`), 'tile_lock');
  assert.equal(classifySql(`UPDATE world_tiles SET reserve = $1 WHERE x = $2`), 'tile_write');
  assert.equal(classifySql(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS signup_ip inet`), 'ddl');
  assert.equal(classifySql(`TRUNCATE world_tiles, cities`), 'truncate');
  assert.equal(waitPathOf('relation', 'accounts'), 'relation_accounts');
  assert.equal(waitPathOf('relation', 'unknown_table_name'), 'relation_other');
  assert.equal(waitPathOf('transactionid', null), 'transaction');
  assert.equal(waitPathOf('tuple', 'cities'), 'tuple_cities');
});

function fakePool(pid: number): pg.Pool {
  const client = {
    processID: pid,
    release(): void {},
    async query(): Promise<{ rows: unknown[] }> {
      return { rows: [] };
    },
  };
  return {
    totalCount: 1,
    idleCount: 0,
    waitingCount: 0,
    connect(): Promise<unknown> {
      return Promise.resolve(client);
    },
  } as unknown as pg.Pool;
}

test('AISLG-367 内部失败样本带失败语句类别与等待锁路径，不泄露异常文本/SQL/参数', async () => {
  buffer.drain();
  const pool = instrumentPool(fakePool(901));
  let logs: string[] = [];
  await withEnv({ DIAG_LOG: '1', SLOW_REQ_MS: '60000' }, async () => {
    logs = await captureConsole(async () => {
      await runTimed(Op.MARCH, 'player', pool, async () => {
        const client = await pool.connect();
        applyLockWaitSample(new Set([901]), 200, new Map([[901, 'relation_accounts']]));
        applyLockWaitSample(new Set([901]), 50, new Map([[901, 'relation_accounts']]));
        marchStage('check');
        const err = Object.assign(new pg.DatabaseError('deadlock detected private detail', 0, 'error'), { code: '40P01' });
        sqlMetric(
          `SELECT item_truce_until FROM accounts WHERE id = $1 AND item_truce_city_id = $2 AND item_truce_until > clock_timestamp()`,
          120,
          err,
        );
        reportRouteException(Op.MARCH, err);
        noteResponse({ ok: false, error: { code: 'INTERNAL' } });
        client.release();
      }, 'agent');
      await runTimed(Op.MARCH, 'player', pool, async () => {
        const client = await pool.connect();
        applyLockWaitSample(new Set([901]), 100);
        marchStage('check');
        const err = Object.assign(new pg.DatabaseError('deadlock detected private detail', 0, 'error'), { code: '40P01' });
        sqlMetric(`SELECT until FROM city_stratagem_effects WHERE city_id = $1`, 80, err);
        reportRouteException(Op.MARCH, err);
        noteResponse({ ok: false, error: { code: 'INTERNAL' } });
        client.release();
      }, 'agent');
    });
  });
  const rows = buffer.drain();
  const row = rows.find((item) => item.op === 'march');
  assert.ok(row, '应生成 march 分钟行');
  assert.equal(row.metrics.internal_stage_check.sum, 2);
  assert.equal(row.metrics.internal_reason_database.sum, 2);
  assert.equal(row.metrics.internal_sql_account_truce_read.sum, 1);
  assert.equal(row.metrics.internal_sql_city_effect_read.sum, 1);
  assert.equal(row.metrics.internal_wait_ms_relation_accounts.sum, 250);
  assert.equal(row.metrics.internal_wait_ms_unclassified.sum, 100);
  assert.equal(row.internal_samples.length, 2);
  assert.equal(row.internal_samples[0].internal_sql_account_truce_read, 1);
  assert.equal(row.internal_samples[0].internal_wait_ms_relation_accounts, 250);
  const serialized = JSON.stringify(rows);
  assert.doesNotMatch(serialized, /deadlock detected|private detail|item_truce_until|city_stratagem_effects|clock_timestamp/);
  assert.doesNotMatch(logs.join(' '), /deadlock detected|private detail|item_truce_until|city_stratagem_effects/);
});
