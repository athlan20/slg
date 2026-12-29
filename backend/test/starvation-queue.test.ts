import test from 'node:test';
import assert from 'node:assert/strict';
import { StarvationQueue, type StarvationCandidate } from '../worker/src/starvation-queue';

function city(id: string, extra: Partial<StarvationCandidate> = {}): StarvationCandidate {
  return { id, empty: false, starve_warned_at: null, mutiny_next_at: null, ...extra };
}

test('候选刷新保留进度，800 座冷启动每轮最多 10 座，按实际评估时间错开下轮', async () => {
  const q = new StarvationQueue();
  const cities = Array.from({length: 800}, (_, i) => city(String(i)));
  const seen = new Set<string>();
  for (let i = 0; i < 80; i++) {
    const now = i * 1000;
    assert.equal(q.needsRefresh(now), i % 10 === 0);
    if (q.needsRefresh(now)) q.refresh(cities, now);
    const stats = await q.runSlice(now, async id => {
      assert.ok(!seen.has(id));
      seen.add(id);
      return now + 300000;
    }, () => 0);
    assert.equal(stats.checked, 10);
    assert.equal(stats.pending, 790 - i * 10);
  }
  assert.equal(seen.size, 800);
  const next = await q.runSlice(300000, async () => null, () => 0);
  assert.deepEqual(next, { checked: 10, pending: 0, oldestWait: 0 });
  assert.equal(q.size, 790);
  q.refresh([], 310000);
  assert.equal(q.size, 0);
});

test('优先哗变、预警，单城可以跨过预算，预算耗尽不再领取', async () => {
  const q = new StarvationQueue();
  q.refresh([city('normal'), city('warn', { starve_warned_at: new Date(1) }),
    city('now', { mutiny_next_at: new Date(1) })], 100);
  const ids: string[] = [];
  let elapsed = 0;
  const stats = await q.runSlice(100, async id => {
    ids.push(id);
    elapsed += 90;
    return 300000;
  }, () => elapsed);
  assert.deepEqual(ids, ['now', 'warn']);
  assert.equal(stats.pending, 1);
  assert.equal((await q.runSlice(1100, async () => null, () => 150)).checked, 0);
  assert.equal((await q.runSlice(2100, async () => null, () => 0)).checked, 1);
});

test('持续新增紧急城且每轮只够一城时，老候选仍可推进', async () => {
  const q = new StarvationQueue();
  const normal = city('old');
  q.refresh([normal], 0);
  const seen: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const now = 30000 + i * 10000;
    q.refresh([normal, city('urgent' + i, { empty: true })], now);
    let elapsed = 0;
    await q.runSlice(now, async id => {
      seen.push(id);
      elapsed = 150;
      return now + 300000;
    }, () => elapsed);
  }
  assert.equal(seen[4], 'old');
});

test('单城失败退避，后续城先执行，候选刷新后失败城仍能重试', async () => {
  const q = new StarvationQueue();
  const rows = [city('a'), city('b')];
  q.refresh(rows, 0);
  await assert.rejects(q.runSlice(0, async () => { throw new Error('lock'); }, () => 0));
  const ids: string[] = [];
  const check = async (id: string) => { ids.push(id); return 300000; };
  await q.runSlice(1000, check, () => 0);
  q.refresh(rows, 10000);
  await q.runSlice(10000, check, () => 0);
  assert.deepEqual(ids, ['b', 'a']);
});
