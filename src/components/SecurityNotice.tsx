import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useApi } from '../live/cache';

/**
 * The encryption notice and the "Privacy & encryption" sheet, in the manner of a messaging app: a small lock line that is always in view, and one tap opens the full
 * explanation. It shows only what the server has MEASURED (see /api/security/status): green means the control is on and verified, amber means partly, grey means not.
 * It never says "end-to-end": Makdive's server opens papers to scan, mark and show them to ChatGPT, and the sheet says so.
 */
interface Status { checkedAt: string; transport: { state: 'on' | 'off'; detail: string }; atRest: { state: 'on' | 'partial' | 'off'; encrypted: number; plain: number; detail: string }; endToEnd: { state: 'off'; detail: string }; vault?: { setup: boolean } }

const Lock = ({ s = 16, open = false }: { s?: number; open?: boolean }) => <svg aria-hidden width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5" /><path d={open ? 'M8 10.5V7.5a4 4 0 0 1 7.6-1.7' : 'M8 10.5V7.5a4 4 0 0 1 8 0v3'} /><circle cx="12" cy="15.5" r="1.2" fill="currentColor" stroke="none" /></svg>;
const Tick = () => <svg aria-hidden width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>;
const Dash = () => <svg aria-hidden width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"><path d="M6 12h12" /></svg>;

const level = (s?: Status) => !s ? 'wait' : s.transport.state === 'on' && s.atRest.state === 'on' ? 'good' : s.atRest.state === 'off' && s.transport.state === 'off' ? 'none' : s.atRest.state === 'off' ? 'transit' : 'some';
const LINE: Record<string, string> = { wait: 'Checking protection…', good: 'Files and records are encrypted on Makdive\u2019s servers. Tap for details.', some: 'Protection is partly on. Tap to see what is and isn\u2019t.', transit: 'Your connection is encrypted. Stored files are not yet. Tap for details.', none: 'Not encrypted. Tap to see why.' };

const SEEN = 'makdive-lock-intro';
const SHORT: Record<string, string> = { wait: 'Checking', good: 'Encrypted', some: 'Partly encrypted', transit: 'Connection encrypted', none: 'Not encrypted' };

export default function SecurityNotice() {
  const { data } = useApi<Status>('/api/security/status', { maxAgeMs: 60_000 }); const [open, setOpen] = useState(false); const lv = level(data);
  // First visit on this device: the lock closes and its label shows once, then it stays a quiet icon. Only a "seen" flag is stored, nothing about the person.
  const [intro, setIntro] = useState(false);
  useEffect(() => { if (lv === 'wait') return; try { if (localStorage.getItem(SEEN)) return; localStorage.setItem(SEEN, '1'); } catch { return; } setIntro(true); const t = setTimeout(() => setIntro(false), 4200); return () => clearTimeout(t); }, [lv]);
  return (
    <>
      <style>{CSS}</style>
      <div className="sn-bar">
        <button type="button" className={`sn-icon sn-${lv}${intro ? ' sn-intro' : ''}`} onClick={() => { setIntro(false); setOpen(true); }} aria-haspopup="dialog" aria-label={`${SHORT[lv]}. ${LINE[lv]}`} title={SHORT[lv]}>
          <span className="sn-label">{SHORT[lv]}</span><span className="sn-glyph"><Lock s={18} open={lv === 'none'} /></span>
        </button>
      </div>
      {open && createPortal(<div className="dz" style={{ position: 'static', overflow: 'visible', background: 'none' }}><style>{CSS}</style><Sheet data={data} level={lv} onClose={() => setOpen(false)} /></div>, document.body)}
    </>
  );
}

function Row({ state, title, body, tags }: { state: 'on' | 'partial' | 'off'; title: string; body: string; tags?: Partial<Record<'on' | 'partial' | 'off', string>> }) {
  return (
    <li className="sn-row">
      <span className={`sn-dot sn-dot-${state}`} aria-hidden>{state === 'on' ? <Tick /> : <Dash />}</span>
      <div><b>{title}<em className={`sn-tag sn-tag-${state}`}>{tags?.[state] ?? (state === 'on' ? 'On' : state === 'partial' ? 'Partly' : 'Off')}</em></b><p>{body}</p></div>
    </li>
  );
}

function Sheet({ data, level: lv, onClose }: { data?: Status; level: string; onClose: () => void }) {
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); document.addEventListener('keydown', k); const prev = document.body.style.overflow; document.body.style.overflow = 'hidden'; return () => { document.removeEventListener('keydown', k); document.body.style.overflow = prev; }; }, [onClose]);
  const checked = data ? new Date(data.checkedAt).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit' }) : '';
  return (
    <div className="sn-scrim" onClick={onClose}>
      <div className="sn-sheet" role="dialog" aria-modal="true" aria-labelledby="sn-title" onClick={(e) => e.stopPropagation()}>
        <div className="sn-grab" aria-hidden />
        <button type="button" className="sn-x" onClick={onClose} aria-label="Close"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg></button>
        <div className={`sn-hero sn-hero-${lv}`}><span className="sn-ring"><Lock s={44} open={lv === 'none'} /></span></div>
        <h2 id="sn-title">Privacy &amp; encryption</h2>
        <p className="sn-lead">{lv === 'good' ? 'Your exam files and records are stored encrypted. Here is exactly what that covers, and what it does not.' : lv === 'wait' ? 'Checking what is protected…' : 'Here is what is protected right now, measured on the server.'}</p>
        {data && <ul className="sn-list">
          <Row state={data.transport.state} title="In transit" body={data.transport.state === 'on' ? 'Everything between your device and Makdive travels over HTTPS.' : data.transport.detail} />
          <Row state={data.atRest.state} title="Stored on the server" body={data.atRest.detail} />
          <Row state={data.vault?.setup ? 'on' : 'off'} title="Sealed archive" tags={{ on: 'End-to-end', off: 'Not set up' }} body={data.vault?.setup ? 'End-to-end encrypted: files are locked on your device, and only you hold the key. No one else can open them, including Makdive. Exams being marked with ChatGPT are not sealed, because the server and ChatGPT must read those pages.' : 'Seal files to make them end-to-end encrypted: locked on your device, with a key only you hold. Exams being marked with ChatGPT cannot be sealed, because the server and ChatGPT must read those pages.'} />
          <li className="sn-row"><a className="sn-vlink" href="/sealed" onClick={onClose}>{data.vault?.setup ? 'Open my sealed archive' : 'Set up my sealed archive'}</a></li>
        </ul>}
        <div className="sn-note"><b>Your data is yours.</b><p>Only your account can open your exams, papers and records. Other lecturers and accounts can’t.</p><p>Makdive processes your files only to run the service: scanning, marking and building reports. Nothing is shared with ChatGPT unless you ask it to mark.</p></div>
        <div className="sn-note"><b>When ChatGPT marks a paper</b><p>ChatGPT receives the page images it needs to read and mark them, so those pages are not hidden from it. Makdive sends registration numbers, not names, unless a paper carries only a name. After marking, Makdive sends nothing more, but ChatGPT keeps the chat under your ChatGPT settings. Delete the chat to remove it.</p></div>
        <div className="sn-note"><b>What Makdive can access</b><p>While the server is running it can open your papers to scan them, draw marks and build reports. Encryption at rest protects a stolen disk or backup, not the running service.</p></div>
        <p className="sn-foot">{checked ? `Measured on the server at ${checked}.` : ''}</p>
        <button type="button" className="sn-done" onClick={onClose}>Done</button>
      </div>
    </div>
  );
}

const CSS = `
.sn-bar{display:flex;justify-content:flex-end;height:34px;margin:-8px 0 6px}
.sn-icon{display:flex;align-items:center;gap:0;height:34px;padding:0;border:0;border-radius:999px;background:var(--fill);color:var(--mute);cursor:pointer;overflow:hidden;font:600 13px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,sans-serif}
.sn-glyph{display:grid;place-items:center;width:34px;height:34px;flex:none}
.sn-label{max-width:0;opacity:0;white-space:nowrap;transition:max-width .5s ease,opacity .4s ease,padding .5s ease}
.sn-icon:hover .sn-label,.sn-icon:focus-visible .sn-label,.sn-intro .sn-label{max-width:190px;opacity:1;padding-left:14px}
.sn-icon:focus-visible{outline:2px solid #10a37f;outline-offset:2px}
.sn-good{background:rgba(16,163,127,.14);color:#0b8a6a}.sn-some,.sn-transit{background:rgba(199,119,0,.14);color:#a35f00}.sn-none{background:rgba(217,48,37,.12);color:#c0281d}
@media(prefers-color-scheme:dark){.sn-good{color:#4fd1b0}.sn-some,.sn-transit{color:#ffb84d}.sn-none{color:#ff8f84}}
.sn-intro .sn-glyph svg{animation:snlock 1.3s cubic-bezier(.3,1.4,.5,1) .3s both}
.sn-intro{animation:snring 1.8s ease-out .3s 1}
@keyframes snlock{0%{transform:translateY(-3px) scale(.7);opacity:0}45%{opacity:1}70%{transform:scale(1.22)}100%{transform:none}}
@keyframes snring{0%{box-shadow:0 0 0 0 rgba(16,163,127,.55)}100%{box-shadow:0 0 0 16px rgba(16,163,127,0)}}
@media(prefers-reduced-motion:reduce){.sn-intro .sn-glyph svg,.sn-intro{animation:none}.sn-label{transition:none}}
.sn-scrim{position:fixed;inset:0;z-index:80;background:rgba(0,0,0,.5);display:flex;align-items:flex-end;justify-content:center;animation:snf .18s ease-out}
.sn-sheet{position:relative;width:100%;max-width:440px;max-height:92vh;overflow-y:auto;background:var(--card);color:var(--ink);border-radius:22px 22px 0 0;padding:10px 22px calc(22px + env(safe-area-inset-bottom));animation:snu .26s cubic-bezier(.2,.8,.2,1)}
@media(min-width:640px){.sn-scrim{align-items:center}.sn-sheet{border-radius:22px;padding-top:28px;box-shadow:0 24px 80px rgba(0,0,0,.35)}.sn-grab{display:none}}
.sn-grab{width:38px;height:5px;border-radius:3px;background:var(--line);margin:0 auto 12px}
.sn-x{position:absolute;top:14px;right:14px;width:32px;height:32px;border-radius:50%;border:0;background:var(--fill);color:var(--mute);display:grid;place-items:center;cursor:pointer}
.sn-hero{display:grid;place-items:center;margin:14px 0 10px}
.sn-ring{width:92px;height:92px;border-radius:50%;display:grid;place-items:center;background:rgba(16,163,127,.12);color:#10a37f;box-shadow:0 0 0 10px rgba(16,163,127,.06)}
.sn-hero-some .sn-ring,.sn-hero-transit .sn-ring{background:rgba(199,119,0,.12);color:#c77700;box-shadow:0 0 0 10px rgba(199,119,0,.06)}
.sn-hero-none .sn-ring,.sn-hero-wait .sn-ring{background:var(--fill);color:var(--mute);box-shadow:0 0 0 10px rgba(128,128,128,.07)}
.sn-sheet h2{margin:6px 0 6px;text-align:center;font-size:22px;letter-spacing:-.02em}
.sn-lead{margin:0 0 16px;text-align:center;color:var(--mute);font-size:14.5px;line-height:1.45}
.sn-list{list-style:none;margin:0 0 14px;padding:4px 0;background:var(--bg);border-radius:16px}
.sn-row{display:flex;gap:12px;padding:12px 14px;align-items:flex-start}.sn-row+.sn-row{border-top:1px solid var(--line)}
.sn-row b{display:flex;align-items:center;gap:8px;font-size:15px}.sn-row p{margin:3px 0 0;color:var(--mute);font-size:13.5px;line-height:1.45}
.sn-dot{flex:none;width:24px;height:24px;border-radius:50%;display:grid;place-items:center;color:#fff;margin-top:1px}
.sn-dot-on{background:#10a37f}.sn-dot-partial{background:#c77700}.sn-dot-off{background:#8e8e93}
.sn-tag{font-style:normal;font-size:11px;font-weight:700;letter-spacing:.02em;padding:2px 7px;border-radius:999px}
.sn-tag-on{background:rgba(16,163,127,.14);color:#0b7a5f}.sn-tag-partial{background:rgba(199,119,0,.15);color:#a35f00}.sn-tag-off{background:var(--fill);color:var(--mute)}
@media(prefers-color-scheme:dark){.sn-tag-on{color:#4fd1b0}.sn-tag-partial{color:#ffb84d}}
.dz a.sn-vlink,.sn-vlink{margin-left:36px;font-weight:600;font-size:14px;color:#10a37f!important;text-decoration:none}.sn-vlink:hover{text-decoration:underline}
.sn-note{padding:12px 14px;border-radius:14px;background:var(--bg);margin-bottom:10px}.sn-note b{font-size:14px}.sn-note p{margin:4px 0 0;color:var(--mute);font-size:13.5px;line-height:1.45}
.sn-foot{margin:8px 0 12px;text-align:center;color:var(--mute);font-size:12px;min-height:14px}
.sn-done{width:100%;min-height:46px;border:0;border-radius:999px;background:#10a37f;color:#fff;font:600 16px inherit;font-family:inherit;cursor:pointer}.sn-done:hover{filter:brightness(1.06)}
@keyframes snu{from{transform:translateY(24px);opacity:0}to{transform:none;opacity:1}}@keyframes snf{from{opacity:0}to{opacity:1}}
@media(prefers-reduced-motion:reduce){.sn-sheet,.sn-scrim{animation:none}}
`;
