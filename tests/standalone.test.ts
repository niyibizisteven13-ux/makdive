import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Makdive is its own product. Nothing in this repository may carry, link or depend on another product's name or code.
const OTHER = new RegExp(['bwe', 'nge'].join(''), 'i');
const root = path.resolve(import.meta.dirname, '..');
const SKIP = new Set(['node_modules', '.git', 'dist', 'data', 'exports']);
function* walk(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(full); else yield full;
  }
}

test('no file name or text in the repository mentions another product', () => {
  const offenders: string[] = [];
  for (const file of walk(root)) {
    const rel = path.relative(root, file);
    if (rel === 'tests/standalone.test.ts' || rel === 'package-lock.json' || /\.(png|jpg|jpeg|gif|webp|traineddata|ico|woff2?|pdf)$/i.test(rel)) continue;
    if (OTHER.test(rel)) offenders.push(rel);
    else if (OTHER.test(fs.readFileSync(file, 'utf8'))) offenders.push(rel);
  }
  assert.deepEqual(offenders, []);
});

test('the server entry mounts only Makdive routes', () => {
  const entry = fs.readFileSync(path.join(root, 'server/index.ts'), 'utf8');
  for (const route of ['/api/auth', '/api/exams', '/api/notebooks', '/api/mcp-oauth']) assert.ok(entry.includes(route), route);
  for (const other of ['/api/biz', '/api/forms', '/api/telegram', '/api/billing', '/api/agent', '/api/myseb']) assert.ok(!entry.includes(other), `${other} does not belong here`);
});
