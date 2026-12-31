// 运行方式和对照数据见 docs/march-push-optout-benchmark.md。
import assert from 'node:assert/strict';
import test from 'node:test';
import type { WebSocket } from 'ws';
import { ConnectionRegistry, type ConnInfo } from '../api/src/connections';
import { handleMessage } from '../api/src/handlers';
import { Op, type ResponseFrame } from '../common/src/protocol';
import type { BatchMarchResponseData } from '../common/src/batch-march';
import { createBatchMarchHarness, seedAccountCity, seedWildernessRange } from './batch-march-harness';

test('AISLG-407 对照同城 10 队行军的发送帧、UTF-8 字节和序列化次数', {
  skip: !process.env.TEST_DATABASE_URL,
  timeout: 30_000,
}, async (t) => {
  const samples = 12;
  const h = await createBatchMarchHarness('push_benchmark');
  const registry = new ConnectionRegistry();
  const ctx = { pool: h.writePool, readPool: h.readPool, registry, passwordDisabledHosts: new Set<string>() };
  const records = Array.from({ length: 4 }, () => ({ frames: 0, bytes: 0 }));
  const stringify = JSON.stringify;
  let serializations = 0;
  const countedStringify = new Proxy(stringify, {
    apply(target, thisArg, args) {
      const frame = args[0];
      if ((frame?.op === Op.PUSH_MARCH_STATE && frame.push === true) || (frame?.op === Op.BATCH_MARCH && typeof frame.ok === 'boolean')) {
        serializations += 1;
      }
      return Reflect.apply(target, thisArg, args);
    },
  });
  try {
    for (let sample = 0; sample < samples; sample += 1) {
      const x = 100 + sample * 12;
      const { accountId, cityId } = await seedAccountCity(h.setupPool, `bench-${sample}`, x, 100, { gov: 15, parade: 15, militia: 100 });
      const marches = Array.from({ length: 10 }, (_, i) => ({ x: x + i, y: 101, troops: { militia: 1 }, task: 'plunder' }));
      await seedWildernessRange(h.setupPool, marches);
      const responses: ResponseFrame[] = [];
      const connections = records.map((record, index) => {
        const socket = {
          OPEN: 1, readyState: 1,
          send(raw: string) {
            record.frames += 1;
            record.bytes += Buffer.byteLength(raw, 'utf8');
            if (index === 2) responses.push(JSON.parse(raw));
          },
        } as unknown as WebSocket;
        const conn: ConnInfo = {
          socket, ip: null, host: null, accountId: null, username: null,
          role: index === 0 ? 'player' : 'agent', sessionId: null, connectedAt: new Date(),
        };
        if (index >= 2) Object.assign(conn, { subscribePushes: false });
        registry.bind(conn, accountId);
        return conn;
      });
      const raw = stringify({ op: Op.BATCH_MARCH, seq: 1, data: { cityId, marches } });
      JSON.stringify = countedStringify;
      try {
        await handleMessage(ctx, connections[2], raw);
      } finally {
        JSON.stringify = stringify;
      }
      const response = responses[0];
      assert.ok(response?.ok);
      assert.equal((response.data as unknown as BatchMarchResponseData).results.filter((result) => result.ok).length, 10);
      assert.equal(response.rateLimit?.total.remaining, response.rateLimit!.total.limit - 10);
      for (const conn of connections) registry.remove(conn);
    }
    const expectedObserverFrames = process.env.PUSH_BENCHMARK_BASELINE === '1' ? samples * 10 : 0;
    assert.deepEqual(records.map(({ frames }) => frames), [samples * 10, samples * 10, samples, expectedObserverFrames]);
    assert.equal(serializations, records.reduce((sum, { frames }) => sum + frames, 0));
    t.diagnostic(stringify({
      samples, marches: samples * 10,
      main: records[0], legacy: records[1], requestAuxiliary: records[2], observingAuxiliary: records[3],
      serializations, bytes: records.reduce((sum, { bytes }) => sum + bytes, 0),
    }));
  } finally {
    await h.close();
  }
});
