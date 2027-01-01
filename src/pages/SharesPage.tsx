import { useCallback, useEffect, useMemo, useState } from 'react';
import { authFetch } from '../utils/authFetch';

/**
 * Share results with students. One link for a whole class (the student says who they are), or for chosen students. Only released results are ever
 * visible. Nothing secret is needed by default; a PIN is an option. Links expire, can be extended, and can be switched off at any time.
 */
type Exam = { examId: string; title: string; course?: string | null };
type Show = { marks: boolean; questions: boolean; feedback: boolean; marked: boolean; original: boolean };
type Link = { id: string; examId: string; examTitle: string; course: string | null; scope: 'class' | 'students'; students: string[]; identity: 'either' | 'id' | 'name' | 'both'; show: Show; pin: boolean; validUntil: string; expired: boolean; revoked: boolean; opens: number; lastOpenedAt: string | null; link: string };
const IDENT: Array<[Link['identity'], string]> = [['either', 'Number or name'], ['id', 'Number'], ['name', 'Name'], ['both', 'Both']];
const WHEN: Array<[number, string]> = [[1, '1 day'], [7, '7 days'], [30, '30 days'], [90, '90 days']];
const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const ago = (iso: string | null) => { if (!iso) return 'Not opened yet'; const m = Math.round((Date.now() - Date.parse(iso)) / 60000); return m < 1 ? 'Opened just now' : m < 60 ? `Opened ${m} min ago` : m < 1440 ? `Opened ${Math.round(m / 60)} h ago` : `Opened ${date(iso)}`; };

const CSS = `
.sh-grid{display:grid;gap:14px;margin-top:18px;grid-template-columns:minmax(0,1fr)}@media(min-width:900px){.sh-grid{grid-template-columns:minmax(340px,420px) minmax(0,1fr);align-items:start}}
.sh-form{display:grid;gap:16px}.sh-form h3,.sh-list h3{margin:0;font-size:18px;letter-spacing:-.02em}
.sh-f{display:grid;gap:7px;font-size:13px;color:var(--mute);font-weight:500}.sh-f select,.sh-f input,.sh-f textarea{min-height:44px;border-radius:12px;border:1px solid var(--line);background:var(--bg);color:var(--ink);padding:0 12px;font:inherit;font-size:15px;width:100%}.sh-f textarea{padding:10px 12px;min-height:84px;resize:vertical}
.sh-seg{display:flex;background:var(--fill);border-radius:12px;padding:3px;gap:3px;flex-wrap:wrap}.sh-seg button{flex:1;min-height:36px;border:0;border-radius:10px;background:transparent;color:var(--mute);font:inherit;font-size:13.5px;font-weight:600;cursor:pointer;white-space:nowrap}.sh-seg button[aria-pressed=true]{background:var(--card);color:var(--ink);box-shadow:0 1px 3px rgba(0,0,0,.14)}
.sh-row{display:flex;align-items:center;gap:12px;justify-content:space-between;min-height:44px}.sh-row span{font-size:15px;color:var(--ink)}.sh-row small{display:block;color:var(--mute);font-size:12.5px}
.sh-sw{appearance:none;width:51px;height:31px;border-radius:999px;background:var(--fill);position:relative;cursor:pointer;flex:none;border:0;transition:background .2s}.sh-sw::after{content:"";position:absolute;top:2px;left:2px;width:27px;height:27px;border-radius:50%;background:#fff;box-shadow:0 2px 4px rgba(0,0,0,.3);transition:transform .2s}.sh-sw:checked{background:var(--green)}.sh-sw:checked::after{transform:translateX(20px)}
.sh-more summary{cursor:pointer;color:var(--mute);font-size:14px;font-weight:600;min-height:40px;display:flex;align-items:center;list-style:none}.sh-more summary::-webkit-details-marker{display:none}.sh-more[open] summary{color:var(--ink)}.sh-more>div{display:grid;gap:4px;padding-top:4px}
.sh-item{min-width:0;display:grid;gap:10px;padding:16px 0;border-top:1px solid var(--line)}.sh-item:first-of-type{border-top:0}
.sh-head{display:flex;gap:10px;align-items:flex-start;justify-content:space-between}.sh-head b{font-size:16px;letter-spacing:-.01em}.sh-head div>div{color:var(--mute);font-size:13px;margin-top:2px}
.sh-pill{padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600;background:var(--fill);color:var(--mute);white-space:nowrap}.sh-pill.ok{color:var(--green);background:color-mix(in srgb,var(--green) 14%,transparent)}.sh-pill.off{color:var(--red);background:color-mix(in srgb,var(--red) 12%,transparent)}
.sh-link{min-width:0;display:flex;gap:8px;align-items:center;background:var(--fill);border-radius:12px;padding:6px 6px 6px 12px}.sh-link code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;color:var(--mute)}
.sh-acts{display:flex;gap:8px;flex-wrap:wrap}.sh-acts .dz-btn{min-height:36px;padding:0 14px;font-size:13px}
.sh-note{color:var(--mute);font-size:12.5px;margin:0}
`;

export function SharePanel({ examId: preset, onClose }: { examId?: string; onClose?: () => void }) {
  const [exams, setExams] = useState<Exam[]>([]); const [links, setLinks] = useState<Link[] | null>(null); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false); const [copied, setCopied] = useState('');
  const [examId, setExamId] = useState(preset ?? ''); const [who, setWho] = useState<'class' | 'some'>('class'); const [regs, setRegs] = useState(''); const [ident, setIdent] = useState<Link['identity']>('either'); const [days, setDays] = useState(7); const [until, setUntil] = useState('');
  const [usePin, setUsePin] = useState(false); const [pin, setPin] = useState(''); const [show, setShow] = useState<Show>({ marks: true, questions: true, feedback: true, marked: true, original: false });
  const load = useCallback(() => { authFetch('/api/shares').then(async (r) => { if (!r.ok) throw new Error(); setLinks(((await r.json()) as { shares: Link[] }).shares); }).catch(() => { setLinks([]); setErr('Links could not be loaded.'); }); }, []);
  useEffect(() => { load(); authFetch('/api/exams').then(async (r) => { const j = await r.json(); const list = (j.exams ?? []) as Exam[]; setExams(list); setExamId((cur) => cur || preset || list[0]?.examId || ''); }).catch(() => {}); }, [load]);
  const list = useMemo(() => regs.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean), [regs]);
  const make = async (e: React.FormEvent) => {
    e.preventDefault(); if (!examId) return; setBusy(true); setErr('');
    try {
      const body: Record<string, unknown> = { examId, identity: ident, show, ...(who === 'some' ? { students: list } : {}), ...(usePin && pin ? { pin } : {}), ...(until ? { until: new Date(`${until}T23:59:59`).toISOString() } : { days }) };
      const r = await authFetch('/api/shares', { method: 'POST', body: JSON.stringify(body) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'The link could not be made.');
      await navigator.clipboard?.writeText(j.link).then(() => setCopied(j.id)).catch(() => {}); load(); setPin('');
    } catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  };
  const act = async (id: string, what: 'revoke' | 'extend' | 'delete') => {
    setErr(''); try {
      const r = what === 'delete' ? await authFetch(`/api/shares/${id}`, { method: 'DELETE' }) : await authFetch(`/api/shares/${id}/${what}`, { method: 'POST', body: JSON.stringify(what === 'extend' ? { days: 7 } : {}) });
      if (!r.ok) throw new Error(); load();
    } catch { setErr('That did not work. Try again.'); }
  };
  const copy = (l: Link) => { void navigator.clipboard?.writeText(l.link).then(() => { setCopied(l.id); setTimeout(() => setCopied(''), 2000); }).catch(() => setErr('Copy did not work. Select the link and copy it.')); };
  const toggle = (k: keyof Show) => setShow((s) => ({ ...s, [k]: !s[k] }));
  const Sw = ({ k, label, hint }: { k: keyof Show; label: string; hint?: string }) => <label className="sh-row"><span>{label}{hint && <small>{hint}</small>}</span><input type="checkbox" className="sh-sw" checked={show[k]} onChange={() => toggle(k)} /></label>;
  return (
    <section aria-label="Share results">
      <style>{CSS}</style>
      <div className="dz-top" style={{ marginTop: 18, marginBottom: 0 }}><h2 style={{ margin: 0, fontSize: 22, letterSpacing: '-.03em' }}>Share results</h2>{onClose && <span className="r"><button className="dz-btn ghost" onClick={onClose}>Close</button></span>}</div>
      <p style={{ color: 'var(--mute)', margin: '4px 0 0' }}>Give students a link. They say who they are and see only their own released result and marked paper.</p>
      {err && <div className="dz-card" role="alert" style={{ marginTop: 14 }}>{err}</div>}
      <div className="sh-grid">
        <form className="dz-card sh-form" onSubmit={make}>
          <h3>New link</h3>
          <label className="sh-f">Exam<select value={examId} onChange={(e) => setExamId(e.target.value)} required>{exams.length === 0 && <option value="">No exams yet</option>}{exams.map((x) => <option key={x.examId} value={x.examId}>{x.course ? `${x.course} · ` : ''}{x.title}</option>)}</select></label>
          <div className="sh-f">Who can open it<div className="sh-seg" role="group" aria-label="Who"><button type="button" aria-pressed={who === 'class'} onClick={() => setWho('class')}>Whole class</button><button type="button" aria-pressed={who === 'some'} onClick={() => setWho('some')}>Chosen students</button></div></div>
          {who === 'some' && <label className="sh-f">Their numbers<textarea value={regs} onChange={(e) => setRegs(e.target.value)} placeholder="One per line, or separated by commas" required /><span className="sh-note">{list.length} student{list.length === 1 ? '' : 's'}</span></label>}
          <div className="sh-f">Student proves who they are with<div className="sh-seg" role="group" aria-label="Identity">{IDENT.map(([k, t]) => <button type="button" key={k} aria-pressed={ident === k} onClick={() => setIdent(k)}>{t}</button>)}</div></div>
          <div className="sh-f">Link works for<div className="sh-seg" role="group" aria-label="Expiry">{WHEN.map(([d, t]) => <button type="button" key={d} aria-pressed={!until && days === d} onClick={() => { setDays(d); setUntil(''); }}>{t}</button>)}</div>
            <input type="date" value={until} min={new Date(Date.now() + 86400000).toISOString().slice(0, 10)} max={new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10)} onChange={(e) => setUntil(e.target.value)} aria-label="Or pick a date" /></div>
          <details className="sh-more"><summary>More options</summary><div>
            <Sw k="marks" label="Total and grade" /><Sw k="questions" label="Marks by question" /><Sw k="feedback" label="Feedback" hint="Hidden for any mark you changed" /><Sw k="marked" label="Marked paper" hint="Ticks, crosses and marks" /><Sw k="original" label="Original scan" />
            <label className="sh-row"><span>Ask for a PIN too<small>Only if you need it. You tell students the PIN yourself.</small></span><input type="checkbox" className="sh-sw" checked={usePin} onChange={() => setUsePin((x) => !x)} /></label>
            {usePin && <label className="sh-f"><input value={pin} onChange={(e) => setPin(e.target.value)} placeholder="4 to 20 letters or digits" required={usePin} minLength={4} maxLength={20} aria-label="PIN" /></label>}
          </div></details>
          <button className="dz-btn" disabled={busy || !examId} style={{ width: '100%', justifyContent: 'center', minHeight: 48 }}>{busy ? 'Making…' : 'Make link and copy'}</button>
          <p className="sh-note">Only results you have released can be seen. Follow your institution’s rules on sharing marks.</p>
        </form>
        <section className="dz-card sh-list" aria-label="Your links">
          <h3>Your links</h3>
          {links === null ? <div className="dz-skel" style={{ marginTop: 14 }} /> : links.length === 0 ? <p className="sh-note" style={{ marginTop: 12 }}>No links yet. Make one and paste it into your class WhatsApp group or email.</p> : links.map((l) => {
            const live = !l.expired && !l.revoked;
            return (
              <div className="sh-item" key={l.id}>
                <div className="sh-head"><div><b>{l.examTitle}</b><div>{l.course ? `${l.course} · ` : ''}{l.scope === 'class' ? 'Whole class' : `${l.students.length} student${l.students.length === 1 ? '' : 's'}`} · {IDENT.find((x) => x[0] === l.identity)![1]}{l.pin ? ' + PIN' : ''}</div></div>
                  <span className={`sh-pill ${live ? 'ok' : 'off'}`}>{l.revoked ? 'Switched off' : l.expired ? 'Expired' : `Until ${date(l.validUntil)}`}</span></div>
                <div className="sh-link"><code>{l.link}</code><button className="dz-btn ghost" style={{ minHeight: 34, padding: '0 14px', fontSize: 13 }} onClick={() => copy(l)}>{copied === l.id ? 'Copied' : 'Copy'}</button></div>
                <p className="sh-note">{l.opens} open{l.opens === 1 ? '' : 's'} · {ago(l.lastOpenedAt)}</p>
                <div className="sh-acts">
                  <button className="dz-btn ghost" onClick={() => void act(l.id, 'extend')}>{live ? 'Extend 7 days' : 'Turn on for 7 days'}</button>
                  {live && <button className="dz-btn ghost" onClick={() => void act(l.id, 'revoke')}>Switch off</button>}
                  <button className="dz-btn ghost" onClick={() => void act(l.id, 'delete')}>Delete</button>
                </div>
              </div>);
          })}
        </section>
      </div>
    </section>
  );
}
