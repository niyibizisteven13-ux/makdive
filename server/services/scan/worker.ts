import { parentPort } from 'node:worker_threads';
import { processPage, type ProcessOptions } from './process.js';

/** Runs page scans away from the server's main thread: straightening and enhancing are heavy pixel work, and must not freeze every other request while they run. */
parentPort!.on('message', async (m: { id: number; data: Uint8Array; opts: ProcessOptions }) => {
  try { const r = await processPage(Buffer.from(m.data), m.opts); parentPort!.postMessage({ id: m.id, ok: true, result: r }); }
  catch (e) { parentPort!.postMessage({ id: m.id, ok: false, error: e instanceof Error ? e.message : 'The page could not be processed.' }); }
});
