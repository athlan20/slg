// AISLG-307：在独立的本地临时世界用真实 WS 对比同一组分散坐标，需 pg_stat_statements。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Client } from './smoke-client';
import { seedAccount } from './smoke-account';
import { Op, type TileView } from '../common/src/protocol';

const database = 'postgresql://slg@127.0.0.1:17307/slg_bench_307';
assert.equal(process.env.DATABASE_URL, database);
const db = new pg.Pool({ connectionString: database });
const ws = 'ws://127.0.0.1:18307/ws';

async function stats() {
  return (await db.query(`
    SELECT sum(calls)::int AS calls, sum(total_exec_time) AS ms
    FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname=current_database())
      AND query NOT LIKE '%pg_stat_statements%'
  `)).rows[0];
}

async function compare(agent: Client) {
  const state = await agent.request(Op.GET_STATE);
  const cities = state.data?.cities as { isMain: boolean; x: number; y: number }[];
  const home = cities.find(c => c.isMain)!;
  const dx = home.x < 500 ? 1 : -1;
  const dy = home.y < 500 ? 1 : -1;
  const positions = [0, 4, 8, 10, 14, 17, 19, 22, 25, 28, 30, 50, 80, 120, 160, 240].map((d, i) => ({
    x: home.x + dx * d, y: home.y + dy * ((i * 7) % 11),
  }));
  const batch = () => agent.request(Op.GET_TILES, { positions });
  const warm = await batch();
  assert.equal(warm.ok, true);
  assert.equal(warm.rateLimit?.op?.remaining, 178);
  const totals = { single: 0, window: 0, batch: 0 };
  const metrics = Object.keys(totals) as (keyof typeof totals)[];
  const rounds = 4;
  for (const mode of metrics) {
    const before = await stats();
    let frames = 0;
    for (let n = 0; n < rounds; n++) {
      const result = mode === 'batch' ? [await batch()] : await Promise.all(positions.map(({ x, y }) => {
        const size = mode === 'single' ? 1 : 10;
        return agent.request(Op.GET_WORLD_MAP, { x, y, w: size, h: size });
      }));
      const selected: TileView[] = [];
      for (const [i, frame] of result.entries()) {
        assert.equal(frame.ok, true, frame.error?.code);
        assert.equal(frame.data?.fogEnabled, warm.data?.fogEnabled);
        frames++;
        totals[mode] += Buffer.byteLength(JSON.stringify(frame));
        const tiles = frame.data?.tiles as TileView[];
        selected.push(...tiles.filter(t => mode === 'batch' || (t.x === positions[i].x && t.y === positions[i].y)));
      }
      assert.deepEqual(selected, warm.data?.tiles);
    }
    const after = await stats();
    console.log(JSON.stringify({
      mode, rounds, fog: warm.data?.fogEnabled, tiles: (warm.data?.tiles as TileView[]).length,
      frames, bytes: totals[mode], calls: after.calls - before.calls, sqlMs: +(after.ms - before.ms).toFixed(2),
    }));
  }
  const points = Array.from({ length: 32 }, (_, x) => ({ x, y: 999 - x }));
  const last = await agent.request(Op.GET_TILES, { positions: points });
  assert.equal(last.ok, true);
  assert.equal(last.rateLimit?.op?.remaining, 38);
  const duplicate = await agent.request(Op.GET_TILES, { positions: Array(32).fill(positions[0]) });
  assert.equal(duplicate.rateLimit?.op?.remaining, 37);
  assert.equal((duplicate.data?.tiles as TileView[]).length, 1);

  // 独立于上面的采样，验证剩一份时两份请求不会部分扣费，窗口仍可用最后一份。
  for (let i = 0; i < 9; i++) {
    assert((await agent.request(Op.GET_TILES, { positions: points })).ok);
  }
  const denied = await batch();
  assert.equal(denied.error?.code, 'RATE_LIMITED');
  assert.equal(denied.rateLimit?.limitedBy, 'op');
  assert.equal(denied.rateLimit?.op?.remaining, 1);
  assert.ok(Number(denied.data?.retryAfterMs) > 0);
  const window = await agent.request(Op.GET_WORLD_MAP, { ...positions[0], w: 1, h: 1 });
  assert(window.ok);
  assert.equal(window.rateLimit?.op?.remaining, 0);
  assert.equal(window.rateLimit?.total.remaining, denied.rateLimit!.total.remaining - 1);
}

async function main() {
  await stats();
  const username = 'b' + randomUUID().slice(0, 8);
  const password = randomUUID();
  await seedAccount(username, password);
  const player = await Client.connect(ws);
  const agent = await Client.connect(ws);
  try {
    assert((await player.request(Op.LOGIN, { username, password, asAgent: false })).ok);
    const token = (await player.request(Op.GET_AGENT_TOKEN)).data?.token;
    assert((await agent.request(Op.LOGIN, { token, asAgent: true })).ok);
    await compare(agent);
  } finally {
    agent.close();
    player.close();
  }
}

main().finally(() => db.end()).catch(err => { console.error(err); process.exitCode = 1; });
