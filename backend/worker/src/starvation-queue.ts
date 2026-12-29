// AISLG-373：刷新候选时保留每城复查时间。单城事务不可中断，预算只限制领取下一座。
export const STARVATION_TICK_MS = 10_000;
export const SLICE_LIMIT = 10;
export const SLICE_MS = 150;
const AGE_MS = 30_000;

export interface StarvationCandidate {
  id: string;
  mutiny_next_at: Date | null;
  starve_warned_at: Date | null;
  empty: boolean;
}

interface Entry {
  id: string;
  due: number;
  mutiny: number;
  urgent: boolean;
}

export class StarvationQueue {
  private entries = new Map<string, Entry>();
  private refreshAt = 0;
  private served = 0;

  needsRefresh(now: number) {
    return now >= this.refreshAt;
  }

  refresh(rows: StarvationCandidate[], now: number) {
    const next = new Map<string, Entry>();
    for (const row of rows) {
      const prev = this.entries.get(row.id);
      const mutiny = row.mutiny_next_at?.getTime() ?? Infinity;
      next.set(row.id, {
        id: row.id,
        due: prev?.due ?? now,
        mutiny,
        urgent: row.empty || !!row.starve_warned_at || !!row.mutiny_next_at,
      });
    }
    this.entries = next;
    this.refreshAt = now + STARVATION_TICK_MS;
  }

  get size() { return this.entries.size; }

  async runSlice(
    now: number,
    evaluate: (id: string) => Promise<number | null>,
    elapsed: () => number,
  ) {
    const ready: Entry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.due <= now) ready.push(entry);
    }
    const priority = (e: Entry) => e.mutiny <= now ? 0 : e.urgent ? 1 : 2;
    const oldest = (a: Entry, b: Entry) => a.due - b.due;
    ready.sort((a, b) => priority(a) - priority(b) || oldest(a, b) || a.mutiny - b.mutiny);
    // 每五次至少给已等待 30 秒的最老候选一次机会，计数跨 tick 保留。
    const aged = ready.filter(e => now - e.due >= AGE_MS).sort(oldest);
    const taken = new Set<Entry>();
    let urgentIndex = 0;
    let agedIndex = 0;
    while (taken.size < Math.min(ready.length, SLICE_LIMIT) && elapsed() < SLICE_MS) {
      while (taken.has(ready[urgentIndex])) urgentIndex++;
      while (taken.has(aged[agedIndex])) agedIndex++;
      const entry = this.served % 5 === 4 && agedIndex < aged.length ? aged[agedIndex] : ready[urgentIndex];
      taken.add(entry);
      this.served++;
      // 事务失败或提交后通知异常时稍后重读数据库，不能让单个坏城每个 tick 都阻塞队首。
      entry.due = now + STARVATION_TICK_MS;
      const due = await evaluate(entry.id);
      if (due === null) this.entries.delete(entry.id);
      else entry.due = due;
    }
    let oldestWait = 0;
    for (const e of ready) {
      if (!taken.has(e)) oldestWait = Math.max(oldestWait, now - e.due);
    }
    return { checked: taken.size, pending: ready.length - taken.size, oldestWait };
  }
}
