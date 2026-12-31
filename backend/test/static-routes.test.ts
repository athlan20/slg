import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import fastify from 'fastify';
import { registerCors } from '../api/src/cors';
import {
  registerStaticRoutes,
  resolveFrontendDistDir,
  resolveSafeStaticPath,
  staticRoutesEnabled,
} from '../api/src/static-routes';

let dir: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'slg-static-routes-'));
  mkdirSync(join(dir, 'static', 'js'), { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>SLG</title>');
  writeFileSync(join(dir, 'static', 'js', 'app.abc123.js'), 'console.log("ok");');
  writeFileSync(join(dir, 'verify.txt'), 'site-verification-token');
  writeFileSync(join(dir, 'secret.env'), 'SHOULD_NOT_SERVE');
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('resolveFrontendDistDir 兼容源码与 dist/ 两种路径并支持环境变量覆盖', () => {
  const backendRoot = resolve(__dirname, '..');
  const expected = resolve(backendRoot, '../frontend/dist');
  assert.equal(resolveFrontendDistDir({}, join(backendRoot, 'api', 'src')), expected);
  assert.equal(resolveFrontendDistDir({}, join(backendRoot, 'dist', 'api', 'src')), expected);
  assert.equal(resolveFrontendDistDir({ FRONTEND_DIST_DIR: '/custom/front' }), resolve('/custom/front'));
});

test('staticRoutesEnabled 默认开启，仅 0 / false / no 关闭', () => {
  assert.equal(staticRoutesEnabled({}), true);
  assert.equal(staticRoutesEnabled({ SERVE_FRONTEND_DIST: '1' }), true);
  assert.equal(staticRoutesEnabled({ SERVE_FRONTEND_DIST: '0' }), false);
  assert.equal(staticRoutesEnabled({ SERVE_FRONTEND_DIST: 'FALSE' }), false);
  assert.equal(staticRoutesEnabled({ SERVE_FRONTEND_DIST: 'no' }), false);
});

test('resolveSafeStaticPath 拦截路径逃逸、非法编码与空字节', () => {
  assert.equal(resolveSafeStaticPath(dir, '/static/../../etc/passwd'), null);
  assert.equal(resolveSafeStaticPath(dir, '/static/%2e%2e/%2e%2e/etc/passwd'), null);
  assert.equal(resolveSafeStaticPath(dir, '/%E0%A4%A'), null);
  assert.equal(resolveSafeStaticPath(dir, '/verify.txt%00.html'), null);
  assert.equal(resolveSafeStaticPath(dir, '/static/js/app.abc123.js?v=1'), join(dir, 'static', 'js', 'app.abc123.js'));
});

test('静态托管路由正确返回首页、哈希资源与根级文件，且不覆盖已有 API 路由', async () => {
  const app = fastify({ logger: false });
  app.get('/health', async () => ({ ok: true }));
  registerStaticRoutes(app, dir);

  try {
    const health = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { ok: true });

    const root = await app.inject({ method: 'GET', url: '/' });
    assert.equal(root.statusCode, 200);
    assert.match(String(root.headers['content-type']), /^text\/html/);
    assert.equal(root.headers['cache-control'], 'no-cache');
    assert.match(root.body, /<title>SLG<\/title>/);

    const asset = await app.inject({ method: 'GET', url: '/static/js/app.abc123.js' });
    assert.equal(asset.statusCode, 200);
    assert.match(String(asset.headers['content-type']), /^text\/javascript/);
    assert.equal(asset.headers['cache-control'], 'public, max-age=604800');
    assert.equal(asset.body, 'console.log("ok");');

    const txt = await app.inject({ method: 'GET', url: '/verify.txt' });
    assert.equal(txt.statusCode, 200);
    assert.equal(txt.body, 'site-verification-token');

    const unsupported = await app.inject({ method: 'GET', url: '/secret.env' });
    assert.equal(unsupported.statusCode, 415);

    const nested = await app.inject({ method: 'GET', url: '/nested/path.txt' });
    assert.equal(nested.statusCode, 404);

    const traversalEncoded = await app.inject({ method: 'GET', url: '/static/js/..%2f..%2f..%2fpackage.json' });
    assert.equal(traversalEncoded.statusCode, 403);

    const traversalRoot = await app.inject({ method: 'GET', url: '/static/%2e%2e/%2e%2e/package.json' });
    assert.ok(traversalRoot.statusCode === 403 || traversalRoot.statusCode === 404);
  } finally {
    await app.close();
  }
});

test('版本化皮肤图支持 Linux.do 跨域，缺失素材不长缓存，其他多级目录仍不可读', async () => {
  const app = fastify();
  await registerCors(app);
  registerStaticRoutes(app, dir);
  const base = '/theme-assets/qianli-jiangshan/593af2cdb89f651f';
  const headers = { origin: 'https://linux.do' };
  try {
    for (const group of ['active', 'preview']) {
      const url = `${base}/${group}/buildings.webp`;
      const bytes = Buffer.from([0, 128, 255]);
      mkdirSync(join(dir, base, group), { recursive: true });
      writeFileSync(join(dir, url), bytes);
      const image = await app.inject({ url, headers });
      assert.equal(image.statusCode, 200);
      assert.deepEqual(image.rawPayload, bytes);
      assert.equal(image.headers['content-type'], 'image/webp');
      assert.equal(image.headers['access-control-allow-origin'], '*');
      assert.equal(image.headers['cache-control'], 'public, max-age=31536000, immutable, no-transform');
    }
    writeFileSync(join(dir, base, 'active', 'other.txt'), 'private');
    for (const url of [base + '/active/missing.webp', base + '/active/other.txt', '/theme-assets/remote-assets.json', '/nested/path.txt']) {
      const miss = await app.inject({ url, headers });
      assert.equal(miss.statusCode, 404);
      assert.equal(miss.headers['cache-control'], undefined);
    }
  } finally {
    await app.close();
  }
});
