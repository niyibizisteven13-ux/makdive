import test from 'node:test';
import assert from 'node:assert/strict';
import { getResendFrom, defaultSenderDomain, explainResendFailure, sendResendEmail } from '../server/email/ResendEmailSender.ts';

const keep = { ...process.env };
test.afterEach(() => { for (const k of ['APP_BASE_URL', 'RESEND_FROM', 'EMAIL_FROM', 'RESEND_API_KEY']) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } });

test('the sender is on the site\u2019s own domain unless RESEND_FROM says otherwise (never a domain the operator does not own)', () => {
  process.env.APP_BASE_URL = 'https://makdive.bwenge.space'; delete process.env.RESEND_FROM; delete process.env.EMAIL_FROM;
  assert.equal(defaultSenderDomain(), 'makdive.bwenge.space'); assert.equal(getResendFrom(), 'Makdive <login@makdive.bwenge.space>');
  assert.ok(!/makdive\.com|makdive\.ai/.test(getResendFrom('billing') + getResendFrom('hello')));
  process.env.RESEND_FROM = 'Makdive <login@bwenge.space>'; assert.equal(getResendFrom(), 'Makdive <login@bwenge.space>');
});

test('a Resend refusal is explained in words that say what to do', () => {
  assert.match(explainResendFailure(403, JSON.stringify({ message: 'The makdive.com domain is not verified.' }), 'Makdive <login@makdive.com>'), /Verify makdive\.com in Resend[\s\S]*RESEND_FROM/);
  assert.match(explainResendFailure(401, '{}', 'x <a@b.c>'), /key/i); assert.match(explainResendFailure(422, JSON.stringify({ message: 'Invalid `from` field' }), 'bad'), /RESEND_FROM/); assert.match(explainResendFailure(429, '', 'x <a@b.c>'), /rate/);
});

test('sending reports Resend\u2019s reason and never leaks the key', async () => {
  process.env.RESEND_API_KEY = 're_secretkey123'; process.env.APP_BASE_URL = 'https://makdive.bwenge.space';
  const real = globalThis.fetch; const logs: string[] = []; const err = console.error; console.error = (...a: unknown[]) => { logs.push(a.join(' ')); };
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({ message: 'domain not verified' }), { status: 403 })) as typeof fetch;
    await assert.rejects(sendResendEmail({ to: 'a@b.c', subject: 's', html: '<p>x</p>' }), (e: Error) => /makdive\.bwenge\.space/.test(e.message) && /Verify/.test(e.message) && !/secretkey|a@b\.c/.test(e.message));
    assert.ok(logs.some((l) => /\[email\]/.test(l)) && !logs.join('').includes('secretkey'));
    globalThis.fetch = (async () => new Response(JSON.stringify({ id: 'msg_1' }), { status: 200 })) as typeof fetch;
    assert.equal(await sendResendEmail({ to: 'a@b.c', subject: 's', html: '<p>x</p>' }), 'msg_1');
  } finally { globalThis.fetch = real; console.error = err; }
});
