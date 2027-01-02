import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { processPage } from '../server/services/scan/process.ts';
import { scanPage, scanWorkers } from '../server/services/scan/pool.ts';
import { examPage, photographed } from './examPhoto.ts';
import { pLimit } from '../server/services/reliability.ts';

const QUAD = [{ x: 350, y: 330 }, { x: 2080, y: 490 }, { x: 2260, y: 2890 }, { x: 190, y: 2730 }];
/** Largest gap between ticks of a 10 ms timer while `run` works: how long the server was frozen to everyone else. */
async function worstStall(run: () => Promise<unknown>) { let worst = 0, last = performance.now(); const t = setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last - 10); last = n; }, 10); try { await run(); } finally { clearInterval(t); } return Math.round(worst); }

test('THROUGHPUT: page scans run on worker threads in parallel and do not freeze the server', { timeout: 300_000 }, async () => {
  const { jpeg } = await examPage({ shadow: true }); const photos: Buffer[] = []; for (let i = 0; i < 8; i++) photos.push(await photographed(await (await import('sharp')).default(jpeg).modulate({ brightness: 1 - i * 0.01 }).jpeg().toBuffer(), QUAD, 2450, 3150));
  await scanPage(photos[0], { mode: 'auto' }); // warm the pool and the code
  let t = performance.now(); let stallInline = 0; const inline: any[] = []; stallInline = await worstStall(async () => { for (const p of photos) inline.push(await processPage(p, { mode: 'auto' })); }); const inlineMs = Math.round(performance.now() - t);
  t = performance.now(); const limit = pLimit(4); const pooled: any[] = []; const stallPool = await worstStall(async () => { pooled.push(...await Promise.all(photos.map((p) => limit(() => scanPage(p, { mode: 'auto' }))))); }); const poolMs = Math.round(performance.now() - t);
  console.log(`THROUGHPUT 8 photos (7.7 MP): one after another in the main thread ${inlineMs} ms (server frozen up to ${stallInline} ms at a time); worker pool ${poolMs} ms (server frozen up to ${stallPool} ms); workers: ${JSON.stringify(scanWorkers())}`);
  // the answers are the same whichever way they are computed
  for (let i = 0; i < photos.length; i++) { assert.equal(pooled[i].state, inline[i].state); assert.equal(pooled[i].width, inline[i].width); assert.equal(pooled[i].height, inline[i].height); assert.ok(Buffer.isBuffer(pooled[i].enhanced) && pooled[i].enhanced.length > 1000); }
  assert.ok(stallPool < stallInline / 2 || stallPool < 120, `the server is not frozen by scanning (${stallPool} ms vs ${stallInline} ms)`);
  if (scanWorkers().configured > 1 && !scanWorkers().inline) assert.ok(poolMs < inlineMs * 0.9, `parallel is faster (${poolMs} vs ${inlineMs} ms)`);
});
