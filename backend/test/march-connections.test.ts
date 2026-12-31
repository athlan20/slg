import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { handleMessage, type HandlerContext } from '../api/src/handlers';
import type { ConnInfo } from '../api/src/connections';
import { Op } from '../common/src/protocol';
import { ensureSchema } from '../common/src/db';
import { setMaintenanceCacheForTest } from '../api/src/maintenance-gate';
import { createTempDatabase } from './season-test-db';

test('AISLG-355 单写连接回包、独立归属校验及跨城武将锁', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const db = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'march_connections');
  const pool = new pg.Pool({ connectionString: db.url, max: 1, connectionTimeoutMillis: 1000 });
  const readPool = new pg.Pool({ connectionString: db.url, max: 2 });
  const concurrent = new pg.Pool({ connectionString: db.url, max: 2 });
  let reads = 0;
  readPool.on('acquire', () => reads++);
  try {
    await ensureSchema(pool);
    const id = async (sql: string, args: unknown[] = []): Promise<string> =>
      (await pool.query(sql + ' RETURNING id', args)).rows[0].id;
    const accountId = await id("INSERT INTO accounts(username,password_hash) VALUES ('a','x')");
    const other = await id("INSERT INTO accounts(username,password_hash) VALUES ('b','x')");
    const city = (owner:string, x:number) => id(
      "INSERT INTO cities(account_id,name,gold,wood,food,x,y) VALUES ($1,'city',1000,1000,1000,$2,300)", [owner, x],
    );
    const a = await city(accountId, 300);
    const b = await city(accountId, 301);
    const c = await city(other, 302);
    await pool.query(`INSERT INTO world_tiles(x,y,terrain,kind,level,owner_city_id) VALUES
      (300,300,'plain','city',1,$1),(301,300,'plain','city',1,$2),
      (300,301,'plain','wilderness',1,NULL),(301,301,'plain','wilderness',1,NULL)`, [a,b]);
    await pool.query(`INSERT INTO city_army(city_id,troop,count)
      SELECT id,troop,20 FROM cities CROSS JOIN unnest(ARRAY['militia','scout']) AS troop`);
    const heroId = await id("INSERT INTO account_heroes(account_id,name,lead,force,wit) VALUES ($1,'h',60,60,60)",[accountId]);
    const send = async (op:number, data:object, write = pool, read:pg.Pool | null = readPool) => {
      type Frame = {ok:boolean; error?:{code:string}; data?:{city?:{id:string}}};
      const frames: Frame[] = [];
      const ctx = { pool:write, readPool:read ?? undefined, registry:{
        send: (_:unknown, f:Frame) => frames.push(f), broadcast: () => 0,
      }} as unknown as HandlerContext;
      await handleMessage(ctx, {accountId,role:'player'} as ConnInfo, JSON.stringify({op,seq:1,data}));
      assert.equal(frames.length,1);
      return frames[0];
    };
    const denied = async (op:number, data:object, code:string, expected:string) => {
      const result = await send(op,data);
      assert.equal(result.error?.code,code);
      assert.equal(result.data?.city?.id,expected);
      assert.equal(pool.idleCount,1);
    };
    const march = { x:300,y:301,troops:{militia:1} };
    const scout = { x:301,y:301,count:1,cityId:b };
    setMaintenanceCacheForTest(false);
    assert.equal((await send(Op.SCOUT,{...scout,cityId:c})).error?.code,'INVALID_PARAMS');
    assert.equal(reads,1);
    await denied(Op.MARCH,{...march,troops:{militia:30}},'INSUFFICIENT_TROOPS',a);
    // AISLG-391：拒绝回查释放写连接后走只读池无锁快照，不再占用写池二次加锁
    const readsAfterMarchReject = reads;
    assert.ok(readsAfterMarchReject > 1, 'MARCH 拒绝回查应走独立只读池');
    await denied(Op.SCOUT,{...scout,count:30},'INSUFFICIENT_TROOPS',b);
    assert.ok(reads > readsAfterMarchReject, 'SCOUT 拒绝回查应走独立只读池');
    const transport = {...march,x:301,y:300,task:'transport'};
    await denied(Op.MARCH,{...transport,cargo:{stone:10}},'INSUFFICIENT_RESOURCES',a);
    await denied(Op.MARCH,{...transport,cargo:{stone:1000}},'CARGO_OVER_CAPACITY',a);
    await pool.query('UPDATE cities SET guard_hero_id=$1 WHERE id=$2',[heroId,a]);
    await denied(Op.SCOUT,{...scout,heroId},'GUARD_ASSIGN_DENIED',b);
    const alliance = await id("INSERT INTO alliances(name,leader_id) VALUES ('test',$1)",[accountId]);
    const rally = await id(`INSERT INTO alliance_rallies(alliance_id,creator_id,x,y,target_kind,target_name,task,expires_at)
      VALUES ($1,$2,301,301,'npc_city','test','plunder',now()+interval '1 hour')`, [alliance,accountId]);
    await pool.query(`INSERT INTO alliance_rally_members(rally_id,account_id,from_city_id,from_x,from_y,troops,hero_id)
      VALUES ($1,$2,$3,300,300,'{}',$4)`, [rally,accountId,a,heroId]);
    await denied(Op.MARCH,{...march,heroId},'HERO_BUSY',a);
    await pool.query("UPDATE alliance_rallies SET status='marching'");
    await denied(Op.SCOUT,{...scout,heroId},'HERO_BUSY',b);
    await pool.query("UPDATE alliance_rallies SET status='resolved'");
    await pool.query('UPDATE cities SET guard_hero_id=NULL');
    assert.equal((await pool.query('SELECT id FROM marches')).rowCount,0);
    assert.equal((await pool.query('SELECT sum(count)::int AS n FROM city_army')).rows[0].n,120);
    const pair = await Promise.all([
      send(Op.MARCH,{...march,heroId},concurrent), send(Op.SCOUT,{...scout,heroId},concurrent),
    ]);
    assert.equal(pair.filter(f=>f.ok).length,1);
    assert.equal(pair.find(f=>!f.ok)?.error?.code,'HERO_BUSY');
    assert.equal((await pool.query("SELECT id FROM events WHERE type='march_started'")).rowCount,1);
    await pool.query("UPDATE marches SET purpose='return'");
    await denied(Op.MARCH,{...march,heroId},'HERO_BUSY',a);
    await pool.query('DELETE FROM marches');
    assert.ok((await send(Op.SCOUT,scout,pool,null)).ok);
    for (let i=0;i<5;i++) assert.ok((await send(Op.MARCH,march)).ok);
    await denied(Op.MARCH,march,'DEPLOY_LIMIT',a);
    await denied(Op.SCOUT,{...scout,cityId:a},'DEPLOY_LIMIT',a);
  } finally {
    await Promise.all([pool.end(),readPool.end(),concurrent.end()]);
    await db.drop();
  }
});
