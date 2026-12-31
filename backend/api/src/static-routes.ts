// 前端静态托管：把 frontend/dist 挂到 API 进程，使单端口（如 18080）同时提供
// 页面与 /ws。仅服务构建产物，不承担业务逻辑；页面与 API 的业务边界不变。
// 独立实现而不引 @fastify/static：产物是少量哈希文件，避免额外依赖。

import type { FastifyInstance, FastifyReply } from 'fastify';
import { existsSync, promises as fs } from 'node:fs';
import * as path from 'node:path';

/** 向上定位包含 package.json 的 backend/ 根目录，兼容 tsx（api/src）与纯 JS（dist/api/src）及任意工作目录 */
function resolveBackendRoot(startDir: string): string {
  let dir = startDir;
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return path.resolve(startDir, '../..');
}

export function resolveFrontendDistDir(env: NodeJS.ProcessEnv = process.env, startDir: string = __dirname): string {
  const configured = env.FRONTEND_DIST_DIR?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  return path.resolve(resolveBackendRoot(startDir), '../frontend/dist');
}

export function staticRoutesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SERVE_FRONTEND_DIST?.trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'no';
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/** 解析到 distDir 内的绝对路径；编码非法、含空字节或越界（../ 逃逸）返回 null */
export function resolveSafeStaticPath(distDir: string, urlPath: string): string | null {
  const rawPath = urlPath.split('?')[0];
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) {
    return null;
  }
  const clean = decoded.replace(/\/+$/, '') || '/index.html';
  const root = path.resolve(distDir);
  const abs = path.resolve(root, `.${clean}`);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    return null;
  }
  return abs;
}

async function sendFile(reply: FastifyReply, abs: string, themeAsset = false): Promise<FastifyReply> {
  const ext = path.extname(abs).toLowerCase();
  const type = CONTENT_TYPES[ext];
  if (!type) {
    return reply.code(415).send({ message: 'unsupported file type' });
  }
  let body: Buffer;
  try {
    body = await fs.readFile(abs);
  } catch {
    return reply.code(404).send({ message: 'Not Found' });
  }
  // 哈希文件名可长缓存；index.html 不缓存以便发布后立即生效
  if (themeAsset) {
    // 只对公开图片允许无凭据跨域，避免 CDN 缓存不同 Origin 的响应头。
    reply.header('access-control-allow-origin', '*');
    reply.header('cache-control', 'public, max-age=31536000, immutable, no-transform');
  } else if (path.basename(abs) === 'index.html') {
    reply.header('cache-control', 'no-cache');
  } else {
    reply.header('cache-control', 'public, max-age=604800');
  }
  reply.header('content-type', type);
  return reply.send(body);
}

export function registerStaticRoutes(
  app: FastifyInstance,
  distDir: string = resolveFrontendDistDir(),
): void {
  const root = path.resolve(distDir);

  app.get('/', async (_req, reply) => sendFile(reply, path.join(root, 'index.html')));

  app.get('/static/*', async (req, reply) => {
    const abs = resolveSafeStaticPath(root, req.url);
    if (!abs) {
      return reply.code(403).send({ message: 'Forbidden' });
    }
    return sendFile(reply, abs);
  });

  // 仅公开构建器生成的版本化 WebP，其他目录仍走原有规则。
  app.get('/theme-assets/*', async (req, reply) => {
    const raw = req.url.split('?')[0];
    if (!/^\/theme-assets\/[a-z0-9-]+\/[a-f0-9]{16}\/(preview|active)\/[a-z0-9-]+\.webp$/.test(raw)) {
      return reply.code(404).send({ message: 'Not Found' });
    }
    const abs = resolveSafeStaticPath(root, raw);
    if (!abs) return reply.code(403).send({ message: 'Forbidden' });
    return sendFile(reply, abs, true);
  });

  // dist 根级散文件（如站点所有权验证 *.txt）；只放行单段文件名，不递归目录
  app.get('/*', async (req, reply) => {
    const raw = req.url.split('?')[0];
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return reply.code(404).send({ message: 'Not Found' });
    }
    if (decoded.includes('..') || decoded.includes('\\') || decoded.slice(1).includes('/')) {
      return reply.code(404).send({ message: 'Not Found' });
    }
    const abs = resolveSafeStaticPath(root, decoded);
    if (!abs) {
      return reply.code(403).send({ message: 'Forbidden' });
    }
    return sendFile(reply, abs);
  });
}
