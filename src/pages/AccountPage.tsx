import { useCallback, useEffect, useState } from 'react';
import AppShell from '../components/AppShell';
import type { User } from '../auth/authService';
import { authFetch } from '../utils/authFetch';
import { addPasskey, passkeysSupported } from '../utils/passkey';

/** Profile and security. The profile heads the marks sheets; passkeys can lock results behind Face ID, a fingerprint or the device PIN. */
type Profile = { displayName: string; title: string; institution: string; department: string; staffId: string; country: string; defaultIdLabel: string };
type View = { profile: Profile; profileComplete: boolean; protectResults: boolean; passkeys: Array<{ id: string; label: string; createdAt: string; lastUsedAt: string | null }>; unlocked: boolean; email: string };
const CSS = `
.ac-grid{display:grid;gap:14px;max-width:760px;margin-top:18px}
.ac-card h2{margin:0 0 4px;font-size:18px;letter-spacing:-.02em}.ac-card .hint{color:var(--mute);font-size:13px;margin:0 0 14px}
.ac-form{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr))}
.ac-form label{display:grid;gap:5px;font-size:12px;color:var(--mute);font-weight:500}
.ac-form input,.ac-form select{min-height:44px;border-radius:12px;border:1px solid var(--line);background:var(--bg,#fff);color:var(--ink);padding:0 12px;font:inherit;font-size:15px}
.ac-form input:focus,.ac-form select:focus{outline:2px solid var(--green);outline-offset:1px}
.ac-row{display:flex;align-items:center;gap:12px;padding:12px 0;border-top:1px solid var(--line)}.ac-row:first-of-type{border-top:0}.ac-row .m{flex:1;min-width:0}.ac-row b{display:block;font-size:15px}.ac-row span{color:var(--mute);font-size:13px}
.ac-switch{position:relative;width:52px;height:32px;border-radius:999px;border:0;background:var(--fill);cursor:pointer;flex:none;transition:background .2s}.ac-switch::after{content:"";position:absolute;top:3px;left:3px;width:26px;height:26px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3);transition:transform .2s}
.ac-switch[aria-checked="true"]{background:var(--green)}.ac-switch[aria-checked="true"]::after{transform:translateX(20px)}.ac-switch:disabled{opacity:.5;cursor:not-allowed}
.ac-note{font-size:13px;color:var(--mute);margin-top:10px}.ac-ok{color:var(--green)}.ac-bad{color:var(--red)}
`;
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : 'never');

export default function AccountPage({ user }: { user?: User | null }) {
  const [v, setV] = useState<View | null>(null); const [p, setP] = useState<Profile | null>(null); const [msg, setMsg] = useState<{ t: string; bad?: boolean } | null>(null); const [busy, setBusy] = useState(''); const [label, setLabel] = useState('');
  const load = useCallback(() => { authFetch('/api/account').then(async (r) => { if (!r.ok) throw new Error(); const j = (await r.json()) as View; setV(j); setP((cur) => cur ?? j.profile); }).catch(() => setMsg({ t: 'Your account could not be loaded.', bad: true })); }, []);
  useEffect(load, [load]);
  const say = (t: string, bad = false) => setMsg({ t, bad });
  const call = async (path: string, init?: RequestInit) => { const r = await authFetch(path, { headers: { 'Content-Type': 'application/json' }, ...init }); const j = await r.json().catch(() => ({})) as { error?: string }; if (!r.ok) throw new Error(j.error || 'That did not work.'); return j; };
  const saveProfile = async (e: React.FormEvent) => { e.preventDefault(); if (!p) return; setBusy('profile'); try { const j = await call('/api/account/profile', { method: 'PUT', body: JSON.stringify(p) }); setV((o) => (o ? { ...o, ...(j as object) } as View : o)); say('Saved.'); } catch (x) { say((x as Error).message, true); } finally { setBusy(''); } };
  const add = async () => { setBusy('add'); try { await addPasskey(label.trim() || 'This device'); setLabel(''); load(); say('Passkey added.'); } catch (x) { say((x as Error).message, true); } finally { setBusy(''); } };
  const remove = async (id: string) => { if (!window.confirm('Remove this passkey?')) return; setBusy(id); try { await call(`/api/account/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' }); load(); say('Removed.'); } catch (x) { say((x as Error).message, true); } finally { setBusy(''); } };
  const protect = async (on: boolean) => { setBusy('protect'); try { await call('/api/account/protect', { method: 'PUT', body: JSON.stringify({ on }) }); load(); say(on ? 'Results now open with your passkey.' : 'The lock is off.'); } catch (x) { say((x as Error).message, true); } finally { setBusy(''); } };
  const set = (k: keyof Profile) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setP((o) => (o ? { ...o, [k]: e.target.value } : o));
  const supported = passkeysSupported();
  return (
    <AppShell active="account" user={user}>
      <style>{CSS}</style>
      <div className="dz-top"><h1>Account</h1></div>
      <p style={{ color: 'var(--mute)', margin: '4px 0 0' }}>{v?.email}</p>
      {msg && <div className="dz-card" role="status" style={{ marginTop: 14 }}><span className={msg.bad ? 'ac-bad' : 'ac-ok'}>{msg.t}</span></div>}
      {!v || !p ? <div className="dz-skel" style={{ marginTop: 18 }} /> : (
        <div className="ac-grid">
          <form className="dz-card ac-card" onSubmit={saveProfile}>
            <h2>Profile</h2><p className="hint">Shown at the top of your marks sheets. Never sent to an AI.{!v.profileComplete && ' Add your name and institution to finish setting up.'}</p>
            <div className="ac-form">
              <label>Title<input value={p.title} onChange={set('title')} placeholder="Dr, Mr, Ms…" maxLength={40} autoComplete="honorific-prefix" /></label>
              <label>Full name<input value={p.displayName} onChange={set('displayName')} placeholder="Jane Uwase" maxLength={80} autoComplete="name" /></label>
              <label>Institution<input value={p.institution} onChange={set('institution')} placeholder="University or school" maxLength={120} autoComplete="organization" /></label>
              <label>Department<input value={p.department} onChange={set('department')} maxLength={120} /></label>
              <label>Staff ID<input value={p.staffId} onChange={set('staffId')} maxLength={40} /></label>
              <label>Country<input value={p.country} onChange={set('country')} maxLength={60} autoComplete="country-name" /></label>
              <label>Students are identified by<select value={['Registration number', 'Student number', 'National ID', 'Index number'].includes(p.defaultIdLabel) ? p.defaultIdLabel : 'Other'} onChange={(e) => setP((o) => (o ? { ...o, defaultIdLabel: e.target.value === 'Other' ? '' : e.target.value } : o))}>{['Registration number', 'Student number', 'National ID', 'Index number', 'Other'].map((o) => <option key={o}>{o}</option>)}</select></label>
              {!['Registration number', 'Student number', 'National ID', 'Index number'].includes(p.defaultIdLabel) && <label>Your word for it<input value={p.defaultIdLabel} onChange={set('defaultIdLabel')} maxLength={40} placeholder="e.g. Matric no" /></label>}
            </div>
            <div style={{ marginTop: 16 }}><button className="dz-btn" disabled={busy === 'profile'}>{busy === 'profile' ? 'Saving…' : 'Save'}</button></div>
          </form>

          <section className="dz-card ac-card" aria-labelledby="sec">
            <h2 id="sec">Security</h2><p className="hint">A passkey is your Face ID, fingerprint or device PIN. Add one to keep results and records private, even on a shared or unlocked device.</p>
            {!supported && <p className="ac-note ac-bad">This browser does not support passkeys. Try the latest Chrome, Safari or Edge.</p>}
            {v.passkeys.map((k) => <div className="ac-row" key={k.id}><div className="m"><b>{k.label}</b><span>Added {fmt(k.createdAt)} · last used {fmt(k.lastUsedAt)}</span></div><button className="dz-btn ghost" disabled={busy === k.id} onClick={() => void remove(k.id)}>Remove</button></div>)}
            <div className="ac-row" style={{ flexWrap: 'wrap' }}>
              <div className="m"><b>Add a passkey</b><span>Name it so you know which device it is.</span></div>
              <input aria-label="Passkey name" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="My phone" maxLength={40} style={{ minHeight: 44, borderRadius: 12, border: '1px solid var(--line)', padding: '0 12px', font: 'inherit', background: 'var(--bg,#fff)', color: 'var(--ink)' }} />
              <button className="dz-btn" disabled={!supported || busy === 'add'} onClick={() => void add()}>{busy === 'add' ? 'Waiting for your device…' : 'Add'}</button>
            </div>
            <div className="ac-row">
              <div className="m"><b>Ask for a passkey to open results</b><span>Records, papers and marks sheets stay closed until you confirm on your device. Opens for 10 minutes each time.</span></div>
              <button role="switch" aria-checked={v.protectResults} aria-label="Ask for a passkey to open results" className="ac-switch" disabled={busy === 'protect' || (!v.protectResults && v.passkeys.length === 0)} onClick={() => void protect(!v.protectResults)} />
            </div>
            {v.passkeys.length === 0 && <p className="ac-note">Add a passkey first to turn the lock on.</p>}
            <p className="ac-note">Your AI app (ChatGPT or Claude) works as before: it only ever sees registration numbers and marks you allow, and never your results screens.</p>
          </section>
        </div>
      )}
    </AppShell>
  );
}
