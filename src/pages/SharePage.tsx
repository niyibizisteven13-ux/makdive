import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * What a student sees. No sign-in: the long link is the way in, then the student says who they are (number, name or both, as the lecturer chose)
 * and sees only their own released result and marked paper. Designed for a phone first.
 */
type Info = { title: string; course: string | null; lecturer: string | null; institution: string | null; identity: 'either' | 'id' | 'name' | 'both'; idLabel: string; needsPin: boolean; validUntil: string };
type Q = { number: string; marks: number | null; maxMarks: number; feedback: { text: string | null; lost: string | null } | null };
type Result = { released: true; exam: { title: string; course: string | null; date: string }; student: { id: string; idLabel: string; name: string | null }; total?: number; maxTotal?: number; percent?: number; grade?: string; passed?: boolean | null; questions: Q[] | null; papers: { marked: number; original: number }; view: string };
type Pending = { released: false; student: { id: string; name: string | null }; message: string };

const CSS = `
.sp{--bg:#f5f5f7;--card:#fff;--ink:#1d1d1f;--mute:#6e6e73;--line:#e5e5ea;--fill:#ececf0;--green:#10a37f;--amber:#c77700;--red:#d93025;min-height:100dvh;background:var(--bg);color:var(--ink);font:16px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased;display:flex;flex-direction:column;align-items:center;padding:max(20px,env(safe-area-inset-top)) 16px max(28px,env(safe-area-inset-bottom))}
@media(prefers-color-scheme:dark){.sp{--bg:#000;--card:#111113;--ink:#f5f5f7;--mute:#a1a1a6;--line:#2c2c2e;--fill:#1c1c1e}}
.sp *{box-sizing:border-box}.sp-top{width:100%;max-width:560px;display:flex;align-items:center;gap:8px;font-weight:600;letter-spacing:-.02em;color:var(--mute);padding:4px 4px 18px}.sp-top svg{color:var(--ink)}
.sp-card{width:100%;max-width:560px;background:var(--card);border-radius:28px;padding:clamp(22px,5vw,34px);box-shadow:0 1px 2px rgba(0,0,0,.04),0 12px 40px rgba(0,0,0,.05)}
.sp h1{margin:0;font-size:clamp(28px,7vw,36px);letter-spacing:-.035em;line-height:1.1}.sp .sub{color:var(--mute);margin:8px 0 0;font-size:15px}
.sp form{display:grid;gap:14px;margin-top:26px}.sp label{display:grid;gap:6px;font-size:13px;color:var(--mute);font-weight:500}
.sp input{min-height:52px;border-radius:14px;border:1px solid var(--line);background:var(--bg);color:var(--ink);padding:0 16px;font:inherit;font-size:17px;width:100%}.sp input:focus{outline:2px solid var(--green);outline-offset:1px}
.sp-seg{display:flex;background:var(--fill);border-radius:12px;padding:3px;gap:3px}.sp-seg button{flex:1;min-height:38px;border:0;border-radius:10px;background:transparent;color:var(--mute);font:inherit;font-size:14px;font-weight:600;cursor:pointer}.sp-seg button[aria-pressed=true]{background:var(--card);color:var(--ink);box-shadow:0 1px 3px rgba(0,0,0,.12)}
.sp-go{min-height:54px;border:0;border-radius:999px;background:var(--ink);color:var(--bg);font:inherit;font-weight:600;font-size:17px;cursor:pointer}.sp-go:disabled{opacity:.5;cursor:wait}
.sp-err{color:var(--red);font-size:14px;margin:0}.sp-note{color:var(--mute);font-size:12.5px;margin:18px 0 0;text-align:center}
.sp-hero{display:flex;align-items:center;gap:22px;margin-top:22px;flex-wrap:wrap}.sp-ring{position:relative;width:132px;height:132px;flex:none}.sp-ring svg{transform:rotate(-90deg);display:block}.sp-ring .n{position:absolute;inset:0;display:grid;place-items:center;text-align:center}.sp-ring b{font-size:34px;letter-spacing:-.04em;line-height:1}.sp-ring span{display:block;font-size:12px;color:var(--mute);margin-top:3px}
.sp-score{font-size:clamp(34px,9vw,46px);font-weight:700;letter-spacing:-.04em;line-height:1}.sp-score small{font-size:.42em;color:var(--mute);font-weight:500;letter-spacing:0}
.sp-chip{display:inline-block;margin-top:10px;padding:5px 12px;border-radius:999px;font-size:13px;font-weight:600;background:var(--fill);color:var(--mute)}.sp-chip.ok{color:var(--green);background:color-mix(in srgb,var(--green) 14%,transparent)}.sp-chip.no{color:var(--amber);background:color-mix(in srgb,var(--amber) 16%,transparent)}
.sp h2{font-size:18px;letter-spacing:-.02em;margin:30px 0 10px}
.sp-q{border-top:1px solid var(--line)}.sp-q:first-of-type{border-top:0}.sp-q summary{display:flex;align-items:center;gap:12px;padding:14px 2px;cursor:pointer;list-style:none;min-height:56px}.sp-q summary::-webkit-details-marker{display:none}
.sp-q .t{flex:1;font-weight:600}.sp-q .m{font-variant-numeric:tabular-nums;font-weight:600}.sp-bar{width:64px;height:6px;border-radius:9px;background:var(--fill);overflow:hidden}.sp-bar i{display:block;height:100%;border-radius:9px;background:var(--green)}
.sp-q p{margin:0 0 14px;padding:12px 14px;background:var(--fill);border-radius:14px;font-size:15px;line-height:1.5}
.sp-view{margin-top:6px}.sp-pages{display:flex;gap:8px;overflow-x:auto;padding:4px 0 10px;scrollbar-width:none}.sp-pages::-webkit-scrollbar{display:none}.sp-pages button{flex:none;width:56px;height:72px;border-radius:10px;border:2px solid transparent;background:var(--fill);padding:0;overflow:hidden;cursor:pointer}.sp-pages button[aria-current=true]{border-color:var(--green)}.sp-pages img{width:100%;height:100%;object-fit:cover;display:block}
.sp-stage{position:relative;border-radius:18px;background:var(--fill);overflow:auto;max-height:78dvh;touch-action:pan-x pan-y pinch-zoom;-webkit-overflow-scrolling:touch}.sp-stage img{display:block;width:100%;height:auto;cursor:zoom-in;transition:width .25s ease}.sp-stage.z img{width:230%;max-width:none;cursor:zoom-out}
.sp-hint{color:var(--mute);font-size:12.5px;margin:8px 2px 0;display:flex;justify-content:space-between}.sp-hint a{color:inherit}
.sp-big{text-align:center;padding:18px 0}.sp-big .e{font-size:42px}.sp-skel{height:220px;border-radius:20px;background:var(--fill);animation:spp 1.4s ease-in-out infinite}@keyframes spp{50%{opacity:.5}}
`;
const Logo = () => <svg width="20" height="20" viewBox="0 0 64 64" fill="none" aria-hidden="true"><path d="M11 42V12L32 54 53 12v30" stroke="currentColor" strokeWidth="7" strokeLinejoin="miter" /></svg>;
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

function Viewer({ token, view, counts }: { token: string; view: string; counts: { marked: number; original: number } }) {
  const [which, setWhich] = useState<'marked' | 'original'>(counts.marked ? 'marked' : 'original'); const [n, setN] = useState(1); const [zoom, setZoom] = useState(false); const stage = useRef<HTMLDivElement>(null);
  const total = counts[which]; const src = (w: string, i: number) => `/api/share/${encodeURIComponent(token)}/paper/${w}/${i}?v=${encodeURIComponent(view)}`;
  useEffect(() => { setN(1); setZoom(false); }, [which]); useEffect(() => { stage.current?.scrollTo({ top: 0, left: 0 }); }, [n, which, zoom]);
  return (
    <div className="sp-view">
      {counts.marked > 0 && counts.original > 0 && <div className="sp-seg" role="group" aria-label="Which paper" style={{ marginBottom: 12 }}><button aria-pressed={which === 'marked'} onClick={() => setWhich('marked')}>Marked</button><button aria-pressed={which === 'original'} onClick={() => setWhich('original')}>Original</button></div>}
      {total > 1 && <div className="sp-pages" role="tablist" aria-label="Pages">{Array.from({ length: total }, (_, i) => <button key={i} role="tab" aria-selected={n === i + 1} aria-current={n === i + 1} aria-label={`Page ${i + 1}`} onClick={() => setN(i + 1)}><img src={src(which, i + 1)} alt="" loading="lazy" /></button>)}</div>}
      <div className={`sp-stage ${zoom ? 'z' : ''}`} ref={stage}><img key={`${which}${n}`} src={src(which, n)} alt={`${which === 'marked' ? 'Marked' : 'Original'} paper, page ${n} of ${total}`} onClick={() => setZoom((z) => !z)} /></div>
      <div className="sp-hint"><span>{zoom ? 'Tap to zoom out' : 'Tap the paper to zoom in. Pinch works too.'}</span><a href={src(which, n)} target="_blank" rel="noopener noreferrer">Open full size</a></div>
    </div>
  );
}

export default function SharePage() {
  const token = useMemo(() => window.location.pathname.match(/^\/s\/([^/]+)\/?$/)?.[1] ?? '', []);
  const [info, setInfo] = useState<Info | null>(null); const [dead, setDead] = useState(''); const [mode, setMode] = useState<'id' | 'name'>('id');
  const [id, setId] = useState(''); const [name, setName] = useState(''); const [pin, setPin] = useState(''); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Result | Pending | null>(null);
  useEffect(() => { document.title = 'Your result'; fetch(`/api/share/${encodeURIComponent(token)}/info`).then(async (r) => { const j = await r.json().catch(() => ({})); if (!r.ok) { setDead(j.error || 'This link does not work.'); return; } setInfo(j); setMode(j.identity === 'name' ? 'name' : 'id'); }).catch(() => setDead('This page could not be loaded. Check your connection.')); }, [token]);
  const submit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault(); if (!info) return; setBusy(true); setErr('');
    const body: Record<string, string> = {}; const useId = info.identity === 'both' || info.identity === 'id' || (info.identity === 'either' && mode === 'id'); const useName = info.identity === 'both' || info.identity === 'name' || (info.identity === 'either' && mode === 'name');
    if (useId) body.id = id.trim(); if (useName) body.name = name.trim(); if (info.needsPin) body.pin = pin.trim();
    try { const r = await fetch(`/api/share/${encodeURIComponent(token)}/open`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const j = await r.json().catch(() => ({})); if (!r.ok) { setErr(j.error || 'That did not work. Try again.'); if (r.status === 410) setDead(j.error); return; } setRes(j); }
    catch { setErr('Check your connection and try again.'); } finally { setBusy(false); }
  }, [info, mode, id, name, pin, token]);

  const r = res && res.released ? res : null;
  const ring = r && r.percent !== undefined ? 2 * Math.PI * 56 : 0;
  return (
    <div className="sp"><style>{CSS}</style>
      <div className="sp-top"><Logo />makdive</div>
      <main className="sp-card" aria-live="polite">
        {dead ? <div className="sp-big"><div className="e" aria-hidden="true">🔒</div><h1 style={{ marginTop: 10 }}>Link unavailable</h1><p className="sub">{dead}</p></div>
        : !info ? <div className="sp-skel" aria-busy="true" />
        : !res ? (
          <>
            <h1>See your result</h1>
            <p className="sub">{info.course ? `${info.course} · ` : ''}{info.title}{info.lecturer || info.institution ? ` · ${[info.lecturer, info.institution].filter(Boolean).join(', ')}` : ''}</p>
            <form onSubmit={submit}>
              {info.identity === 'either' && <div className="sp-seg" role="group" aria-label="How to find you"><button type="button" aria-pressed={mode === 'id'} onClick={() => setMode('id')}>{info.idLabel}</button><button type="button" aria-pressed={mode === 'name'} onClick={() => setMode('name')}>Name</button></div>}
              {(info.identity === 'id' || info.identity === 'both' || (info.identity === 'either' && mode === 'id')) && <label>{info.idLabel}<input value={id} onChange={(e) => setId(e.target.value)} autoComplete="off" autoCapitalize="characters" inputMode="text" required autoFocus /></label>}
              {(info.identity === 'name' || info.identity === 'both' || (info.identity === 'either' && mode === 'name')) && <label>Full name<input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required autoFocus={info.identity !== 'both'} placeholder="As your lecturer has it" /></label>}
              {info.needsPin && <label>PIN from your lecturer<input value={pin} onChange={(e) => setPin(e.target.value)} autoComplete="off" required /></label>}
              {err && <p className="sp-err" role="alert">{err}</p>}
              <button className="sp-go" disabled={busy}>{busy ? 'Looking…' : 'See my result'}</button>
            </form>
            <p className="sp-note">Only your own result is shown. This link works until {day(info.validUntil)}.</p>
          </>
        ) : !r ? (
          <div className="sp-big"><div className="e" aria-hidden="true">⏳</div><h1 style={{ marginTop: 10 }}>Not yet</h1><p className="sub">{(res as Pending).message}</p><button className="sp-go" style={{ marginTop: 22, width: '100%' }} onClick={() => setRes(null)}>Back</button></div>
        ) : (
          <>
            <p className="sub" style={{ margin: 0 }}>{r.exam.course ? `${r.exam.course} · ` : ''}{r.exam.title}</p>
            <h1 style={{ marginTop: 6 }}>{r.student.name ?? r.student.id}</h1>
            <p className="sub">{r.student.name ? `${r.student.idLabel} ${r.student.id}` : r.student.idLabel}</p>
            {r.total !== undefined && r.maxTotal !== undefined && (
              <div className="sp-hero">
                <div className="sp-ring" role="img" aria-label={`${r.percent} percent`}><svg width="132" height="132" viewBox="0 0 132 132"><circle cx="66" cy="66" r="56" fill="none" stroke="var(--fill)" strokeWidth="12" /><circle cx="66" cy="66" r="56" fill="none" stroke="var(--green)" strokeWidth="12" strokeLinecap="round" strokeDasharray={ring} strokeDashoffset={ring * (1 - Math.min(100, r.percent ?? 0) / 100)} /></svg><div className="n"><div><b>{r.grade}</b><span>{r.percent}%</span></div></div></div>
                <div><div className="sp-score">{r.total} <small>/ {r.maxTotal}</small></div>{r.passed != null && <span className={`sp-chip ${r.passed ? 'ok' : 'no'}`}>{r.passed ? 'Passed' : 'Below the pass mark'}</span>}</div>
              </div>)}
            {r.questions && (<><h2>By question</h2><div>{r.questions.map((q) => (
              <details className="sp-q" key={q.number}><summary><span className="t">Question {q.number}</span><span className="sp-bar" aria-hidden="true"><i style={{ width: `${q.marks !== null && q.maxMarks ? Math.round((q.marks / q.maxMarks) * 100) : 0}%` }} /></span><span className="m">{q.marks ?? '–'} / {q.maxMarks}</span></summary>
                {q.feedback && (q.feedback.text || q.feedback.lost) ? <p>{q.feedback.text}{q.feedback.lost ? <><br /><span style={{ color: 'var(--mute)' }}>{q.feedback.lost}</span></> : null}</p> : null}</details>))}</div></>)}
            {(r.papers.marked > 0 || r.papers.original > 0) && (<><h2>Your paper</h2><Viewer token={token} view={r.view} counts={r.papers} /></>)}
            <p className="sp-note">Shared by {info.lecturer ?? 'your lecturer'}{info.institution ? `, ${info.institution}` : ''}. Available until {day(info.validUntil)}.</p>
          </>
        )}
      </main>
    </div>
  );
}
