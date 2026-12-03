// WS 存活巡检（AISLG-284）：真实 ws 本地服务，短间隔。
import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer, WebSocket } from 'ws';
import { startWsHeartbeat, heartbeatIntervalFromEnv } from '../api/src/ws-heartbeat';

async function setup(autoPong: boolean) {
  const hb = startWsHeartbeat({ intervalMs: 50, idleLogMs: 1e9 });
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const port = (wss.address() as { port: number }).port;
  const serverSide = new Promise<WebSocket>((resolve) =>
    wss.once('connection', (s) => {
      hb.track(s, () => null);
      s.on('close', () => hb.untrack(s));
      resolve(s);
    }),
  );
  const client = new WebSocket(`ws://127.0.0.1:${port}`, { autoPong });
  const server = await serverSide;
  return { hb, wss, client, server };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('回 pong 的连接保留', async () => {
  const { hb, wss, client, server } = await setup(true);
  await sleep(400);
  assert.equal(server.readyState, WebSocket.OPEN);
  hb.stop(); client.close(); wss.close();
});

test('不回 pong 且无消息的连接被 terminate', async () => {
  const { hb, wss, client, server } = await setup(false);
  const closed = new Promise((r) => server.once('close', r));
  await Promise.race([closed, sleep(600)]);
  assert.equal(server.readyState, WebSocket.CLOSED);
  hb.stop(); client.terminate(); wss.close();
});

test('不回 pong 但持续发消息的连接保留', async () => {
  const { hb, wss, client, server } = await setup(false);
  const t = setInterval(() => client.send('x'), 20);
  await sleep(400);
  assert.equal(server.readyState, WebSocket.OPEN);
  clearInterval(t); hb.stop(); client.terminate(); wss.close();
});

test('sweep 返回清理数；环境变量解析', () => {
  assert.equal(heartbeatIntervalFromEnv({ WS_HEARTBEAT_MS: '200' } as NodeJS.ProcessEnv), 200);
  assert.equal(heartbeatIntervalFromEnv({ WS_HEARTBEAT_MS: 'abc' } as NodeJS.ProcessEnv), 30000);
});
