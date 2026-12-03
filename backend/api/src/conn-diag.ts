// 连接诊断（AISLG-283）：WebSocket 关闭与登录失败各记一行，用来定位「连上又断」的重连风暴。
//  [ws-close]   连接关闭：关闭码、原因、是否已登录、accountId、连接存活时长
//  [login-fail] 登录类协议失败：协议号、错误码、登录方式、accountId（有则记）、来源 IP
// 同账号（未登录取来源 IP）同类每分钟最多 1 行，被合并的条数附在行尾「合并=N」（见 diagLogThrottled）。
// 只记错误码与标识，绝不记令牌、密码、授权码等凭据。

import { diagLogThrottled, oneLine } from '../../common/src/diag-log';
import { Op } from '../../common/src/protocol';
import type { ConnInfo } from './connections';

/** 同类行的限流窗口：每个账号每分钟最多一行 */
export const CONN_DIAG_WINDOW_MS = 60_000;

/** 登录类协议 → 登录方式（只含「登录」动作本身，不含绑定、授权发起） */
const LOGIN_OP_METHOD = new Map<number, string>([
  [Op.LOGIN, 'login'],
  [Op.MAPP_LOGIN, 'mapp'],
  [Op.GOOGLE_LOGIN, 'google'],
  [Op.OAUTH_REDEEM, 'oauth-redeem'],
]);

export function isLoginOp(op: number): boolean {
  return LOGIN_OP_METHOD.has(op);
}

function who(conn: ConnInfo): string {
  return conn.accountId ?? `ip:${conn.ip ?? '-'}`;
}

/** 连接关闭（socket 'close' 事件）。reason 取服务端或对端给的关闭原因，截断后记录 */
export function logConnClosed(conn: ConnInfo, code: number, reason: string, now: number = Date.now()): void {
  const aliveMs = Math.max(0, now - conn.connectedAt.getTime());
  const loggedIn = conn.accountId !== null;
  diagLogThrottled(
    `ws-close:${who(conn)}`,
    CONN_DIAG_WINDOW_MS,
    'ws-close',
    `code=${code} reason=${JSON.stringify(oneLine(reason, 60))} loggedIn=${loggedIn} account=${conn.accountId ?? '-'} role=${conn.role ?? '-'} aliveMs=${aliveMs} mapp=${conn.mappIdentity ? 'y' : 'n'}`,
    loggedIn ? 'info' : 'warn',
  );
}

/** 登录类协议返回错误时调用（非登录类协议忽略） */
export function logLoginFailed(conn: ConnInfo, op: number, errorCode: string): void {
  const method = LOGIN_OP_METHOD.get(op);
  if (!method) {
    return;
  }
  diagLogThrottled(
    `login-fail:${who(conn)}:${method}:${errorCode}`,
    CONN_DIAG_WINDOW_MS,
    'login-fail',
    `method=${method} op=${op} code=${errorCode} account=${conn.accountId ?? '-'} ip=${conn.ip ?? '-'} mapp=${conn.mappIdentity ? 'y' : 'n'} ageMs=${Math.max(0, Date.now() - conn.connectedAt.getTime())}`,
    'warn',
  );
}
