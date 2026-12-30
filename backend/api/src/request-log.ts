// 请求日志脱敏与精简（AISLG-173 / AISLG-388）：
// 1. fastify 的请求日志会原样记下 URL；回调地址的 code / state 以及任意路由的 mini_app_token
//    在日志里一律替换为 [redacted]，其他非敏感参数保持不变。
// 2. 默认关闭 Fastify 逐条 incoming request / request completed 噪音日志（可通过 HTTP_REQUEST_LOG=1/true/yes
//    重新开启），改为仅在 4xx / 5xx / 慢请求（默认 >= 1000ms）时输出精简告警或错误日志。

import type { FastifyInstance } from 'fastify';

const REDACTED = '[redacted]';
/** 查询串里含敏感参数的路由（末尾斜杠视为同一路由） */
const SENSITIVE_PATHS = new Set(['/auth/github/callback', '/auth/linuxdo/callback']);
const SECRET_PARAMS = new Set(['code', 'state']);
/** 任何路由上都需脱敏的查询参数（如 /ws 握手携带的 mini_app_token） */
const ALWAYS_SECRET_PARAMS = new Set(['mini_app_token']);
const ENABLED_VALUES = new Set(['1', 'true', 'yes']);

/** 慢 HTTP 请求告警阈值（毫秒） */
export const SLOW_HTTP_LOG_MS = 1000;

export interface AbnormalRequestLoggingOptions {
  /** 慢请求阈值（毫秒），默认 SLOW_HTTP_LOG_MS */
  slowMs?: number;
}

/** 是否开启 Fastify 全量 HTTP 访问日志：默认关闭，HTTP_REQUEST_LOG=1/true/yes 时开启 */
export function httpRequestLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.HTTP_REQUEST_LOG;
  if (typeof raw !== 'string') {
    return false;
  }
  return ENABLED_VALUES.has(raw.trim().toLowerCase());
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** 脱敏后的 URL：敏感回调路由的 code / state 及任意路由的 mini_app_token 被替换，其余原样保留 */
export function redactRequestUrl(url: string): string {
  const question = url.indexOf('?');
  if (question < 0) {
    return url;
  }
  const path = url.slice(0, question);
  const redactOauthParams = SENSITIVE_PATHS.has(path.replace(/\/+$/, ''));
  let changed = false;
  const parts = url
    .slice(question + 1)
    .split('&')
    .map((part) => {
      const eq = part.indexOf('=');
      const rawKey = eq < 0 ? part : part.slice(0, eq);
      const key = safeDecode(rawKey);
      if (ALWAYS_SECRET_PARAMS.has(key) || (redactOauthParams && SECRET_PARAMS.has(key))) {
        changed = true;
        return `${rawKey}=${REDACTED}`;
      }
      return part;
    });
  return changed ? `${path}?${parts.join('&')}` : url;
}

/** fastify 的 req 序列化器替代实现：字段与 fastify 默认一致，只有 url 经过脱敏 */
export function requestLogSerializer(req: {
  method?: string;
  url?: string;
  headers?: Record<string, unknown>;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number };
}): Record<string, unknown> {
  return {
    method: req.method,
    url: typeof req.url === 'string' ? redactRequestUrl(req.url) : req.url,
    version: req.headers?.['accept-version'],
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

/**
 * 在 disableRequestLogging 模式下注册轻量 onResponse 钩子：
 * 仅对 4xx / 5xx 或耗时达到 slowMs 的请求写日志，正常 1xx/2xx/3xx 快请求完全静默。
 */
export function registerAbnormalRequestLogging(
  app: FastifyInstance,
  opts: AbnormalRequestLoggingOptions = {},
): void {
  const slowMs = opts.slowMs ?? SLOW_HTTP_LOG_MS;
  app.addHook('onResponse', (request, reply, done) => {
    const statusCode = reply.statusCode;
    const responseTime = reply.elapsedTime;
    if (statusCode >= 500) {
      request.log.error(
        { req: request, res: { statusCode }, responseTime },
        'request error',
      );
    } else if (statusCode >= 400 || responseTime >= slowMs) {
      request.log.warn(
        { req: request, res: { statusCode }, responseTime },
        statusCode >= 400 ? 'request warning' : 'slow http request',
      );
    }
    done();
  });
}
