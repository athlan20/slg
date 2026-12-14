import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import { Op } from '../common/src/protocol';
import { seedAccount } from './smoke-account';
import { Client } from './smoke-client';

export async function databaseStats(db: pg.Pool) {
  const result = await db.query<{
    calls: number; ms: number; hit: number; read: number; dirty: number; wal: number;
  }>(`
    SELECT coalesce(sum(calls), 0)::float8 AS calls, coalesce(sum(total_exec_time), 0) AS ms,
           coalesce(sum(shared_blks_hit), 0)::float8 AS hit, coalesce(sum(shared_blks_read), 0)::float8 AS read,
           coalesce(sum(shared_blks_dirtied), 0)::float8 AS dirty, coalesce(sum(wal_bytes), 0)::float8 AS wal
    FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname=current_database())
      AND query NOT LIKE '%pg_stat_statements%'`);
  return result.rows[0];
}

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  return Number(values[Math.ceil(values.length * p) - 1].toFixed(1));
}

export type OpenClient = () => Promise<Client>;
export type BenchAccount = { username: string; password: string; token: string };

export async function seedBenchAccount(open: OpenClient): Promise<BenchAccount> {
  const username = 'b' + randomUUID().slice(0, 8);
  const password = randomUUID();
  await seedAccount(username, password);
  const player = await open();
  try {
    assert((await player.request(Op.LOGIN, { username, password, asAgent: false })).ok);
    const token = (await player.request(Op.GET_AGENT_TOKEN)).data?.token;
    assert(typeof token === 'string');
    return { username, password, token };
  } finally {
    player.close();
  }
}

export async function openBenchAgent(open: OpenClient, token: string): Promise<Client> {
  const agent = await open();
  const login = await agent.request(Op.LOGIN, { token, asAgent: true });
  assert(login.ok, login.error?.code);
  return agent;
}

export async function withBenchApi<T>(
  port: number, code: string, env: NodeJS.ProcessEnv, run: (open: OpenClient) => Promise<T>,
): Promise<T> {
  // 检查端口归属，且仅在自己的子进程明确报告监听后连接。
  const host = '127.0.0.1';
  const probe = createServer().listen(port, host);
  await once(probe, 'listening');
  await new Promise<void>((resolve, reject) => probe.close(err => err ? reject(err) : resolve()));

  const api = spawn(process.execPath, ['--import', 'tsx', '-e', code], {
    env: { ...env, HOST: host, PORT: String(port), LOG_LEVEL: 'info', DIAG_LOG: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: api.stdout });
  const startup: string[] = [];
  api.on('error', err => startup.push(err.message));
  const closed = new Promise<number | null>(resolve => api.once('close', resolve));
  const ready = new Promise<void>(resolve => lines.on('line', line => {
    startup.push(line);
    if (startup.length > 12) startup.shift();
    if (line.includes(`"msg":"slg-api listening on ${host}:${port}"`)) resolve();
  }));
  const clients: Client[] = [];
  try {
    const started = await Promise.race([ready.then(() => true), closed.then(() => false), sleep(180_000, false, { ref: false })]);
    assert(started, `独立 API 启动失败或超时（${host}:${port}）\n${startup.join('\n')}`);
    return await run(async () => {
      const client = await Client.connect(`ws://${host}:${port}/ws`);
      clients.push(client);
      return client;
    });
  } finally {
    // 先关闭 WS，再留出 Agent 离线记账时间，避免与 API 关池竞争。
    await Promise.allSettled(clients.map(async client => {
      if (client.socket.readyState === client.socket.CLOSED) return;
      const done = once(client.socket, 'close');
      client.close();
      await Promise.race([done, sleep(1500, undefined, { ref: false })]);
    }));
    if (clients.length > 0) await sleep(500);
    api.kill('SIGTERM');
    if (await Promise.race([closed.then(() => false), sleep(5000, true, { ref: false })])) api.kill('SIGKILL');
    await closed;
  }
}
