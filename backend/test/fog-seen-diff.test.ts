import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { needsSeenSync } from '../api/src/fog-seen-diff';
import { loadFogWindow, loadFogTileDetails } from '../api/src/fog-view';
import { ensureSchema } from '../common/src/db';
import { setFogEnabledCache } from '../common/src/fog-config';
import { loadSeenWindow, syncSeenTiles, type SeenRow } from '../common/src/fog-db';
import type { TileView } from '../common/src/protocol';
import { createTempDatabase } from './season-test-db';

test('快照过滤覆盖写入字段、清理与严格超过 60 秒的边界', () => {
  const now = new Date(120_000);
  const tile = { kind:'wilderness', level:1, owner:{accountId:'a',username:'A',cityId:'c',cityName:'C'},
    facility:{kind:'watchtower', level:1}, wildFamous:false } as TileView;
  const old: SeenRow = {x:1,y:1,kind:'wilderness',level:1,ownerAccountId:'a',ownerUsername:'A',
    ownerCityId:'c',ownerCityName:'C',facilityLevel:1,wildFamous:false,seenAt:new Date(60_000)};
  assert.equal(needsSeenSync(tile, old, now),false);
  assert.equal(needsSeenSync(tile, undefined, now),true);
  for (const change of [{kind:'city'}, {level:2}, {ownerAccountId:'b'}, {ownerUsername:'B'}, {ownerCityId:'d'},
    {ownerCityName:'D'}, {facilityLevel:2}, {wildFamous:true}, {seenAt:new Date(59_999)}]) {
    assert.equal(needsSeenSync(tile, {...old,...change}, now),true,JSON.stringify(change));
  }
  const plain = {...tile,owner:null,facility:null};
  assert.equal(needsSeenSync(plain,undefined,now),false);
  assert.equal(needsSeenSync(plain,old,now),true);
  assert.equal(needsSeenSync({...plain,wildFamous:true},undefined,now),true);
  assert.equal(needsSeenSync(plain,{...old,seenAt:new Date(120_001)},now),false);
});

test('重复详情和摘要不发 DML，变化仅写必要行，晚到请求不覆盖新快照', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  const db = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'seen_diff');
  const pool = new pg.Pool({connectionString:db.url});
  const dml: string[] = [];
  const observed = { connect: async () => {
    const client = await pool.connect();
    const query = client.query.bind(client);
    const queryAndCount = (sql:string, params:unknown[]) => {
      if (/^\s*(DELETE FROM|INSERT INTO) fog_seen/i.test(sql)) {
        const n = sql.trim().startsWith('DELETE') ? (params[1] as number[]).length : JSON.parse(String(params[1])).length;
        dml.push(sql.trim().split(' ')[0] + n);
      }
      return query(sql,params);
    };
    return {query: queryAndCount, release: () => client.release()};
  }} as unknown as pg.Pool;
  try {
    await ensureSchema(pool);
    setFogEnabledCache(true);
    const [a,b] = (await pool.query("INSERT INTO accounts(username,password_hash) VALUES ('a','x'),('b','x') RETURNING id")).rows;
    const city = (await pool.query("INSERT INTO cities(account_id,name,gold,wood,food,x,y) VALUES($1,'C',1,1,1,100,100) RETURNING id",[a.id])).rows[0];
    await pool.query(`INSERT INTO world_tiles(x,y,kind,terrain,level,owner_city_id) VALUES
      (100,100,'city','plain',0,$1),(101,100,'wilderness','plain',1,NULL),(102,100,'wilderness','plain',1,$1)`,[city.id]);
    const points = [100,101,102].map(x=>({x,y:100}));
    const read = () => loadSeenWindow(pool,a.id,points);
    await loadFogWindow(observed,a.id,points);
    assert.equal((await read()).size,2);
    dml.length = 0;
    await Promise.all([loadFogTileDetails(observed,a.id,points), loadFogWindow(observed,a.id,points.slice().reverse())]);
    assert.deepEqual(dml,[]);
    await pool.query("UPDATE world_tiles SET level=2 WHERE x=102");
    await loadFogTileDetails(observed,a.id,points);
    assert.deepEqual(dml.splice(0),['INSERT1']);
    assert.equal((await read()).get('102,100')?.level,2);
    await pool.query("UPDATE fog_seen SET seen_at=now()-interval '61 seconds' WHERE x=100");
    await loadFogWindow(observed,a.id,points);
    assert.deepEqual(dml.splice(0),['INSERT1']);
    const old = new Date(Date.now()-10000);
    await pool.query('UPDATE world_tiles SET owner_city_id=NULL WHERE x=102');
    await pool.query("UPDATE cities SET name='renamed' WHERE id=$1",[city.id]);
    const client = await pool.connect();
    try {
      await syncSeenTiles(client,a.id,points,old);
      await syncSeenTiles(client,b.id,points,new Date());
    } finally { client.release(); }
    const history = await read();
    assert.equal(history.size,2);
    assert.equal(history.get('100,100')?.ownerCityName,'C');
    assert.equal((await loadSeenWindow(pool,b.id,points)).get('100,100')?.ownerCityName,'renamed');
    dml.length = 0;
    await loadFogWindow(observed,a.id,points);
    assert.deepEqual(dml,['DELETE1','INSERT1']);
    assert.equal((await read()).size,1);
    assert.equal((await read()).get('100,100')?.ownerCityName,'renamed');
  } finally {
    setFogEnabledCache(null);
    await pool.end();
    await db.drop();
  }
});
