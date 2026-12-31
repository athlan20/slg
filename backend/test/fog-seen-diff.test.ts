import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { needsSeenSync } from '../api/src/fog-seen-diff';
import { loadFogWindow, loadFogTileDetails, loadFogTileDetail } from '../api/src/fog-view';
import { resetOwnVisionCache } from '../api/src/fog-vision-cache';
import { ensureSchema } from '../common/src/db';
import { setFogEnabledCache } from '../common/src/fog-config';
import { loadSeenWindow, syncSeenTiles, type SeenRow, type TileFact } from '../common/src/fog-db';
import { createTempDatabase } from './season-test-db';

test('快照过滤覆盖写入字段、清理与严格超过 60 秒的边界', () => {
  const now = new Date(120_000);
  const tile: TileFact = {
    x: 1, y: 1, kind: 'wilderness', terrain: 'plain', level: 1, ownerCityId: 'c', ownerAccountId: 'a',
    ownerUsername: 'A', ownerCityName: 'C', facilityLevel: 1, wildFamous: false, famous: false,
  };
  const old: SeenRow = {x:1,y:1,kind:'wilderness',level:1,ownerAccountId:'a',ownerUsername:'A',
    ownerCityId:'c',ownerCityName:'C',facilityLevel:1,wildFamous:false,seenAt:new Date(60_000)};
  assert.equal(needsSeenSync(tile, old, now),false);
  assert.equal(needsSeenSync(tile, undefined, now),true);
  for (const change of [{kind:'city'}, {level:2}, {ownerAccountId:'b'}, {ownerUsername:'B'}, {ownerCityId:'d'},
    {ownerCityName:'D'}, {facilityLevel:2}, {wildFamous:true}, {seenAt:new Date(59_999)}]) {
    assert.equal(needsSeenSync(tile, {...old,...change}, now),true,JSON.stringify(change));
  }
  const plain = { ...tile, ownerCityId: null, ownerAccountId: null, ownerCityName: null, ownerUsername: null, facilityLevel: 0 };
  assert.equal(needsSeenSync(plain,undefined,now),false);
  assert.equal(needsSeenSync(plain,old,now),true);
  assert.equal(needsSeenSync({...plain,wildFamous:true},undefined,now),true);
  assert.equal(needsSeenSync(plain,{...old,seenAt:new Date(120_001)},now),false);
});

test('重复详情和摘要不发 DML，变化仅写必要行，晚到请求不覆盖新快照', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  const db = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'seen_diff');
  const pool = new pg.Pool({connectionString:db.url});
  const dml: string[] = [];
  let fallbackQueries = 0;
  let omitFacilityField = false;
  const observed = { connect: async () => {
    const client = await pool.connect();
    const query = client.query.bind(client);
    const queryAndCount = async (sql:string, params:unknown[]) => {
      if (sql.includes('JOIN world_tiles wt ON wt.x = t.x')) fallbackQueries++;
      if (/^\s*(DELETE FROM|INSERT INTO) fog_seen/i.test(sql)) {
        const n = sql.trim().startsWith('DELETE') ? (params[1] as number[]).length : JSON.parse(String(params[1])).length;
        dml.push(sql.trim().split(' ')[0] + n);
      }
      const result = await query(sql, params);
      if (omitFacilityField && sql.includes('AS world_revision')) {
        for (const row of result.rows) delete row.facility_level;
      }
      return result;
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
    await loadFogWindow(observed,a.id,100,100,3,1);
    assert.equal((await read()).size,2);
    assert.equal((await read()).get('100,100')?.level, 0);
    const initialFallback = fallbackQueries; // 首次探索仍按区块查询权威事实
    assert.ok(initialFallback > 0);
    dml.length = 0;
    await Promise.all([loadFogTileDetails(observed,a.id,points), loadFogWindow(observed,a.id,points.slice().reverse())]);
    assert.deepEqual(dml,[]);
    await pool.query("UPDATE world_tiles SET level=2 WHERE x=102");
    await loadFogTileDetails(observed,a.id,points);
    assert.deepEqual(dml.splice(0),['INSERT1']);
    assert.equal((await read()).get('102,100')?.level,2);
    const otherCity = (await pool.query(
      "INSERT INTO cities(account_id,name,gold,wood,food,x,y) VALUES($1,'Other',1,1,1,300,300) RETURNING id", [b.id],
    )).rows[0];
    await pool.query('UPDATE world_tiles SET owner_city_id=$1 WHERE x=102', [otherCity.id]);
    await pool.query("INSERT INTO wilderness_facilities(x,y,kind,level,city_id) VALUES(102,100,'watchtower',2,$1)", [otherCity.id]);
    const single = await loadFogTileDetail(observed, a.id, 102, 100);
    assert.equal(single.kind === 'ok' && single.detail.facility?.level, 2);
    assert.deepEqual(dml.splice(0), ['INSERT1']);
    const changed = (await read()).get('102,100');
    assert.equal(changed?.ownerAccountId, b.id);
    assert.equal(changed?.ownerUsername, 'b');
    assert.equal(changed?.ownerCityId, otherCity.id);
    assert.equal(changed?.ownerCityName, 'Other');
    assert.equal(changed?.facilityLevel, 2);
    await pool.query('UPDATE wilderness_facilities SET level=3 WHERE x=102 AND y=100');
    await loadFogWindow(observed, a.id, points);
    assert.deepEqual(dml.splice(0), ['INSERT1']);
    assert.equal((await read()).get('102,100')?.facilityLevel, 3);

    // 旧数据里的空城名会让协议视图隐藏 owner，原始归属仍应留在快照中。
    await pool.query("UPDATE cities SET name='' WHERE id=$1", [otherCity.id]);
    const clipped = await loadFogTileDetail(observed, a.id, 102, 100);
    assert.equal(clipped.kind === 'ok' && clipped.detail.owner, null);
    assert.deepEqual(dml.splice(0), ['INSERT1']);
    assert.equal((await read()).get('102,100')?.ownerCityId, otherCity.id);
    assert.equal((await read()).get('102,100')?.ownerCityName, '');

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
    assert.equal(fallbackQueries, initialFallback);

    // 恢复地块并再次观察，随后离开视野。实时地块数据变化不应改变历史视图。
    await pool.query("UPDATE cities SET name='Other' WHERE id=$1", [otherCity.id]);
    await pool.query('UPDATE world_tiles SET owner_city_id=$1 WHERE x=102', [otherCity.id]);
    omitFacilityField = true;
    await loadFogTileDetails(observed, a.id, points);
    omitFacilityField = false;
    assert.equal(fallbackQueries, initialFallback + 1);
    const lastSeen = (await read()).get('102,100');
    assert.equal(lastSeen?.facilityLevel, 3);
    await pool.query('UPDATE cities SET x=800,y=800 WHERE id=$1', [city.id]);
    await pool.query('UPDATE world_tiles SET owner_city_id=NULL,level=7,plundered_at=now() WHERE x=102');
    await pool.query('UPDATE wilderness_facilities SET level=1 WHERE x=102');
    await pool.query("INSERT INTO tile_army(x,y,troop,count) VALUES (102,100,'militia',17)");
    resetOwnVisionCache();
    const hidden = await loadFogTileDetail(observed, a.id, 102, 100);
    assert.equal(hidden.kind, 'ok');
    if (hidden.kind === 'ok') {
      assert.equal(hidden.detail.fog, 'explored');
      assert.equal(hidden.detail.level, lastSeen?.level);
      assert.equal(hidden.detail.owner?.cityId, lastSeen?.ownerCityId);
      assert.equal(hidden.detail.facility?.level, lastSeen?.facilityLevel);
      assert.equal(hidden.detail.plunderedAt, null);
      assert.equal(hidden.detail.garrison, 0);
      assert.equal(hidden.detail.reserve, null);
    }
    assert.deepEqual((await read()).get('102,100'), lastSeen);
  } finally {
    setFogEnabledCache(null);
    await pool.end();
    await db.drop();
  }
});

test('旧请求暂停在地块查询后，不能覆盖新快照或复活新请求删掉的快照', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const db = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'seen_order');
  const pool = new pg.Pool({ connectionString: db.url });
  try {
    await ensureSchema(pool);
    setFogEnabledCache(true);
    const [account] = (await pool.query("INSERT INTO accounts(username,password_hash) VALUES ('a','x') RETURNING id")).rows;
    const [city] = (await pool.query(
      "INSERT INTO cities(account_id,name,gold,wood,food,x,y) VALUES($1,'C',1,1,1,100,100) RETURNING id", [account.id],
    )).rows;
    await pool.query(`INSERT INTO world_tiles(x,y,kind,terrain,level,owner_city_id) VALUES
      (100,100,'city','plain',0,$1),(101,100,'wilderness','plain',1,$1),(102,100,'wilderness','plain',1,$1)`, [city.id]);
    const points = [{ x: 101, y: 100 }, { x: 102, y: 100 }];
    await loadFogWindow(pool, account.id, points);
    await pool.query('UPDATE world_tiles SET level=2 WHERE x IN (101,102)');

    let readTiles!: () => void;
    let releaseRead!: () => void;
    const observed = new Promise<void>(resolve => { readTiles = resolve; });
    const resumed = new Promise<void>(resolve => { releaseRead = resolve; });
    const delayed = { connect: async () => {
      const client = await pool.connect();
      return {
        async query(sql: string, params: unknown[]) {
          const result = await client.query(sql, params);
          if (sql.includes('AS world_revision')) {
            readTiles();
            await resumed;
          }
          return result;
        },
        release: () => client.release(),
      };
    }} as unknown as pg.Pool;

    const oldResponse = loadFogWindow(delayed, account.id, points);
    try {
      await Promise.race([observed, oldResponse.then(() => assert.fail('旧请求没有读到原始地块'))]);
      await pool.query('UPDATE world_tiles SET owner_city_id=NULL WHERE x=101');
      await pool.query("UPDATE cities SET name='New city name' WHERE id=$1", [city.id]);
      await loadFogTileDetails(pool, account.id, points);
    } finally {
      releaseRead();
      await oldResponse;
    }
    const history = await loadSeenWindow(pool, account.id, points);
    assert.equal(history.has('101,100'), false);
    assert.equal(history.get('102,100')?.level, 2);
    assert.equal(history.get('102,100')?.ownerCityName, 'New city name');
  } finally {
    setFogEnabledCache(null);
    resetOwnVisionCache();
    await pool.end();
    await db.drop();
  }
});
