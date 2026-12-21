import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { FIXED_CITIES } from '../common/src/fixed-cities';
import { loadFixedCities } from '../common/src/fixed-city-db';
import { npcSnapshot } from '../common/src/world';
import { processDueMarches } from '../worker/src/world-tick';
import { createTempDatabase } from './season-test-db';

const url = process.env.TEST_DATABASE_URL;
test('固定城实战：第 11 城、普通城可占领且不计入固定城、洛阳易主后双方持有数同步', { skip: !url }, async () => {
  const db = await createTempDatabase(url!, 'fixed_conquest');
  const pool = new pg.Pool({ connectionString: db.url });
  try {
    await ensureSchema(pool);
    async function player(x: number) {
      const account = await pool.query("INSERT INTO accounts(username,password_hash) VALUES ($1,'x') RETURNING id", ['lord'+x]);
      const id = account.rows[0].id as string;
      const city = await pool.query(
        "INSERT INTO cities(account_id,name,gold,wood,food,x,y) VALUES ($1,'主城',0,0,10000,$2,1) RETURNING id", [id,x],
      );
      const main = city.rows[0].id as string;
      await pool.query("INSERT INTO city_buildings(city_id,kind,level) VALUES ($1,'government',20)", [main]);
      await pool.query("INSERT INTO world_tiles(x,y,terrain,kind,level,owner_city_id) VALUES ($1,1,'plain','city',0,$2)", [x,main]);
      return {
        held: async () => (await loadFixedCities(pool, id)).filter(row => row.mine).map(row => row.name),
        attack: (target: {x:number; y:number}) => pool.query(
          `INSERT INTO marches(account_id,from_city_id,x,y,troops,purpose,status,initiator,arrive_at)
           VALUES ($1,$2,$3,$4,'{"archer":10000,"militia":1000}','occupy','marching','player',now())`,
          [id,main,target.x,target.y],
        ),
      };
    }
    const a = await player(1);
    const b = await player(2);
    const cities = FIXED_CITIES.slice(0,11);
    const ordinary = { x: 3, y: 3 };
    for (const city of [...cities, ordinary]) {
      await pool.query("INSERT INTO world_tiles(x,y,terrain,kind,level,npc) VALUES ($1,$2,'plain','npc_city',1,$3)",
        [city.x,city.y,npcSnapshot(1)]);
      if ('tier' in city) {
        const def = cities.find(d => d.x === city.x && d.y === city.y)!;
        await pool.query('INSERT INTO fixed_cities(id,name,tier,x,y) VALUES ($1,$2,$3,$4,$5)', [def.id,def.name,def.tier,def.x,def.y]);
      }
      await a.attack(city);
    }
    await processDueMarches(pool);
    assert.deepEqual(await a.held(), cities.map(row => row.name));
    assert.equal((await pool.query('SELECT kind FROM world_tiles WHERE x=3 AND y=3')).rows[0].kind,'city');
    await pool.query("DELETE FROM city_army WHERE city_id IN (SELECT id FROM cities WHERE name='洛阳')");
    await pool.query("UPDATE cities SET durability=1, durability_settled_at=now(),truce_until=NULL WHERE name='洛阳'");
    await b.attack(cities.find(city => city.name === '洛阳')!);
    await processDueMarches(pool);
    assert.equal((await a.held()).length,10);
    assert.deepEqual(await b.held(),['洛阳']);
  } finally {
    await pool.end();
    await db.drop();
  }
});
