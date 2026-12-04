// 存活检测测试（AISLG-290）：半开连接被及时断开重连、请求超时后重建连接、有心跳不误断。
// 直接用 SlgConnection + 假服务器，阈值调小以便快速跑完。

import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer, type WebSocket } from 'ws';
import { SlgConnection, type GameResponse } from '../src/connection.js';
import type { SlgMcpConfig } from '../src/config.js';
import { loadManifest } from '../src/manifest.js';

const manifest = loadManifest();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 假服务器：LOGIN 正常应答；其它请求可设为「不回」；可定时发 ping；不会主动断开 */
class SilentGame {
  readonly server: WebSocketServer;
  url = '';
  connections = 0;
  mute = false;
  /** 只对「下一个」业务请求不回 */
  dropNextRequest = false;
  private readonly sockets = new Set<WebSocket>();
  private pingTimer: NodeJS.Timeout | null = null;

  private constructor() {
    this.server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    this.server.on('connection', (socket) => {
      this.connections += 1;
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as { op: number; seq: number };
        if (frame.op !== 1) {
          if (this.mute) return;
          if (this.dropNextRequest) {
            this.dropNextRequest = false;
            return;
          }
        }
        socket.send(JSON.stringify({ op: frame.op, seq: frame.seq, ok: true, data: { echoOp: frame.op } }));
      });
    });
  }

  static async start(): Promise<SilentGame> {
    const game = new SilentGame();
    await new Promise<void>((resolve) => game.server.once('listening', resolve));
    game.url = `ws://127.0.0.1:${(game.server.address() as { port: number }).port}/ws`;
    return game;
  }

  startPings(intervalMs: number): void {
    this.pingTimer = setInterval(() => {
      for (const socket of this.sockets) socket.ping();
    }, intervalMs);
  }

  async close(): Promise<void> {
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const socket of this.sockets) socket.terminate();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

function makeConfig(url: string, overrides: Partial<SlgMcpConfig>): SlgMcpConfig {
  return {
    token: 'sk-test',
    server: url,
    agentModel: null,
    requestTimeoutMs: 5_000,
    readyTimeoutMs: 5_000,
    livenessTimeoutMs: 600,
    ...overrides,
  };
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    assert.ok(Date.now() < deadline, '等待条件超时');
    await sleep(20);
  }
}

async function withConnection(
  overrides: Partial<SlgMcpConfig>,
  run: (game: SilentGame, conn: SlgConnection) => Promise<void>,
): Promise<void> {
  const game = await SilentGame.start();
  const conn = new SlgConnection(makeConfig(game.url, overrides), manifest);
  try {
    conn.start();
    await waitFor(() => conn.isReady(), 3_000);
    await run(game, conn);
  } finally {
    await conn.stop();
    await game.close();
  }
}

test('半开连接：服务端不回包不发 ping，阈值内断开重连，挂起请求得 MCP_DISCONNECTED', async () => {
  await withConnection({}, async (game, conn) => {
    game.mute = true;
    const started = Date.now();
    const pending: GameResponse = await conn.request(10, {});
    assert.equal(pending.ok, false);
    assert.equal(!pending.ok && pending.error.code, 'MCP_DISCONNECTED');
    assert.ok(Date.now() - started < 3_000, '应在存活阈值附近就结束，而不是等满请求超时');
    game.mute = false;
    await waitFor(() => conn.isReady() && game.connections >= 2, 5_000);
    const next = await conn.request(10, {});
    assert.equal(next.ok, true);
  });
});

test('单个请求不回：MCP_TIMEOUT 后连接被重建，下一次请求正常', async () => {
  // 存活阈值设得很大，确保重连来自请求超时而非存活检测；服务端有 ping 也不影响
  await withConnection({ requestTimeoutMs: 400, livenessTimeoutMs: 60_000 }, async (game, conn) => {
    game.dropNextRequest = true;
    const first = await conn.request(10, {});
    assert.equal(!first.ok && first.error.code, 'MCP_TIMEOUT');
    await waitFor(() => game.connections >= 2 && conn.isReady(), 5_000);
    const second = await conn.request(10, {});
    assert.equal(second.ok, true);
  });
});

test('有心跳（ping）时不会被误断', async () => {
  await withConnection({}, async (game, conn) => {
    game.startPings(150);
    await sleep(1_800); // 约 3 倍阈值
    assert.equal(game.connections, 1);
    assert.ok(conn.isReady());
    const response = await conn.request(10, {});
    assert.equal(response.ok, true);
  });
});
