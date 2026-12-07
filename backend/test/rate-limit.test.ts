// 按账号限速（v128 引入，v130 配合 5 倍出征队列调整配额）：滑动窗口、retryAfterMs、角色分开计数、条目回收。

import test from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter } from '../api/src/rate-limit';
import { RATE_LIMIT_QUOTAS, RATE_LIMIT_WINDOW_MS } from '../common/src/rate-limit-config';

const STATE = 10;
const MAP = 30;
const TILE = 31;
const OTHER = 99;

function make(): { rl: RateLimiter; t: { now: number } } {
  const t = { now: 1_000_000 };
  return { rl: new RateLimiter(() => t.now), t };
}

test('Agent 一分钟内第 181 次 GET_STATE 被拒，等到 retryAfterMs 后恢复', () => {
  const { rl, t } = make();
  const limit = RATE_LIMIT_QUOTAS.agent.perOp[STATE];
  assert.equal(limit, 180);
  for (let i = 0; i < limit; i += 1) {
    assert.equal(rl.check('a1', 'agent', STATE).allowed, true);
    t.now += 200;
  }
  const denied = rl.check('a1', 'agent', STATE);
  assert.equal(denied.allowed, false);
  // 第 1 次在 36 秒前：还需 24 秒
  assert.equal(denied.retryAfterMs, 24_000);
  t.now += denied.retryAfterMs;
  assert.equal(rl.check('a1', 'agent', STATE).allowed, true);
});

test('retryAfterMs 向上取整到 100ms', () => {
  const { rl, t } = make();
  const limit = RATE_LIMIT_QUOTAS.agent.perOp[MAP];
  assert.equal(limit, 180);
  for (let i = 0; i < limit; i += 1) {
    rl.check('a1', 'agent', MAP);
  }
  t.now += 250;
  assert.equal(rl.check('a1', 'agent', MAP).retryAfterMs, 59_800);
  t.now += 1;
  assert.equal(rl.check('a1', 'agent', MAP).retryAfterMs, 59_800);
});

test('合计 2000 次对其他 op 生效；被拒请求不计入窗口', () => {
  const { rl, t } = make();
  const total = RATE_LIMIT_QUOTAS.agent.total;
  assert.equal(total, 2000);
  for (let i = 0; i < total; i += 1) {
    assert.equal(rl.check('a1', 'agent', OTHER).allowed, true);
  }
  t.now += 10;
  const denied = rl.check('a1', 'agent', OTHER);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 60_000);
  t.now += RATE_LIMIT_WINDOW_MS;
  assert.equal(rl.check('a1', 'agent', OTHER).allowed, true);
});

test('Agent 与网页分开计，不同账号互不影响', () => {
  const { rl } = make();
  const agentState = RATE_LIMIT_QUOTAS.agent.perOp[STATE];
  const playerTile = RATE_LIMIT_QUOTAS.player.perOp[TILE];
  assert.equal(playerTile, 240);
  for (let i = 0; i < agentState; i += 1) {
    rl.check('a1', 'agent', STATE);
  }
  assert.equal(rl.check('a1', 'agent', STATE).allowed, false);
  assert.equal(rl.check('a1', 'player', STATE).allowed, true);
  assert.equal(rl.check('a2', 'agent', STATE).allowed, true);
  for (let i = 0; i < playerTile - 1; i += 1) {
    rl.check('a1', 'player', TILE);
  }
  assert.equal(rl.check('a1', 'player', TILE).allowed, true);
  assert.equal(rl.check('a1', 'player', TILE).allowed, false);
});

test('同账号多连接合并计数（按账号而非连接）', () => {
  const { rl } = make();
  const agentTile = RATE_LIMIT_QUOTAS.agent.perOp[TILE];
  assert.equal(agentTile, 600);
  for (let i = 0; i < agentTile; i += 1) {
    assert.equal(rl.check('a1', 'agent', TILE).allowed, true);
  }
  assert.equal(rl.check('a1', 'agent', TILE).allowed, false);
});

test('空闲 60 秒的账号条目被回收，被拒统计可取出并清零', () => {
  const { rl, t } = make();
  rl.check('a1', 'agent', STATE);
  rl.check('a2', 'agent', STATE);
  assert.equal(rl.size(), 2);
  t.now += 30_000;
  rl.check('a2', 'agent', STATE);
  t.now += 30_000;
  assert.equal(rl.sweep(), 1);
  assert.equal(rl.size(), 1);
  const agentState = RATE_LIMIT_QUOTAS.agent.perOp[STATE];
  for (let i = 0; i < agentState; i += 1) {
    rl.check('a3', 'agent', STATE);
  }
  rl.check('a3', 'agent', STATE);
  assert.equal(rl.drainRejects(), 'a3:agent:10=1');
  assert.equal(rl.drainRejects(), null);
});
