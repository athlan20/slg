import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { ensureAgentToken } from '../api/src/agent-token';
import { issueSessionToken } from '../api/src/auth';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { handleConnectionClosed, handleMessage, type HandlerContext } from '../api/src/handlers';
import { handleSeasonNotice } from '../api/src/notify-season';
import { startWsHeartbeat } from '../api/src/ws-heartbeat';
import { insertEvent } from '../common/src/events';
import { EventType, Op, type PushFrame, type ResponseFrame } from '../common/src/protocol';
import { getCurrentSeason } from '../common/src/season-db';
import { createBatchMarchHarness, seedAccountCity, seedWildernessRange } from './batch-march-harness';

function socketConn(socket: WebSocket): ConnInfo {
  return { socket, ip: null, host: null, accountId: null, username: null, role: null, sessionId: null, connectedAt: new Date() };
}

test('AISLG-407 账号、玩家、全服、站点及定向推送在序列化前应用订阅', () => {
  const registry = new ConnectionRegistry();
  function subscribe(role: ConnInfo['role'], subscribePushes?: boolean) {
    const frames: PushFrame[] = [];
    const socket = { OPEN: 1, readyState: 1, send: (msg: string) => frames.push(JSON.parse(msg)) } as unknown as WebSocket;
    const conn = { ...socketConn(socket), role, subscribePushes };
    registry.bind(conn, 'account');
    return { conn, frames };
  }
  const main = subscribe('player');
  const auxiliary = subscribe('player', false);
  const agent = subscribe('agent', true);
  let serialized = 0;
  const frame: PushFrame = {
    op: Op.PUSH_MARCH_STATE, push: true,
    data: { toJSON: () => { serialized += 1; return {}; } },
  };
  assert.equal(registry.broadcast('account', frame), 2);
  assert.equal(registry.broadcast('account', frame, main.conn), 1);
  assert.equal(registry.broadcastToPlayers('account', frame), 1);
  assert.equal(registry.broadcastAll(frame), 2);
  assert.equal(registry.broadcastAllWhere(frame, (conn) => conn.role === 'player'), 1);
  registry.send(auxiliary.conn, frame);
  assert.equal(serialized, 7);
  assert.deepEqual(main.frames.map((f) => f.eventId), [1, 3, 4, 0]);
  assert.deepEqual(agent.frames.map((f) => f.eventId), [1, 2, 4]);
  assert.equal(auxiliary.frames.length, 0);
  registry.send(auxiliary.conn, { op: Op.PUSH_WX_QR_STATUS, push: true, data: {} });
  assert.equal(auxiliary.frames[0]?.op, Op.PUSH_WX_QR_STATUS);
});

test('AISLG-407 真实连接登录、行军、权限、补读、心跳、重连和关闭控制', {
  skip: !process.env.TEST_DATABASE_URL,
  timeout: 20_000,
}, async () => {
  const h = await createBatchMarchHarness('push_optout');
  const pool = h.setupPool;
  const registry = new ConnectionRegistry();
  const ctx: HandlerContext = { pool, registry, passwordDisabledHosts: new Set() };
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const hb = startWsHeartbeat({ intervalMs: 200 });
  const serverCloseTasks: Promise<void>[] = [];
  const clients: WebSocket[] = [];
  let seq = 0;
  wss.on('connection', (socket) => {
    const conn = socketConn(socket);
    registry.add(conn);
    hb.track(socket, () => conn.accountId);
    socket.on('message', (raw) => void handleMessage(ctx, conn, String(raw)));
    serverCloseTasks.push(once(socket, 'close').then(() => {
      hb.untrack(socket);
      return handleConnectionClosed(ctx, conn);
    }));
  });
  try {
    await once(wss, 'listening');
    const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;
    async function connect() {
      const ws = new WebSocket(url);
      clients.push(ws);
      const pushes: PushFrame[] = [];
      ws.on('message', (raw) => {
        const frame = JSON.parse(String(raw));
        if (frame.push) pushes.push(frame);
      });
      await once(ws, 'open');
      async function request(op: number, data?: object): Promise<ResponseFrame> {
        const requestSeq = ++seq;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            ws.off('message', receive);
            reject(new Error(`未收到 op=${op} seq=${requestSeq} 的响应`));
          }, 3000);
          function receive(raw: Buffer) {
            const frame = JSON.parse(String(raw)) as ResponseFrame;
            if (frame.seq === requestSeq) {
              clearTimeout(timer);
              ws.off('message', receive);
              assert.equal(frame.op, op);
              resolve(frame);
            }
          }
          ws.on('message', receive);
          ws.send(JSON.stringify({ op, seq: requestSeq, data }));
        });
      }
      return { ws, request, pushes };
    }

    const a = await seedAccountCity(pool, 'push-main', 100, 100, { militia: 50 });
    const b = await seedAccountCity(pool, 'push-other', 110, 110, { militia: 10 });
    const season = await getCurrentSeason(pool);
    assert.ok(season);
    await pool.query('UPDATE accounts SET season_id = $1 WHERE id IN ($2, $3)', [season.id, a.accountId, b.accountId]);
    await seedWildernessRange(pool, [{ x: 101, y: 100 }, { x: 102, y: 100 }]);
    const player = { token: (await issueSessionToken(pool, a.accountId)).token, asAgent: false };
    const agent = { token: (await ensureAgentToken(pool, a.accountId)).token, asAgent: true };
    const other = await connect();
    assert.equal((await other.request(Op.LOGIN, { token: (await ensureAgentToken(pool, b.accountId)).token, asAgent: true })).ok, true);
    const main = await connect();
    const legacy = await connect();
    const first = await connect();
    const second = await connect();
    assert.equal((await main.request(Op.LOGIN, { ...player, subscribePushes: true })).ok, true);
    assert.equal((await legacy.request(Op.LOGIN, agent)).ok, true);
    const disabled = { ...agent, subscribePushes: false };
    assert.equal((await first.request(Op.LOGIN, { ...agent, subscribePushes: 'false' })).error?.code, 'INVALID_PARAMS');
    assert.equal((await first.request(Op.LOGIN, { ...disabled, token: 'invalid' })).error?.code, 'SESSION_INVALID');
    const login = await first.request(Op.LOGIN, { ...disabled, docVersion: 178 });
    assert.equal(login.ok, true);
    assert.ok(login.data?.docNotice);
    assert.equal((await second.request(Op.LOGIN, disabled)).ok, true);
    assert.equal((await first.request(Op.LOGIN, { ...agent, subscribePushes: true })).error?.code, 'ALREADY_LOGGED_IN');
    assert.equal((await first.request(Op.GET_AGENT_TOKEN)).error?.code, 'AGENT_FORBIDDEN');

    const cursor = await insertEvent(pool, { accountId: a.accountId, type: EventType.MARCH_COMPLETED });
    const otherEvent = await insertEvent(pool, { accountId: b.accountId, type: EventType.MARCH_COMPLETED });
    const march = await first.request(Op.BATCH_MARCH, { cityId: a.cityId, marches: [
      { x: 101, y: 100, troops: { militia: 1 }, task: 'plunder' },
      { x: 102, y: 100, troops: { militia: 1 }, task: 'plunder' },
    ] });
    assert.equal(march.ok, true);
    assert.deepEqual((march.data?.results as { ok: boolean }[]).map((r) => r.ok), [true, true]);
    const next = await second.request(Op.GET_EVENTS, { sinceId: Number(cursor) });
    assert.equal(next.ok, true);
    const events = next.data?.events as { id: number; type: string }[];
    assert.deepEqual(events.map((event) => event.type), [EventType.MARCH_STARTED, EventType.MARCH_STARTED]);
    assert.ok(events.every((event) => Number(event.id) > Number(otherEvent)));

    // 后续应答让每个 socket 读到这次扇出此前已排入发送队列的所有帧。
    await Promise.all([main, legacy, other].map((c) => c.request(Op.GET_EVENTS)));
    const marchIds = (c: typeof main) => c.pushes.filter((f) => f.op === Op.PUSH_MARCH_STATE).map((f) => f.eventId);
    assert.equal(marchIds(main).length, 2);
    assert.deepEqual(marchIds(legacy), marchIds(main));
    assert.ok(marchIds(main)[0]! < marchIds(main)[1]!);
    for (const client of [first, second, other]) assert.deepEqual(marchIds(client), []);
    const rate = await second.request(Op.BATCH_MARCH, { marches: [] });
    assert.equal(rate.error?.code, 'INVALID_PARAMS');
    // 本账号两条 Agent 连接各读一次 GET_EVENTS，再发一条非法批量请求，共扣三份。
    assert.equal(rate.rateLimit?.total.remaining, march.rateLimit!.total.remaining - 3);

    await once(second.ws, 'ping');
    const firstClosed = once(first.ws, 'close');
    assert.equal((await first.request(Op.LOGOUT)).ok, true);
    assert.equal((await firstClosed)[0], 1000);
    const reconnected = await connect();
    assert.equal((await reconnected.request(Op.LOGIN, agent)).ok, true);
    registry.broadcast(a.accountId, { op: Op.PUSH_MARCH_STATE, push: true, data: {} });
    assert.equal((await reconnected.request(Op.GET_EVENTS)).ok, true);
    assert.equal(marchIds(reconnected).length, 1);

    const secondClosed = once(second.ws, 'close');
    assert.equal((await main.request(Op.RESET_AGENT_TOKEN)).ok, true);
    assert.equal((await secondClosed)[0], 4003);
    const freshToken = (await ensureAgentToken(pool, a.accountId)).token;
    const again = await connect();
    const relogins = await Promise.all([
      again.request(Op.LOGIN, { ...disabled, token: freshToken }),
      again.request(Op.LOGIN, { ...disabled, token: freshToken }),
    ]);
    assert.equal(relogins.filter((reply) => reply.ok).length, 1);
    assert.equal(relogins.find((reply) => !reply.ok)?.error?.code, 'ALREADY_LOGGED_IN');
    const seasonClosed = once(again.ws, 'close');
    assert.equal(handleSeasonNotice({ reason: 'season_started' }, registry, pool), true);
    assert.equal((await seasonClosed)[0], 1012);
    assert.ok(again.pushes.some((f) => f.op === Op.PUSH_SEASON && f.data.phase === 'started'));
  } finally {
    hb.stop();
    for (const ws of clients) ws.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await Promise.all(serverCloseTasks);
    await h.close();
  }
});
