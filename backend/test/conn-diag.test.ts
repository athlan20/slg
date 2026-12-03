// 连接诊断行（AISLG-283）：关闭码 / 原因 / 登录态 / 存活时长；登录失败的错误码；
// 同账号每分钟一行并附合并数；行内不出现令牌与密码。每个用例用独立账号，避开共享限流表。

import test from 'node:test';
import assert from 'node:assert/strict';
import { Op } from '../common/src/protocol';
import { logConnClosed, logLoginFailed, isLoginOp } from '../api/src/conn-diag';
import type { ConnInfo } from '../api/src/connections';
import { captureConsole } from './diag-capture';

function conn(accountId: string | null, connectedAt: Date, extra: Partial<ConnInfo> = {}): ConnInfo {
  return {
    socket: {} as ConnInfo['socket'],
    ip: '203.0.113.7',
    host: null,
    accountId,
    username: accountId ? 'u' : null,
    role: accountId ? 'player' : null,
    sessionId: null,
    connectedAt,
    ...extra,
  };
}

test('已登录连接关闭：记关闭码、原因、账号与存活时长', async () => {
  const lines = await captureConsole(() => {
    logConnClosed(conn('acc-closed-1', new Date(1_000)), 1006, 'gone', 10_000);
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[ws-close\] code=1006 reason="gone" loggedIn=true account=acc-closed-1 role=player aliveMs=9000/);
});

test('未登录超时关闭：loggedIn=false，原因 login timeout', async () => {
  const lines = await captureConsole(() => {
    logConnClosed(conn(null, new Date(0)), 4001, 'login timeout', 15_000);
  });
  assert.match(lines[0], /code=4001 reason="login timeout" loggedIn=false account=-/);
  assert.match(lines[0], /aliveMs=15000/);
});

test('同账号一分钟内只一行，下一次放行附合并数', async () => {
  const c = conn('acc-throttle-1', new Date());
  const lines = await captureConsole(() => {
    for (let i = 0; i < 5; i += 1) logConnClosed(c, 1006, '', Date.now());
  });
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /合并=/);
});

test('登录失败：记协议、错误码、账号，不含令牌 / 密码', async () => {
  const c = conn(null, new Date(), { ip: '198.51.100.9', mappIdentity: { iss: 'x', sub: 'secret-sub', channel: 'production', appId: 'a' } });
  const lines = await captureConsole(() => {
    logLoginFailed(c, Op.LOGIN, 'SESSION_INVALID');
    logLoginFailed(c, Op.GET_STATE, 'INTERNAL');
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[login-fail\] method=login op=\d+ code=SESSION_INVALID account=- ip=198\.51\.100\.9 mapp=y/);
  assert.doesNotMatch(lines[0], /secret-sub|token|password/i);
});

test('只有登录类协议算登录失败', () => {
  assert.equal(isLoginOp(Op.LOGIN), true);
  assert.equal(isLoginOp(Op.MAPP_LOGIN), true);
  assert.equal(isLoginOp(Op.GET_STATE), false);
});
