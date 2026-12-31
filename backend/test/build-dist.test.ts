// AISLG-385：后端 TypeScript 编译构建与纯 JS（无 tsx）模块加载验证。
// 不依赖数据库，不触发 API / Worker 的 main() 启动流程。

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const BACKEND_DIR = resolve(__dirname, '..');
const DIST_DIR = join(BACKEND_DIR, 'dist');

function runNodeEval(code: string): string {
  return execFileSync(process.execPath, ['-e', code], {
    cwd: BACKEND_DIR,
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '' },
  });
}

test.before(() => {
  execFileSync('npm', ['run', 'build'], {
    cwd: BACKEND_DIR,
    stdio: 'pipe',
    shell: process.platform === 'win32',
  });
});

test('npm run build 产出预期目录结构且不包含 test/', () => {
  for (const rel of [
    'api/src/index.js',
    'api/src/index.js.map',
    'api/src/handlers.js',
    'api/src/chat-words.js',
    'worker/src/index.js',
    'worker/src/index.js.map',
    'common/src/protocol.js',
    'scripts/gen-agent-api.js',
  ]) {
    assert.ok(existsSync(join(DIST_DIR, rel)), `缺少构建产物：dist/${rel}`);
  }
  assert.ok(!existsSync(join(DIST_DIR, 'test')), 'dist/ 不应包含 test/ 产物');
  const scriptFiles = readdirSync(join(DIST_DIR, 'scripts')).filter((name) => name.endsWith('.js'));
  assert.ok(scriptFiles.length > 0, 'dist/scripts/ 应产出 JS 脚本');
});

test('纯 Node 可正确加载 dist/api/src/chat-words.js 并定位 backend/config 词表', () => {
  const expectedLocal = join(BACKEND_DIR, 'config/chat-banned-words.txt');
  const expectedExample = join(BACKEND_DIR, 'config/chat-banned-words.example.txt');
  const script = `
    const assert = require('node:assert/strict');
    const mod = require('./dist/api/src/chat-words.js');
    assert.equal(mod.CHAT_WORDS_LOCAL_PATH, ${JSON.stringify(expectedLocal)});
    assert.equal(mod.CHAT_WORDS_EXAMPLE_PATH, ${JSON.stringify(expectedExample)});
    const filter = mod.initBannedWordFilter({});
    assert.ok(filter.size >= 1, 'default word list should load at least 1 entry');
    const exampleFilter = mod.initBannedWordFilter({ CHAT_BANNED_WORDS_FILE: mod.CHAT_WORDS_EXAMPLE_PATH });
    assert.equal(exampleFilter.mask('你好示例屏蔽词'), '你好*****');
    console.log('ok:' + filter.size);
  `;
  const output = runNodeEval(script);
  assert.match(output, /ok:\d+/);
});

test('纯 Node 可加载 API/Worker 核心模块且无缺失依赖或导出错位', () => {
  const script = `
    const assert = require('node:assert/strict');
    const handlers = require('./dist/api/src/handlers.js');
    assert.equal(typeof handlers.handleMessage, 'function');
    assert.equal(typeof handlers.handleConnectionClosed, 'function');

    const dueProbe = require('./dist/worker/src/due-probe.js');
    assert.equal(typeof dueProbe.probeDueWork, 'function');
    assert.ok(dueProbe.ALL_DUE && typeof dueProbe.ALL_DUE === 'object');

    const queueTick = require('./dist/worker/src/queue-tick.js');
    assert.equal(typeof queueTick.processDueBuilds, 'function');
    assert.equal(typeof queueTick.processDueRecruits, 'function');

    const worldTick = require('./dist/worker/src/world-tick.js');
    assert.equal(typeof worldTick.processDueMarches, 'function');

    const seasonTick = require('./dist/worker/src/season-tick.js');
    assert.equal(typeof seasonTick.processSeasonTick, 'function');
    console.log('modules-ok');
  `;
  const output = runNodeEval(script);
  assert.match(output, /modules-ok/);
});

test('API 与 Worker 入口 JS 语法正确且所有 require 目标均可解析（不触发 main）', () => {
  const entries = [
    join(DIST_DIR, 'api/src/index.js'),
    join(DIST_DIR, 'worker/src/index.js'),
  ];
  for (const entry of entries) {
    execFileSync(process.execPath, ['--check', entry], { cwd: BACKEND_DIR, stdio: 'pipe' });
    const source = readFileSync(entry, 'utf8');
    const requires = [...source.matchAll(/\brequire\((["'])([^"']+)\1\)/g)].map((m) => m[2]);
    assert.ok(requires.length > 0, `${entry} 应包含 require 调用`);
    const verifyScript = `
      const { createRequire } = require('node:module');
      const req = createRequire(${JSON.stringify(entry)});
      for (const spec of ${JSON.stringify(requires)}) {
        req.resolve(spec);
      }
      console.log('resolved:' + ${requires.length});
    `;
    const output = runNodeEval(verifyScript);
    assert.match(output, /resolved:\d+/);
    assert.ok(existsSync(dirname(entry)));
  }
});
