import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { cached, invalidate } from '../server/services/cache/redis.js';

test('cache shares concurrent fills and retries a failure only on a new request', async () => {
  let calls = 0;
  const compute = async () => ++calls;
  assert.deepEqual(await Promise.all(Array.from({ length: 12 }, () => cached('test:shared', 30_000, compute))), Array(12).fill(1));
  const failure = new Error('load failed');
  const fail = async () => { calls++; throw failure; };
  const results = await Promise.allSettled([cached('test:failure', 30_000, fail), cached('test:failure', 30_000, fail)]);
  assert.ok(results.every(result => result.status === 'rejected' && result.reason === failure));
  assert.equal(calls, 2);
  assert.equal(await cached('test:failure', 30_000, compute), 3);
});

test('an invalidated in-flight fill cannot overwrite a newer fill', async () => {
  let finishOld!: (value: number) => void;
  let markStarted!: () => void;
  const old = new Promise<number>(resolve => { finishOld = resolve; });
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const first = cached('test:invalidate', 30_000, () => { markStarted(); return old; });
  await started;
  await invalidate('test:invalidate');
  assert.equal(await cached('test:invalidate', 30_000, async () => 2), 2);
  finishOld(1);
  assert.equal(await first, 1);
  assert.equal(await cached('test:invalidate', 30_000, async () => 3), 2);
});

