import { addMetric } from '../../common/src/perf';
// 出征与侦察的同城进程内串行排队（AISLG-353）：
// 在借数据库连接之前按城池 key 排队，避免同城并发请求同时占满连接池并在库锁上空等；
// 不同城池之间完全并发、互不阻塞。

/** 生成出征/侦察队列 key：指定城池时按城池隔离，缺省（主城未显式传入）时按账号隔离 */
export function cityMarchQueueKey(accountId: string, cityId?: string | null): string {
  return cityId ? `city:${cityId}` : `account:${accountId}`;
}

/** 按 key FIFO 串行化的轻量异步队列；某 key 无等待者时自动从 Map 删除 */
export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(key, tail);

    return prev.then(fn, fn).finally(() => {
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
      release();
    });
  }

  /** 当前仍有在途/排队任务的 key 数量（用于单测验证自动清理） */
  size(): number {
    return this.tails.size;
  }
}

const defaultCityMarchQueue = new KeyedSerialQueue();

export function runInCityMarchQueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  return defaultCityMarchQueue.run(key, () => {
    addMetric('queue_ms', performance.now() - start);
    return fn();
  });
}
