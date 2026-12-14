// AISLG-307 / AISLG-309：在独立的本地临时世界用真实 WS 对比同一组分散坐标，需 pg_stat_statements。
// 额度口径按 v139：摘要整批（1～32 点）只占 1 份 GET_WORLD_MAP 共用额度，详情按去重坐标数逐格占 GET_TILE。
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
  assert.equal(warm.rateLimit?.op?.remaining, 179);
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
  // v139：摘要整批只占 1 份地图额度，32 点与重复点都是 1 份。
  const points = Array.from({ length: 32 }, (_, x) => ({ x, y: 999 - x }));
  const before = (await batch()).rateLimit?.op?.remaining ?? -1;
  assert.ok(before > 2, `地图额度只剩 ${before} 份，采样已接近限额`);
  const last = await agent.request(Op.GET_TILES, { positions: points });
  assert.equal(last.ok, true);
  assert.equal(last.rateLimit?.op?.remaining, before - 1, '32 点摘要仍只占 1 份地图额度');
  const duplicate = await agent.request(Op.GET_TILES, { positions: Array(32).fill(positions[0]) });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.rateLimit?.op?.remaining, before - 2, '重复点也只占 1 份地图额度');
  assert.equal((duplicate.data?.tiles as TileView[]).length, 1);

  // 用窗口消耗到只剩一份，最后一份可查 32 格，之后两个入口都应被拒。
  const window = () => agent.request(Op.GET_WORLD_MAP, { ...positions[0], w: 1, h: 1 });
  for (let remaining = before - 2; remaining > 1; remaining--) {
    assert.equal((await window()).rateLimit?.op?.remaining, remaining - 1);
  }
  const final = await agent.request(Op.GET_TILES, { positions: points });
  assert.equal(final.ok, true);
  assert.equal(final.rateLimit?.op?.remaining, 0);
  for (const rejected of [await window(), await batch()]) {
    assert.equal(rejected.error?.code, 'RATE_LIMITED');
    assert.equal(rejected.rateLimit?.total.remaining, final.rateLimit?.total.remaining);
  }

  // 用 16 点详情逐批消耗单格额度，逐次检查扣费，防止计费异常时循环不退出。
  const detail = (count: number) => agent.request(Op.GET_TILES, { detail: true, positions: positions.slice(0, count) });
  const first = await detail(positions.length);
  assert.equal(first.ok, true);
  let left = first.rateLimit!.op!.limit - positions.length;
  assert.equal(first.rateLimit?.op?.remaining, left);
  while (left >= positions.length) {
    const next = await detail(positions.length);
    assert.equal(next.ok, true);
    left -= positions.length;
    assert.equal(next.rateLimit?.op?.remaining, left);
  }
  const denied = await detail(positions.length);
  assert.equal(denied.error?.code, 'RATE_LIMITED');
  assert.equal(denied.rateLimit?.limitedBy, 'op');
  assert.equal(denied.rateLimit?.op?.remaining, left);
  assert.equal(denied.rateLimit?.total.remaining, first.rateLimit!.total.remaining
    - Math.floor(first.rateLimit!.op!.limit / positions.length) + 1);
  assert.ok(Number(denied.data?.retryAfterMs) > 0);
  const again = await detail(positions.length);
  assert.equal(again.rateLimit?.op?.remaining, left, '被拒的详情批次不扣任何额度');
  if (left > 0) {
    const fits = await detail(left);
    assert.equal(fits.ok, true, '余额刚好够的小批仍可放行');
    assert.equal(fits.rateLimit?.op?.remaining, 0);
  }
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
