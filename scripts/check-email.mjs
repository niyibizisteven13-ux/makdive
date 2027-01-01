// Checks why login emails are (not) arriving. Never prints the API key.
//   node --env-file=/opt/makdive/.env scripts/check-email.mjs            (diagnose)
//   node --env-file=/opt/makdive/.env scripts/check-email.mjs you@mail   (diagnose, then send one test email)
const key = process.env.RESEND_API_KEY?.trim();
const host = (() => { try { return new URL(process.env.APP_BASE_URL || '').hostname; } catch { return 'localhost'; } })();
const from = process.env.RESEND_FROM?.trim() || process.env.EMAIL_FROM?.trim() || `Makdive <login@${host}>`;
const domain = from.replace(/^.*@/, '').replace(/>.*$/, '').trim();
const say = (ok, msg) => console.log(`${ok ? 'OK  ' : 'FIX '} ${msg}`);

if (!key) { say(false, 'RESEND_API_KEY is not set in /opt/makdive/.env. Create a key in Resend, API Keys, then add the line RESEND_API_KEY=... and restart.'); process.exit(1); }
say(true, `RESEND_API_KEY is set (${key.length} characters)`);
say(true, `Emails are sent from: ${from}`);

const api = (path, init) => fetch(`https://api.resend.com${path}`, { ...init, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000) });
const domains = await api('/domains');
if (domains.status === 401) { say(false, 'Resend says the key is invalid (401). Make a new key in Resend and replace RESEND_API_KEY.'); process.exit(1); }
if (domains.status === 403) console.log('NOTE This key can only send (it cannot list domains). That is fine; the test email below will show the truth.');
else if (!domains.ok) { say(false, `Could not list domains (HTTP ${domains.status}).`); }
else {
  const list = (await domains.json()).data ?? [];
  console.log(`     Your Resend domains: ${list.map((d) => `${d.name} [${d.status}]`).join(', ') || '(none)'}`);
  const mine = list.find((d) => d.name === domain || domain.endsWith(`.${d.name}`));
  if (!mine) say(false, `${domain} is not in your Resend account. Either add and verify it (Resend, Domains, Add domain), or set RESEND_FROM to an address on a verified domain, for example RESEND_FROM="Makdive <login@${list.find((d) => d.status === 'verified')?.name ?? 'your-verified-domain'}>".`);
  else if (mine.status !== 'verified') say(false, `${mine.name} is "${mine.status}", not verified. Add the DNS records Resend shows (Domains, ${mine.name}) at your DNS provider, then press Verify.`);
  else say(true, `${mine.name} is verified in Resend.`);
}
const to = process.argv[2];
if (to) {
  const r = await api('/emails', { method: 'POST', body: JSON.stringify({ from, to, subject: 'Makdive test email', html: '<p>If you can read this, Makdive can send email.</p>' }) });
  const body = await r.text();
  if (r.ok) say(true, 'Test email accepted by Resend. Check the inbox (and spam) of ' + to + '.');
  else say(false, `Resend refused the test email (HTTP ${r.status}): ${(() => { try { return JSON.parse(body).message; } catch { return body.slice(0, 200); } })()}`);
}
