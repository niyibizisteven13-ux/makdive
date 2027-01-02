import { useCallback, useEffect, useRef, useState } from 'react';
import AppShell from '../components/AppShell';
import type { User } from '../auth/authService';
import { authFetch } from '../utils/authFetch';
import * as V from '../vault/crypto';
import { lockVault, unlockSession, useVaultUnlocked, vaultKey } from '../vault/session';

type Keys = V.VaultKeys; interface Item { id: string; size: number; createdAt: string; wrappedKey: V.Wrapped; encMeta: string; name?: string; type?: string }
const fmt = (n: number) => n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
const MAX = 15 * 1024 * 1024;
async function json<T>(p: string, init?: RequestInit): Promise<T> { const r = await authFetch(`/api/vault${p}`, init); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error((j as { error?: string }).error ?? 'The sealed archive could not complete that.'); return j as T; }
const post = (p: string, body: unknown) => json(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export default function VaultPage({ user }: { user?: User | null }) {
  const unlocked = useVaultUnlocked(); const [state, setState] = useState<({ setup: false } | ({ setup: true } & Keys)) | null>(null); const [err, setErr] = useState('');
  const load = useCallback(() => { json<{ setup: false } | ({ setup: true } & Keys)>('').then(setState).catch((e) => setErr(e.message)); }, []); useEffect(load, [load]);
  return (
    <AppShell active="vault" user={user}>
      <style>{CSS}</style>
      <div className="dz-top"><h1>Sealed archive</h1></div>
      {err && <div className="dz-card" role="alert">{err}</div>}
      {!state ? <div className="dz-skel" aria-busy /> : !state.setup ? <Setup onDone={load} /> : !unlocked ? <Unlock keys={state} /> : <Files keys={state} onKeys={load} />}
    </AppShell>
  );
}

function Hero({ title, body }: { title: string; body: string }) {
  return <div className="vt-hero"><span className="vt-ring"><svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5" /><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" /><circle cx="12" cy="15.5" r="1.2" fill="currentColor" stroke="none" /></svg></span><h2>{title}</h2><p>{body}</p></div>;
}

function Setup({ onDone }: { onDone: () => void }) {
  const [p1, setP1] = useState(''); const [p2, setP2] = useState(''); const [busy, setBusy] = useState(false); const [err, setErr] = useState(''); const [rec, setRec] = useState<{ key: string; vmk: CryptoKey } | null>(null); const [saved, setSaved] = useState(false); const [typed, setTyped] = useState('');
  const create = async () => {
    setErr(''); const bad = V.passphraseProblem(p1); if (bad) return setErr(bad); if (p1 !== p2) return setErr('The two passphrases do not match.');
    setBusy(true); try { const v = await V.createVault(p1); await post('/setup', v.keys); setRec({ key: v.recoveryKey, vmk: v.vmk }); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  if (rec) return (
    <div className="dz-card vt-card">
      <Hero title="Save your recovery key" body="This is the only way back in if you forget your passphrase. Makdive does not have a copy and cannot recover it for you." />
      <div className="vt-key" aria-label="Recovery key">{rec.key}</div>
      <div className="vt-row"><button className="dz-btn ghost" onClick={() => void navigator.clipboard?.writeText(rec.key)}>Copy</button><button className="dz-btn ghost" onClick={() => { const b = new Blob([`Makdive sealed archive recovery key\n\n${rec.key}\n\nKeep this somewhere safe and private.\n`], { type: 'text/plain' }); const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = 'makdive-recovery-key.txt'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); }}>Download</button></div>
      <label className="vt-field">Type the first group of your key to confirm you saved it<input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={rec.key.slice(0, 8).replace(/./g, '•')} autoComplete="off" spellCheck={false} /></label>
      <label className="vt-check"><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I saved my recovery key. I understand that if I lose both it and my passphrase, my sealed archive can never be opened.</label>
      <button className="dz-btn" disabled={!saved || typed.trim().toLowerCase() !== rec.key.slice(0, 8)} onClick={() => { unlockSession(rec.vmk); onDone(); }}>Open my archive</button>
    </div>
  );
  return (
    <div className="dz-card vt-card">
      <Hero title="Your sealed archive" body="End-to-end encrypted. Files are locked on this device with a key only you hold. Makdive stores scrambled data and no one else can open it." />
      <label className="vt-field">Passphrase<input type="password" value={p1} onChange={(e) => setP1(e.target.value)} autoComplete="new-password" placeholder="At least 12 characters" /></label>
      <label className="vt-field">Repeat passphrase<input type="password" value={p2} onChange={(e) => setP2(e.target.value)} autoComplete="new-password" /></label>
      <div className="vt-note"><b>Please read</b><p>If you forget your passphrase and lose the recovery key, your sealed archive cannot be opened by anyone, including us. Sealed files cannot be scanned, marked or shown to ChatGPT.</p></div>
      {err && <p className="vt-err" role="alert">{err}</p>}
      <button className="dz-btn" disabled={busy || !p1} onClick={() => void create()}>{busy ? 'Creating your keys…' : 'Create sealed archive'}</button>
    </div>
  );
}

function Unlock({ keys }: { keys: Keys }) {
  const [p, setP] = useState(''); const [busy, setBusy] = useState(false); const [err, setErr] = useState(''); const [useRec, setUseRec] = useState(false);
  const go = async (e: React.FormEvent) => { e.preventDefault(); setBusy(true); setErr(''); try { unlockSession(useRec ? await V.unlockWithRecoveryKey(p, keys) : await V.unlockWithPassphrase(p, keys)); } catch (x) { setErr((x as Error).message); } finally { setBusy(false); } };
  return (
    <form className="dz-card vt-card" onSubmit={go}>
      <Hero title="Archive locked" body="Your files are sealed. Enter your passphrase to open them on this device." />
      <label className="vt-field">{useRec ? 'Recovery key' : 'Passphrase'}<input type={useRec ? 'text' : 'password'} value={p} onChange={(e) => setP(e.target.value)} autoFocus autoComplete="current-password" spellCheck={false} /></label>
      {err && <p className="vt-err" role="alert">{err}</p>}
      <button className="dz-btn" disabled={busy || !p}>{busy ? 'Unlocking…' : 'Unlock'}</button>
      <button type="button" className="vt-link" onClick={() => { setUseRec(!useRec); setP(''); setErr(''); }}>{useRec ? 'Use my passphrase' : 'Forgot it? Use my recovery key'}</button>
    </form>
  );
}

function Files({ keys, onKeys }: { keys: Keys; onKeys: () => void }) {
  const [items, setItems] = useState<Item[] | null>(null); const [err, setErr] = useState(''); const [busy, setBusy] = useState(''); const input = useRef<HTMLInputElement>(null); const [pw, setPw] = useState(false);
  const refresh = useCallback(async () => {
    const vmk = vaultKey(); if (!vmk) return; try { const { items: raw } = await json<{ items: Item[] }>('/items'); setItems(await Promise.all(raw.map(async (i) => { try { return { ...i, ...(await V.openMeta(vmk, i.id, i.wrappedKey, i.encMeta)) }; } catch { return { ...i, name: 'Unreadable item' }; } }))); } catch (e) { setErr((e as Error).message); }
  }, []); useEffect(() => { void refresh(); }, [refresh]);
  const add = async (files: FileList | null) => {
    const vmk = vaultKey(); if (!vmk || !files) return; setErr('');
    for (const f of Array.from(files)) {
      if (f.size > MAX) { setErr(`${f.name} is larger than 15 MB.`); continue; } setBusy(`Encrypting ${f.name}…`);
      try { const id = crypto.randomUUID(); const s = await V.sealItem(vmk, id, new Uint8Array(await f.arrayBuffer()), { name: f.name, type: f.type || 'application/octet-stream' }); setBusy(`Uploading ${f.name}…`); await post('/items', { id, ciphertext: V.b64(s.ciphertext), wrappedKey: s.wrappedKey, encMeta: s.encMeta }); } catch (e) { setErr((e as Error).message); }
    }
    setBusy(''); if (input.current) input.current.value = ''; void refresh();
  };
  const open = async (i: Item) => {
    const vmk = vaultKey(); if (!vmk) return; setBusy(`Decrypting ${i.name}…`); setErr('');
    try { const r = await authFetch(`/api/vault/items/${i.id}/blob`); if (!r.ok) throw new Error('Could not fetch this file.'); const plain = await V.openItem(vmk, i.id, i.wrappedKey, new Uint8Array(await r.arrayBuffer())); const url = URL.createObjectURL(new Blob([plain.slice().buffer as ArrayBuffer], { type: i.type || 'application/octet-stream' })); const a = document.createElement('a'); a.href = url; a.download = i.name ?? 'file'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 5000); } catch (e) { setErr((e as Error).message); } finally { setBusy(''); }
  };
  const del = async (i: Item) => { if (!window.confirm(`Delete "${i.name}" from your sealed archive? This cannot be undone.`)) return; try { await json(`/items/${i.id}`, { method: 'DELETE' }); void refresh(); } catch (e) { setErr((e as Error).message); } };
  return (
    <>
      <div className="dz-card vt-bar"><div><b>End-to-end encrypted</b><p>Only you can open these files. Makdive stores scrambled data. The archive locks itself after 10 idle minutes.</p></div><div className="vt-row"><button className="dz-btn" onClick={() => input.current?.click()}>Add files</button><button className="dz-btn ghost" onClick={() => setPw(true)}>Passphrase</button><button className="dz-btn ghost" onClick={lockVault}>Lock</button></div></div>
      <input ref={input} type="file" multiple hidden onChange={(e) => void add(e.target.files)} />
      {busy && <p className="vt-busy" role="status">{busy}</p>}{err && <p className="vt-err" role="alert">{err}</p>}
      <div className="dz-card vt-list">{items === null ? <div className="dz-skel" aria-busy /> : items.length === 0 ? <p className="vt-empty">Nothing here yet. Files you add are sealed before they leave this device.</p> : items.map((i) => (
        <div className="vt-item" key={i.id}><div className="vt-ico" aria-hidden>🔒</div><div className="vt-meta"><b>{i.name}</b><span>{fmt(i.size)} · {new Date(i.createdAt).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' })}</span></div><button className="dz-btn ghost" onClick={() => void open(i)}>Download</button><button className="vt-link" onClick={() => void del(i)}>Delete</button></div>))}</div>
      {pw && <ChangePass keys={keys} onClose={() => { setPw(false); onKeys(); }} />}
    </>
  );
}

function ChangePass({ keys, onClose }: { keys: Keys; onClose: () => void }) {
  const [a, setA] = useState(''); const [b, setB] = useState(''); const [err, setErr] = useState(''); const [ok, setOk] = useState(false);
  const save = async () => { setErr(''); try { const k = await V.changePassphrase(a, b, keys); await post('/passphrase', { kdf: k.kdf, wrappedByPass: k.wrappedByPass }); setOk(true); } catch (e) { setErr((e as Error).message); } };
  return <div className="sn-scrim" onClick={onClose}><div className="sn-sheet" role="dialog" aria-modal onClick={(e) => e.stopPropagation()}><h2>Change passphrase</h2>{ok ? <><p className="sn-lead">Done. Your files stay as they are. Your recovery key still works.</p><button className="sn-done" onClick={onClose}>Close</button></> : <><label className="vt-field">Current passphrase<input type="password" value={a} onChange={(e) => setA(e.target.value)} /></label><label className="vt-field">New passphrase<input type="password" value={b} onChange={(e) => setB(e.target.value)} placeholder="At least 12 characters" /></label>{err && <p className="vt-err">{err}</p>}<button className="sn-done" onClick={() => void save()}>Change passphrase</button></>}</div></div>;
}

const CSS = `
.vt-card{max-width:460px;margin:0 auto;display:grid;gap:14px}
.vt-hero{display:grid;justify-items:center;text-align:center;gap:6px}.vt-hero h2{margin:6px 0 0;font-size:22px;letter-spacing:-.02em}.vt-hero p{margin:0;color:var(--mute);font-size:14.5px;line-height:1.45}
.vt-ring{width:84px;height:84px;border-radius:50%;display:grid;place-items:center;background:rgba(16,163,127,.12);color:#10a37f;box-shadow:0 0 0 9px rgba(16,163,127,.06)}
.vt-field{display:grid;gap:6px;font-size:13px;color:var(--mute);font-weight:600}
.vt-field input{min-height:46px;border-radius:14px;border:1px solid var(--line);background:var(--bg);color:var(--ink);padding:0 14px;font:16px inherit;font-family:inherit}.vt-field input:focus{outline:2px solid #10a37f;outline-offset:1px}
.vt-key{font:600 15px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.02em;background:var(--bg);border-radius:14px;padding:14px;text-align:center;word-break:break-all;user-select:all}
.vt-row{display:flex;gap:10px;flex-wrap:wrap}.vt-check{display:flex;gap:10px;font-size:13.5px;color:var(--mute);line-height:1.4}
.vt-note{padding:12px 14px;border-radius:14px;background:rgba(199,119,0,.12)}.vt-note b{font-size:14px}.vt-note p{margin:4px 0 0;font-size:13.5px;line-height:1.45;color:var(--mute)}
.vt-err{margin:0;color:#d93025;font-size:13.5px}.vt-busy{color:var(--mute);font-size:13.5px}
.vt-link{background:none;border:0;color:var(--mute);font:600 14px inherit;font-family:inherit;cursor:pointer;padding:8px}.vt-link:hover{color:var(--ink)}
.vt-bar{display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-bottom:12px}.vt-bar p{margin:4px 0 0;color:var(--mute);font-size:13.5px;max-width:440px}
.vt-list{padding:6px 0}.vt-empty{padding:28px 22px;margin:0;text-align:center;color:var(--mute)}
.vt-item{display:flex;align-items:center;gap:14px;padding:14px 22px}.vt-item+.vt-item{border-top:1px solid var(--line)}.vt-meta{flex:1;min-width:0;display:grid}.vt-meta b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.vt-meta span{color:var(--mute);font-size:13px}
.vt-ico{width:38px;height:38px;border-radius:12px;display:grid;place-items:center;background:var(--fill)}
`;
