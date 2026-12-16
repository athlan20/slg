// AISLG-330：压测专用 WebSocket 客户端：可配置请求超时、连接关闭立即返回错误，不抛异常给测量循环。

import WebSocket from 'ws';
import type { ResponseFrame } from '../common/src/protocol';

export type PollReply =
  | { kind: 'frame'; frame: ResponseFrame; bytes: number; ms: number }
  | { kind: 'timeout'; ms: number; bytes: 0 }
  | { kind: 'closed'; ms: number; bytes: 0 };

interface Pending {
  resolve: (reply: PollReply) => void;
  timer: NodeJS.Timeout;
  startedAt: number;
}

function parseFrame(text: string): ResponseFrame {
  return JSON.parse(text) as ResponseFrame;
}

export class PollClient {
  private seq = 0;
  private closed = false;
  private readonly pending = new Map<number, Pending>();

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (raw: unknown) => {
      const text = Array.isArray(raw)
        ? Buffer.concat(raw as Buffer[]).toString('utf8')
        : String(raw);
      const bytes = Buffer.byteLength(text);
      let frame: ResponseFrame;
      try {
        frame = parseFrame(text);
      } catch {
        return;
      }
      if ((frame as ResponseFrame & { push?: boolean }).push === true || typeof frame.seq !== 'number') return;
      const waiter = this.pending.get(frame.seq);
      if (!waiter) return;
      this.pending.delete(frame.seq);
      clearTimeout(waiter.timer);
      waiter.resolve({ kind: 'frame', frame, bytes, ms: performance.now() - waiter.startedAt });
    });
    socket.on('close', () => {
      this.closed = true;
      for (const [seq, waiter] of this.pending) {
        this.pending.delete(seq);
        clearTimeout(waiter.timer);
        waiter.resolve({ kind: 'closed', ms: performance.now() - waiter.startedAt, bytes: 0 });
      }
    });
    socket.on('error', () => {
      // close 事件会随后清理所有在途请求
    });
  }

  static connect(url: string): Promise<PollClient> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.once('open', () => resolve(new PollClient(socket)));
      socket.once('error', reject);
    });
  }

  request(op: number, data: Record<string, unknown> | undefined, timeoutMs: number): Promise<PollReply> {
    if (this.closed || this.socket.readyState !== this.socket.OPEN) {
      return Promise.resolve({ kind: 'closed', ms: 0, bytes: 0 });
    }
    const seq = ++this.seq;
    const startedAt = performance.now();
    const payload = JSON.stringify({ op, seq, ...(data !== undefined ? { data } : {}) });
    return new Promise<PollReply>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        resolve({ kind: 'timeout', ms: performance.now() - startedAt, bytes: 0 });
      }, timeoutMs);
      this.pending.set(seq, { resolve, timer, startedAt });
      this.socket.send(payload, (err) => {
        if (!err) return;
        const waiter = this.pending.get(seq);
        if (!waiter) return;
        this.pending.delete(seq);
        clearTimeout(waiter.timer);
        resolve({ kind: 'closed', ms: performance.now() - startedAt, bytes: 0 });
      });
    });
  }

  close(): void {
    if (!this.closed) {
      this.socket.close();
    }
  }
}
