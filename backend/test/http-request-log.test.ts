// HTTP 访问日志精简（AISLG-388）：默认关闭 Fastify 逐条 incoming request / request completed 噪音日志，
// 仅在 4xx / 5xx / 慢请求时输出日志，且敏感查询参数（code / state / mini_app_token）脱敏；
// HTTP_REQUEST_LOG=1/true/yes 时恢复全量访问日志。

import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {
  SLOW_HTTP_LOG_MS,
  httpRequestLogEnabled,
  redactRequestUrl,
  registerAbnormalRequestLogging,
  requestLogSerializer,
} from '../api/src/request-log';

interface LogEntry {
  level: number;
  msg: string;
  req?: { method?: string; url?: string };
  res?: { statusCode?: number };
  responseTime?: number;
}

function createTestApp(opts: { enableFull?: boolean; slowMs?: number } = {}) {
  const lines: string[] = [];
  const enableFull = opts.enableFull ?? false;
  const app = Fastify({
    logger: {
      level: 'info',
      stream: { write: (line: string) => void lines.push(line) },
      serializers: { req: requestLogSerializer },
    },
    disableRequestLogging: !enableFull,
  });
  if (!enableFull) {
    registerAbnormalRequestLogging(app, opts.slowMs !== undefined ? { slowMs: opts.slowMs } : undefined);
  }
  const parseLogs = (): LogEntry[] =>
    lines
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as LogEntry);
  return { app, lines, parseLogs };
}

test('httpRequestLogEnabled：默认关闭，仅 1 / true / yes（忽略大小写与空白）开启', () => {
  assert.equal(SLOW_HTTP_LOG_MS, 1000);
  assert.equal(httpRequestLogEnabled({}), false);
  assert.equal(httpRequestLogEnabled({ HTTP_REQUEST_LOG: '' }), false);
  assert.equal(httpRequestLogEnabled({ HTTP_REQUEST_LOG: '0' }), false);
  assert.equal(httpRequestLogEnabled({ HTTP_REQUEST_LOG: 'false' }), false);
  assert.equal(httpRequestLogEnabled({ HTTP_REQUEST_LOG: 'no' }), false);
  assert.equal(httpRequestLogEnabled({ HTTP_REQUEST_LOG: '1' }), true);
  assert.equal(httpRequestLogEnabled({ HTTP_REQUEST_LOG: 'true' }), true);
  assert.equal(httpRequestLogEnabled({ HTTP_REQUEST_LOG: 'TRUE' }), true);
  assert.equal(httpRequestLogEnabled({ HTTP_REQUEST_LOG: ' Yes ' }), true);
});

test('redactRequestUrl：任意路由的 mini_app_token 均脱敏，包括 URL 编码键名', () => {
  assert.equal(
    redactRequestUrl('/ws?mini_app_token=SECRET_JWT_123'),
    '/ws?mini_app_token=[redacted]',
  );
  assert.equal(
    redactRequestUrl('/ws?foo=bar&mini_app_token=SECRET_JWT_123&baz=1'),
    '/ws?foo=bar&mini_app_token=[redacted]&baz=1',
  );
  assert.equal(
    redactRequestUrl('/ws?%6dini_app_token=SECRET_JWT_123'),
    '/ws?%6dini_app_token=[redacted]',
  );
});

test('默认模式：正常 200 / 302 不产生任何访问日志', async () => {
  const { app, parseLogs } = createTestApp({ enableFull: httpRequestLogEnabled({}) });
  app.get('/health', async () => ({ ok: true }));
  app.get('/redirect', async (_req, reply) => reply.redirect('/health'));

  const res1 = await app.inject({ method: 'GET', url: '/health' });
  const res2 = await app.inject({ method: 'GET', url: '/redirect' });
  await app.close();

  assert.equal(res1.statusCode, 200);
  assert.equal(res2.statusCode, 302);
  assert.deepEqual(parseLogs(), []);
});

test('默认模式：400 / 404 输出 warn（40），500 输出 error（50），含状态码与耗时', async () => {
  const { app, parseLogs } = createTestApp();
  app.get('/bad', async (_req, reply) => reply.code(400).send({ error: 'bad' }));
  app.get('/boom', async (_req, reply) => reply.code(500).send({ error: 'boom' }));

  await app.inject({ method: 'GET', url: '/bad' });
  await app.inject({ method: 'GET', url: '/missing' });
  await app.inject({ method: 'GET', url: '/boom' });
  await app.close();

  const logs = parseLogs();
  assert.equal(logs.length, 3);

  assert.equal(logs[0].level, 40);
  assert.equal(logs[0].msg, 'request warning');
  assert.equal(logs[0].res?.statusCode, 400);
  assert.equal(typeof logs[0].responseTime, 'number');

  assert.equal(logs[1].level, 40);
  assert.equal(logs[1].msg, 'request warning');
  assert.equal(logs[1].res?.statusCode, 404);
  assert.equal(typeof logs[1].responseTime, 'number');

  assert.equal(logs[2].level, 50);
  assert.equal(logs[2].msg, 'request error');
  assert.equal(logs[2].res?.statusCode, 500);
  assert.equal(typeof logs[2].responseTime, 'number');
});

test('默认模式：超过慢阈值的 200 输出 warn（slow http request）', async () => {
  const { app, parseLogs } = createTestApp({ slowMs: 30 });
  app.get('/fast', async () => ({ ok: true }));
  app.get('/slow', async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return { ok: true };
  });

  await app.inject({ method: 'GET', url: '/fast' });
  await app.inject({ method: 'GET', url: '/slow' });
  await app.close();

  const logs = parseLogs();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, 40);
  assert.equal(logs[0].msg, 'slow http request');
  assert.equal(logs[0].res?.statusCode, 200);
  assert.ok((logs[0].responseTime ?? 0) >= 30);
});

test('默认模式：异常与慢请求日志中的 code / state / mini_app_token 均被脱敏', async () => {
  const { app, lines, parseLogs } = createTestApp({ slowMs: 30 });
  app.get('/auth/github/callback', async (_req, reply) => reply.code(400).send('bad'));
  app.get('/auth/linuxdo/callback', async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return 'ok';
  });
  app.get('/ws', async (_req, reply) => reply.code(401).send('Unauthorized'));

  await app.inject({
    method: 'GET',
    url: '/auth/github/callback?code=GH_CODE_SECRET&state=GH_STATE_SECRET',
  });
  await app.inject({
    method: 'GET',
    url: '/auth/linuxdo/callback?code=LD_CODE_SECRET&state=LD_STATE_SECRET',
  });
  await app.inject({
    method: 'GET',
    url: '/ws?mini_app_token=MAPP_TOKEN_SECRET',
  });
  await app.close();

  const all = lines.join('\n');
  for (const secret of [
    'GH_CODE_SECRET',
    'GH_STATE_SECRET',
    'LD_CODE_SECRET',
    'LD_STATE_SECRET',
    'MAPP_TOKEN_SECRET',
  ]) {
    assert.ok(!all.includes(secret), `日志不得包含敏感值 ${secret}`);
  }

  const logs = parseLogs();
  assert.equal(logs.length, 3);
  assert.equal(logs[0].req?.url, '/auth/github/callback?code=[redacted]&state=[redacted]');
  assert.equal(logs[1].req?.url, '/auth/linuxdo/callback?code=[redacted]&state=[redacted]');
  assert.equal(logs[2].req?.url, '/ws?mini_app_token=[redacted]');
});

test('HTTP_REQUEST_LOG=1 时恢复 Fastify 原生 incoming request / request completed 全量日志', async () => {
  const { app, parseLogs } = createTestApp({
    enableFull: httpRequestLogEnabled({ HTTP_REQUEST_LOG: '1' }),
  });
  app.get('/health', async () => ({ ok: true }));

  const res = await app.inject({ method: 'GET', url: '/health' });
  await app.close();

  assert.equal(res.statusCode, 200);
  const msgs = parseLogs().map((entry) => entry.msg);
  assert.ok(msgs.includes('incoming request'), '应包含 incoming request');
  assert.ok(msgs.includes('request completed'), '应包含 request completed');
});
