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

test('Agent 一分钟内第 201 次 GET_STATE 被拒，等到 retryAfterMs 后恢复', () => {
  const { rl, t } = make();
  const limit = RATE_LIMIT_QUOTAS.agent.perOp[STATE];
  assert.equal(limit, 200);
  for (let i = 0; i < limit; i += 1) {
    assert.equal(rl.check('a1', 'agent', STATE).allowed, true);
    t.now += 200;
  }
  const denied = rl.check('a1', 'agent', STATE);
  assert.equal(denied.allowed, false);
  // 第 1 次在 40 秒前：还需 20 秒
  assert.equal(denied.retryAfterMs, 20_000);
  t.now += denied.retryAfterMs;
  assert.equal(rl.check('a1', 'agent', STATE).allowed, true);
});

test('retryAfterMs 向上取整到 100ms', () => {
  const { rl, t } = make();
  const limit = RATE_LIMIT_QUOTAS.agent.perOp[MAP];
  assert.equal(limit, 200);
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

test('空闲 60 秒的账号条目被回收', () => {
  const { rl, t } = make();
  rl.check('a1', 'agent', STATE);
  rl.check('a2', 'agent', STATE);
  assert.equal(rl.size(), 2);
  t.now += 30_000;
  rl.check('a2', 'agent', STATE);
  t.now += 30_000;
  assert.equal(rl.sweep(), 1);
  assert.equal(rl.size(), 1);
});

test('放行快照：精确毫秒、无 limitedBy、op 独立且总量共享', () => {
  const { rl, t } = make();
  const first = rl.check('a1', 'agent', STATE);
  assert.equal(first.allowed, true);
  assert.deepEqual(first.rateLimit, {
    windowMs: 60_000,
    total: { limit: 2000, remaining: 1999, nextRefillInMs: 60_000 },
    op: { limit: 200, remaining: 199, nextRefillInMs: 60_000 },
  });
  assert.equal('limitedBy' in first.rateLimit, false);

  t.now += 250;
  const second = rl.check('a1', 'agent', MAP);
  assert.deepEqual(second.rateLimit, {
    windowMs: 60_000,
    total: { limit: 2000, remaining: 1998, nextRefillInMs: 59_750 },
    op: { limit: 200, remaining: 199, nextRefillInMs: 60_000 },
  });
});

test('无 op 上限时快照省略 op', () => {
  const { rl } = make();
  const decision = rl.check('a1', 'agent', OTHER);
  assert.equal(decision.allowed, true);
  assert.deepEqual(decision.rateLimit, {
    windowMs: 60_000,
    total: { limit: 2000, remaining: 1999, nextRefillInMs: 60_000 },
  });
  assert.equal('op' in decision.rateLimit, false);
});

test('仅总量触限且 op 队列为空：limitedBy=total、op 下次恢复为 0', () => {
  const { rl } = make();
  const total = RATE_LIMIT_QUOTAS.agent.total;
  for (let i = 0; i < total; i += 1) {
    assert.equal(rl.check('a1', 'agent', OTHER).allowed, true);
  }
  const denied = rl.check('a1', 'agent', STATE);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 60_000);
  assert.deepEqual(denied.rateLimit, {
    windowMs: 60_000,
    total: { limit: 2000, remaining: 0, nextRefillInMs: 60_000 },
    op: { limit: 200, remaining: 200, nextRefillInMs: 0 },
    limitedBy: 'total',
  });
});

test('单项与总量同时触限：limitedBy=both', () => {
  const { rl, t } = make();
  rl.check('a1', 'agent', OTHER);
  t.now += 1000;
  const opLimit = RATE_LIMIT_QUOTAS.agent.perOp[STATE];
  for (let i = 0; i < opLimit; i += 1) {
    rl.check('a1', 'agent', STATE);
    t.now += 100;
  }
  const total = RATE_LIMIT_QUOTAS.agent.total;
  for (let i = 0; i < total - opLimit - 1; i += 1) {
    rl.check('a1', 'agent', OTHER);
  }
  const denied = rl.check('a1', 'agent', STATE);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 40_000);
  assert.deepEqual(denied.rateLimit, {
    windowMs: 60_000,
    total: { limit: 2000, remaining: 0, nextRefillInMs: 39_000 },
    op: { limit: 200, remaining: 0, nextRefillInMs: 40_000 },
    limitedBy: 'both',
  });
});

test('被拒不扣计数：连续拒绝的快照保持不变', () => {
  const { rl } = make();
  const opLimit = RATE_LIMIT_QUOTAS.agent.perOp[MAP];
  for (let i = 0; i < opLimit; i += 1) {
    rl.check('a1', 'agent', MAP);
  }
  const first = rl.check('a1', 'agent', MAP);
  const second = rl.check('a1', 'agent', MAP);
  assert.equal(first.allowed, false);
  assert.equal(second.allowed, false);
  assert.deepEqual(first.rateLimit, second.rateLimit);
  assert.equal(first.rateLimit.op?.remaining, 0);
  assert.equal(first.rateLimit.total.remaining, RATE_LIMIT_QUOTAS.agent.total - opLimit);
  assert.equal(first.rateLimit.limitedBy, 'op');
});

test('逐笔恢复：每过一笔到期只放行一笔', () => {
  const { rl, t } = make();
  const limit = RATE_LIMIT_QUOTAS.agent.perOp[STATE];
  for (let i = 0; i < limit; i += 1) {
    rl.check('a1', 'agent', STATE);
    t.now += 100;
  }
  const denied = rl.check('a1', 'agent', STATE);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 40_000);

  t.now += denied.retryAfterMs;
  const recovered = rl.check('a1', 'agent', STATE);
  assert.equal(recovered.allowed, true);
  assert.equal(recovered.rateLimit.op?.remaining, 0);

  const stillDenied = rl.check('a1', 'agent', STATE);
  assert.equal(stillDenied.allowed, false);
  assert.equal(stillDenied.retryAfterMs, 100);
  assert.equal(stillDenied.rateLimit.limitedBy, 'op');

  t.now += 100;
  assert.equal(rl.check('a1', 'agent', STATE).allowed, true);
});

test('共享与隔离：同账号 op 共享总量、op 各自独立，角色与账号互不影响', () => {
  const { rl } = make();
  const stateFirst = rl.check('a1', 'agent', STATE).rateLimit;
  assert.equal(stateFirst.total.remaining, 1999);
  assert.equal(stateFirst.op?.remaining, 199);

  const map = rl.check('a1', 'agent', MAP).rateLimit;
  assert.equal(map.total.remaining, 1998);
  assert.equal(map.op?.remaining, 199);

  const stateSecond = rl.check('a1', 'agent', STATE).rateLimit;
  assert.equal(stateSecond.total.remaining, 1997);
  assert.equal(stateSecond.op?.remaining, 198);

  assert.deepEqual(rl.check('a1', 'player', STATE).rateLimit, {
    windowMs: 60_000,
    total: { limit: 1200, remaining: 1199, nextRefillInMs: 60_000 },
    op: { limit: 120, remaining: 119, nextRefillInMs: 60_000 },
  });

  const otherAccount = rl.check('a2', 'agent', STATE).rateLimit;
  assert.equal(otherAccount.total.remaining, 1999);
  assert.equal(otherAccount.op?.remaining, 199);
});

test('canAfford 只读预判：不建桶、不扣费，准确反映 op 与 total 余额', () => {
  const { rl, t } = make();
  assert.equal(rl.canAfford('fresh', 'agent', STATE, 1), true);
  assert.equal(rl.size(), 0, '未命中桶时 canAfford 不应创建新条目');

  const limit = RATE_LIMIT_QUOTAS.agent.perOp[STATE];
  for (let i = 0; i < limit; i += 1) {
    rl.check('a1', 'agent', STATE);
  }
  assert.equal(rl.canAfford('a1', 'agent', STATE, 1), false);
  assert.equal(rl.canAfford('a1', 'agent', 161, 1), false, 'GET_CITIES_STATE 共用 op 10 额度');
  t.now += RATE_LIMIT_WINDOW_MS;
  assert.equal(rl.canAfford('a1', 'agent', 161, 1), true);
});
