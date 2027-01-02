import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createLiveRouter } from '../server/routes/liveRoutes.ts';
import { publish, liveClients } from '../server/services/live/hub.ts';

function open(port: number, userId: string | null) {
  return new Promise<{ chunks: string[]; close: () => void; status: number }>((resolve) => {
    const chunks: string[] = []; const req = http.get({ port, path: '/api/events', headers: userId ? { 'x-test-user': userId } : {} }, (res) => { res.setEncoding('utf8'); res.on('data', (d) => chunks.push(d)); resolve({ chunks, status: res.statusCode ?? 0, close: () => req.destroy() }); });
  });
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('LIVE: the stream needs sign-in, tells only the owner, coalesces bursts, and carries no student details', async () => {
  const app = express(); app.use('/api/events', (req, _res, next) => { const u = req.header('x-test-user'); if (u) (req as any).user = { userId: u }; next(); }, createLiveRouter());
  const server = app.listen(0); const port = (server.address() as any).port;
  try {
    const anon = await open(port, null); assert.equal(anon.status, 401); anon.close();
    const a = await open(port, 'user-a'), b = await open(port, 'user-b'); assert.equal(a.status, 200); await wait(100); assert.match(a.chunks.join(''), /event: ready/); assert.equal(liveClients(), 2);
    for (let i = 0; i < 40; i++) publish('user-a', 'exams', `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`); await wait(500);
    const text = a.chunks.join(''); const changes = text.split('event: change').length - 1; assert.equal(changes, 1, `40 quick writes became ${changes} event(s)`); assert.ok(!b.chunks.join('').includes('event: change'), 'another user hears nothing');
    const data = JSON.parse(/event: change\ndata: (.+)\n/.exec(text)![1]); assert.equal(data.changes[0].topic, 'exams'); assert.ok(data.changes[0].ids.length <= 20); assert.deepEqual(Object.keys(data.changes[0]).sort(), ['ids', 'topic']);
    a.close(); b.close(); await wait(100); assert.equal(liveClients(), 0, 'closed streams are forgotten');
  } finally { server.close(); }
});
