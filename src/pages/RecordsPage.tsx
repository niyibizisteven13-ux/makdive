import { useCallback, useEffect, useState } from 'react';
import { SharePanel } from './SharesPage';
import AppShell, { Ic } from '../components/AppShell';
import type { User } from '../auth/authService';
import { authFetch } from '../utils/authFetch';
import { passkeysSupported, unlockResults } from '../utils/passkey';

/**
 * Examination records: search a student by registration number or name, open their record, and see the paper as it was attached next
 * to the paper marked in pen. Everything shown is what Makdive saved when the lecturer approved the marks.
 */
type Row = { registrationNumber: string; name: string | null; exams: number; lastExam: string | null; lastPercent: number | null; lastGrade: string | null };
type Entry = { entryId: string; examId: string; examTitle: string; course: string | null; examDate: string; uploadedAt: string; releasedAt: string; status: 'received' | 'marked'; approval: 'pending' | 'approved'; published: boolean; total: number; maxTotal: number; percent: number; grade: string; passed: boolean | null; passPercent: number; source: 'scan' | 'chat'; questions: Array<{ number: string; marks: number | null; maxMarks: number }>; hasOriginal: boolean; hasMarked: boolean; hasReport?: boolean };
type Student = { registrationNumber: string; name: string | null; average: number | null; entries: Entry[] };
type ExamRow = { examId: string; title: string; course: string | null; date: string; students: number };

const CSS = `
.rc-search{display:flex;gap:10px;margin:0 0 18px}
.rc-search input{flex:1;min-height:50px;border-radius:16px;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:0 18px;font:inherit;font-size:17px}
.rc-search input:focus{outline:2px solid var(--green);outline-offset:1px}
.rc-grade{display:inline-grid;place-items:center;min-width:34px;height:34px;border-radius:10px;background:var(--fill);font-weight:700}
.rc-grade.F{color:var(--red)}.rc-grade.A{color:var(--green)}
.rc-head{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:14px}
.rc-head h1{font-size:30px;letter-spacing:-.04em;margin:0}
.rc-name{display:flex;gap:8px;align-items:center}
.rc-name input{min-height:40px;border-radius:12px;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:0 12px;font:inherit}
.rc-link{background:none;border:0;color:var(--mute);font:inherit;text-decoration:underline;cursor:pointer;padding:0}
.rc-entry{margin-bottom:12px}
.rc-top{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.rc-top .m{flex:1;min-width:200px}.rc-top .m b{display:block;font-size:18px;letter-spacing:-.02em}.rc-top .m span{color:var(--mute);font-size:13px}
.rc-score{text-align:right}.rc-score b{font-size:24px;letter-spacing:-.03em;display:block}.rc-score span{color:var(--mute);font-size:13px}
.rc-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}
.rc-q{width:100%;border-collapse:collapse;margin-top:14px;font-size:14px}.rc-q td,.rc-q th{padding:7px 4px;border-top:1px solid var(--line);text-align:left}.rc-q th{color:var(--mute);font-weight:500}
.rc-view{margin-top:16px}
.rc-seg{display:flex;gap:6px;margin-bottom:10px}
.rc-seg button{flex:1;min-height:40px;border-radius:999px;border:1px solid var(--line);background:transparent;color:var(--mute);font:inherit;font-weight:600;cursor:pointer}
.rc-seg button.on{background:var(--ink);color:var(--bg);border-color:var(--ink)}
.rc-cols{display:grid;gap:14px;grid-template-columns:minmax(0,1fr)}
.rc-col h3{margin:0 0 8px;font-size:14px;color:var(--mute);font-weight:600}
.rc-frame{width:100%;height:70vh;min-height:420px;border:1px solid var(--line);border-radius:14px;background:#fff;object-fit:contain}
.rc-pages{display:grid;gap:12px;max-height:80vh;overflow-y:auto;padding:2px;border-radius:14px}
.rc-pg{width:100%;height:auto;display:block;border:1px solid var(--line);border-radius:12px;background:#fff}
.rc-note{padding:28px 16px;border:1px dashed var(--line);border-radius:14px;color:var(--mute);text-align:center;font-size:14px}
.rc-pass{font-size:12px;font-weight:600;padding:3px 10px;border-radius:999px}
.rc-pass{background:var(--fill);color:var(--mute)}.rc-pass.a{background:color-mix(in srgb,var(--amber,#f59e0b) 16%,transparent);color:var(--amber,#f59e0b)}
.rc-pass.y{background:color-mix(in srgb,var(--green) 15%,transparent);color:var(--green)}.rc-pass.n{background:color-mix(in srgb,var(--red) 14%,transparent);color:var(--red)}
.rc-class{display:flex;align-items:center;gap:12px;padding:12px 4px;flex-wrap:wrap}.rc-class .m{flex:1;min-width:180px}
@media(min-width:1000px){.rc-cols{grid-template-columns:repeat(2,minmax(0,1fr))}.rc-seg{display:none}}
@media(max-width:999px){.rc-cols .rc-col.off{display:none}}
`;

/** The state of a paper in plain words: three separate facts, shown together. */
const stateOf = (e: Pick<Entry, 'status' | 'approval' | 'published' | 'hasMarked'>) =>
  e.published ? { t: 'Released', c: 'y' } : e.status === 'received' ? { t: 'Received. Marking starts by itself', c: '' } : e.approval === 'approved' ? { t: 'Approved, not released', c: 'y' } : { t: e.hasMarked ? 'AI-marked, waiting for your approval' : 'AI-marked, preparing the marked copy', c: 'a' };
const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const jsonOf = async <T,>(r: Response): Promise<T> => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error((j as { error?: string }).error || `Something went wrong (${r.status}).`); return j as T; };

/** Fetches a protected file with the sign-in and returns a temporary address the browser can show or save. */
async function blobUrl(path: string): Promise<{ url: string; type: string }> {
  const r = await authFetch(path);
  if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error || 'This file is not available.');
  const b = await r.blob(); return { url: URL.createObjectURL(b), type: b.type };
}
async function save(path: string, name: string) {
  const f = await blobUrl(path); const a = document.createElement('a'); a.href = f.url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(f.url), 4000);
}

/** One side of the comparison: every page of the paper as a picture, so it shows on any phone or laptop. */
function Paper({ title, path, off, empty }: { title: string; path: string | null; off?: boolean; empty: string }) {
  const [urls, setUrls] = useState<string[] | null>(null); const [err, setErr] = useState('');
  useEffect(() => {
    if (!path) return; let live = true; const made: string[] = [];
    (async () => {
      const r = await authFetch(`${path}/pages`); const j = await r.json().catch(() => ({})) as { pages?: number; error?: string };
      if (!r.ok || !j.pages) throw new Error(j.error || 'This paper is not available.');
      const n = Math.min(j.pages, 40); const out: string[] = [];
      for (let i = 1; i <= n; i++) { const x = await blobUrl(`${path}/pages/${i}`); made.push(x.url); out.push(x.url); if (!live) return; if (i === 1 || i === n) setUrls([...out]); }
      if (live) setUrls(out);
    })().catch((e) => live && setErr(e.message));
    return () => { live = false; made.forEach((u) => URL.revokeObjectURL(u)); };
  }, [path]);
  return (
    <div className={`rc-col ${off ? 'off' : ''}`}>
      <h3>{title}{urls && urls.length > 1 ? ` · ${urls.length} pages` : ''}</h3>
      {!path ? <div className="rc-note">{empty}</div> : err ? <div className="rc-note" role="alert">{err}</div> : !urls ? <div className="dz-skel" style={{ height: 320 }} /> :
        <div className="rc-pages">{urls.map((u, i) => <img key={i} className="rc-pg" src={u} alt={`${title}, page ${i + 1}`} loading="lazy" />)}</div>}
    </div>
  );
}

function EntryCard({ reg, e, onDelete, first }: { reg: string; e: Entry; onDelete: () => void; first?: boolean }) {
  const [open, setOpen] = useState(!!first); const [side, setSide] = useState<'original' | 'marked'>('original');
  const base = `/api/records/students/${encodeURIComponent(reg)}/entries/${encodeURIComponent(e.entryId)}`;
  return (
    <section className="dz-card rc-entry">
      <div className="rc-top">
        <div className="m"><b>{e.course ? `${e.course} · ` : ''}{e.examTitle}</b><span>{date(e.examDate)} · received {date(e.uploadedAt)}</span></div>
        <span className={`rc-pass ${stateOf(e).c}`}>{stateOf(e).t}</span>
        {e.status === 'marked' && e.passed != null && <span className={`rc-pass ${e.passed ? 'y' : 'n'}`}>{e.passed ? 'Passed' : 'Below pass mark'}</span>}
        {e.status === 'marked' ? <><div className="rc-score"><b>{e.total}/{e.maxTotal}</b><span>{e.percent}%</span></div>
        <span className={`rc-grade ${e.grade}`} aria-label={`Grade ${e.grade}`}>{e.grade}</span></> : <div className="rc-score"><span>Not marked yet</span></div>}
      </div>
      <table className="rc-q" aria-label="Marks per question"><thead><tr><th>Question</th><th>Marks</th></tr></thead>
        <tbody>{e.questions.map((q) => <tr key={q.number}><td>{q.number}</td><td>{q.marks ?? '-'} / {q.maxMarks}</td></tr>)}</tbody></table>
      <div className="rc-actions">
        <button className="dz-btn" onClick={() => setOpen((v) => !v)} aria-expanded={open}>{open ? 'Hide papers' : 'View papers'}</button>
        {e.hasOriginal && <button className="dz-btn ghost" onClick={() => void save(`${base}/original`, `${reg}-original`)}>Download original paper</button>}
        {e.hasMarked && <button className="dz-btn ghost" onClick={() => void save(`${base}/marked`, `${reg}-marked.pdf`)}>Download AI-marked paper</button>}
        {e.hasReport && <button className="dz-btn ghost" onClick={() => void save(`${base}/report`, `${reg}-marking-report.pdf`)}>Download marking report</button>}
        <button className="dz-btn ghost" onClick={() => { if (window.confirm('Delete this exam from the record, with its papers? This cannot be undone.')) onDelete(); }}>Delete</button>
      </div>
      {open && (
        <div className="rc-view">
          <div className="rc-seg" role="tablist" aria-label="Which paper"><button role="tab" aria-selected={side === 'original'} className={side === 'original' ? 'on' : ''} onClick={() => setSide('original')}>Original paper</button><button role="tab" aria-selected={side === 'marked'} className={side === 'marked' ? 'on' : ''} onClick={() => setSide('marked')}>AI-marked paper</button></div>
          <div className="rc-cols">
            <Paper title="Original paper" path={e.hasOriginal ? `${base}/original` : null} off={side !== 'original'} empty={e.source === 'chat' ? 'Marked in a chat from photos. Makdive holds the marks, not the paper.' : 'The original paper is not stored.'} />
            <Paper title="AI-marked paper" path={e.hasMarked ? `${base}/marked` : null} off={side !== 'marked'} empty={e.source === 'chat' ? 'There is no scan to draw on.' : (e.status === 'received' ? 'Marking starts by itself once the marking scheme is confirmed. The marked copy will appear here.' : 'The marked copy is being prepared and will appear here by itself.')} />
          </div>
        </div>
      )}
    </section>
  );
}

/** "Fill my class list": the list the lecturer's own system gave them comes back with the marks in it. */
function FillList({ examId, title }: { examId: string; title: string }) {
  const [msg, setMsg] = useState<string>(''); const [busy, setBusy] = useState(false);
  const pick = async (file: File | undefined) => {
    if (!file) return; setBusy(true); setMsg('');
    try {
      const fd = new FormData(); fd.append('sheet', file);
      const r = await authFetch(`/api/records/exams/${encodeURIComponent(examId)}/fill`, { method: 'POST', body: fd });
      if (!r.ok) { const j = await r.json().catch(() => ({})) as { error?: string }; throw new Error(j.error || 'That file could not be filled.'); }
      const blob = await r.blob(); const name = /filename="([^"]+)"/.exec(r.headers.get('Content-Disposition') ?? '')?.[1] ?? `${title}-with-marks`;
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      const miss = decodeURIComponent(r.headers.get('X-Not-In-Makdive') ?? ''); const extra = decodeURIComponent(r.headers.get('X-Not-In-Your-List') ?? '');
      setMsg(`Filled ${r.headers.get('X-Filled')} marks in column "${decodeURIComponent(r.headers.get('X-Marks-Column') ?? 'Marks')}".${miss ? ` No paper yet for: ${miss}.` : ''}${extra ? ` Not in Makdive: ${extra}.` : ''}`);
    } catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  };
  return (<><label className="dz-btn" style={{ cursor: busy ? 'wait' : 'pointer' }}>{busy ? 'Filling…' : 'Fill my class list'}<input type="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden disabled={busy} onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ''; }} /></label>{msg && <span role="status" style={{ flexBasis: '100%', color: 'var(--mute)', fontSize: 13 }}>{msg}</span>}</>);
}

function StudentView({ reg, user }: { reg: string; user?: User | null }) {
  const [s, setS] = useState<Student | null>(null); const [err, setErr] = useState(''); const [edit, setEdit] = useState(false); const [name, setName] = useState('');
  const load = useCallback(() => { setErr(''); authFetch(`/api/records/students/${encodeURIComponent(reg)}`).then((r) => jsonOf<Student>(r)).then((j) => { setS(j); setName(j.name ?? ''); }).catch((e) => setErr(e.message)); }, [reg]);
  useEffect(load, [load]);
  // While a paper is being marked or its marked copy is being made, check again by itself (for up to ten minutes).
  const waiting = !!s?.entries.some((e) => e.status === 'received' || !e.hasMarked);
  useEffect(() => { if (!waiting) return; let n = 0; const t = setInterval(() => { if (++n > 100) clearInterval(t); else load(); }, 6000); return () => clearInterval(t); }, [waiting, load]);
  const rename = async () => { await authFetch(`/api/records/students/${encodeURIComponent(reg)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name.trim() || null }) }); setEdit(false); load(); };
  const remove = async (id: string) => { await authFetch(`/api/records/students/${encodeURIComponent(reg)}/entries/${encodeURIComponent(id)}`, { method: 'DELETE' }); if (s && s.entries.length <= 1) window.location.href = '/records'; else load(); };
  return (
    <AppShell active="records" user={user}>
      <style>{CSS}</style>
      <p style={{ margin: '0 0 8px' }}><a href="/records" className="rc-link">← All records</a></p>
      {err ? <div className="dz-card dz-empty" role="alert"><b>{err}</b></div> : !s ? <div className="dz-skel" /> : (
        <>
          <div className="rc-head">
            <h1>{s.registrationNumber}</h1>
            {edit ? <form className="rc-name" onSubmit={(e) => { e.preventDefault(); void rename(); }}><input aria-label="Student name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="Student name" autoFocus /><button className="dz-btn" type="submit">Save</button></form>
              : <span style={{ color: 'var(--mute)', fontSize: 18 }}>{s.name ?? 'No name yet'} <button className="rc-link" onClick={() => setEdit(true)}>{s.name ? 'Edit' : 'Add name'}</button></span>}
            <span style={{ flex: 1 }} />
            <button className="dz-btn" onClick={() => void save(`/api/records/students/${encodeURIComponent(reg)}/results.pdf`, `${reg}-results.pdf`)}>Download results</button>
          </div>
          <div className="dz-tiles" style={{ marginTop: 0 }}><div className="dz-tile"><b>{s.entries.length}</b><span>{s.entries.length === 1 ? 'Exam' : 'Exams'}</span></div><div className="dz-tile"><b>{s.average != null ? `${s.average}%` : '–'}</b><span>Average</span></div></div>
          <div className="dz-sec">{s.entries.map((e, i) => <EntryCard first={i === 0} key={e.entryId} reg={s.registrationNumber} e={e} onDelete={() => void remove(e.entryId)} />)}</div>
          <p style={{ color: 'var(--mute)', fontSize: 13, marginTop: 24 }}>
            <button className="rc-link" onClick={() => { if (window.confirm(`Delete the whole record of ${s.registrationNumber}, with all papers? This cannot be undone.`)) void authFetch(`/api/records/students/${encodeURIComponent(reg)}`, { method: 'DELETE' }).then(() => { window.location.href = '/records'; }); }}>Delete this student&rsquo;s record</button>
          </p>
        </>
      )}
    </AppShell>
  );
}

function Search({ user }: { user?: User | null }) {
  const [q, setQ] = useState(''); const [rows, setRows] = useState<Row[] | null>(null); const [exams, setExams] = useState<ExamRow[]>([]); const [err, setErr] = useState(''); const [share, setShare] = useState<string | null>(null);
  useEffect(() => { const t = setTimeout(() => { authFetch(`/api/records/students?q=${encodeURIComponent(q)}`).then((r) => jsonOf<{ students: Row[] }>(r)).then((j) => setRows(j.students)).catch((e) => setErr(e.message)); }, 220); return () => clearTimeout(t); }, [q]);
  useEffect(() => { authFetch('/api/records/exams').then((r) => jsonOf<{ exams: ExamRow[] }>(r)).then((j) => setExams(j.exams)).catch(() => undefined); }, []);
  return (
    <AppShell active="records" user={user}>
      <style>{CSS}</style>
      <div className="dz-top"><h1>Records</h1><span className="r"><button className="dz-btn ghost" onClick={() => setShare(share === null ? (exams[0]?.examId ?? '') : null)}>Share results</button></span></div>
      {share !== null && <SharePanel key={share} examId={share || undefined} onClose={() => setShare(null)} />}
      <form className="rc-search" role="search" onSubmit={(e) => { e.preventDefault(); if (rows?.length === 1) window.location.href = `/records/${encodeURIComponent(rows[0].registrationNumber)}`; }}>
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Registration number or name" aria-label="Search students" autoFocus />
      </form>
      {err && <div className="dz-card" role="alert" style={{ marginBottom: 12 }}>{err}</div>}
      {rows === null ? <div className="dz-skel" /> : rows.length === 0 ? (
        <section className="dz-card dz-empty"><b>{q ? 'No student found' : 'No records yet'}</b>{q ? 'Check the registration number, or search by name.' : 'A student’s record is saved when you approve their marks.'}</section>
      ) : (
        <section className="dz-card"><ul className="dz-list">{rows.map((r) => (
          <li key={r.registrationNumber}><a className="dz-row" href={`/records/${encodeURIComponent(r.registrationNumber)}`}>
            <span className="m"><b>{r.registrationNumber}{r.name ? ` · ${r.name}` : ''}</b><span>{r.exams} {r.exams === 1 ? 'exam' : 'exams'}{r.lastExam ? ` · latest: ${r.lastExam}` : ''}</span></span>
            {r.lastPercent != null && <><span style={{ color: 'var(--mute)' }}>{r.lastPercent}%</span><span className={`rc-grade ${r.lastGrade}`}>{r.lastGrade}</span></>}
            <Ic n="right" s={16} />
          </a></li>))}</ul></section>
      )}
      {exams.length > 0 && (
        <section className="dz-card dz-sec" aria-labelledby="rc-class"><h2 id="rc-class">Whole class</h2>
          <p style={{ margin: '0 0 6px', color: 'var(--mute)', fontSize: 14 }}>Every approved paper of an exam, marked in pen, in one PDF.</p>
          {exams.map((x) => (
            <div className="rc-class" key={x.examId}><span className="m"><b>{x.course ? `${x.course} · ` : ''}{x.title}</b><br /><span style={{ color: 'var(--mute)', fontSize: 13 }}>{x.students} {x.students === 1 ? 'student' : 'students'} · {date(x.date)}</span></span>
              <button className="dz-btn ghost" onClick={() => void save(`/api/records/exams/${encodeURIComponent(x.examId)}/class.pdf`, `${x.title}-class.pdf`)}>Class PDF</button>
              <button className="dz-btn ghost" onClick={() => void save(`/api/records/exams/${encodeURIComponent(x.examId)}/marks.xlsx`, `${x.title}-marks.xlsx`)}>Marks sheet</button>
              <button className="dz-btn ghost" onClick={() => void save(`/api/records/exams/${encodeURIComponent(x.examId)}/marks.csv`, `${x.title}-marks.csv`)}>CSV</button>
              <button className="dz-btn ghost" onClick={() => { setShare(x.examId); window.scrollTo({ top: 0, behavior: 'smooth' }); document.querySelector('.dz')?.scrollTo({ top: 0, behavior: 'smooth' }); }}>Share</button>
              <FillList examId={x.examId} title={x.title} /></div>
          ))}
        </section>
      )}
    </AppShell>
  );
}

/** When the lecturer turned on the passkey lock, results open only after Face ID, a fingerprint or the device PIN. The server enforces it too. */
function LockGate({ user, children }: { user?: User | null; children: React.ReactNode }) {
  const [state, setState] = useState<'checking' | 'locked' | 'open'>('checking'); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const check = useCallback(() => { authFetch('/api/account').then(async (r) => (r.ok ? r.json() : null)).then((j) => setState(j && j.protectResults && !j.unlocked ? 'locked' : 'open')).catch(() => setState('open')); }, []);
  useEffect(check, [check]);
  const unlock = async () => { setBusy(true); setErr(''); try { await unlockResults(); setState('open'); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };
  if (state === 'open') return <>{children}</>;
  return (
    <AppShell active="records" user={user}>
      <style>{CSS}</style>
      {state === 'checking' ? <div className="dz-skel" aria-busy="true" /> : (
        <section className="dz-card dz-empty" style={{ maxWidth: 460, margin: '8vh auto 0' }} aria-labelledby="lk">
          <div style={{ fontSize: 44, lineHeight: 1 }} aria-hidden="true">🔒</div>
          <b id="lk" style={{ marginTop: 14 }}>Results are locked</b>
          Confirm it is you with Face ID, your fingerprint or your device PIN.
          <div style={{ marginTop: 18 }}><button className="dz-btn" onClick={() => void unlock()} disabled={busy || !passkeysSupported()}>{busy ? 'Waiting for your device…' : 'Unlock'}</button></div>
          {err && <p role="alert" style={{ color: 'var(--red)', fontSize: 13, marginTop: 12 }}>{err}</p>}
          <p style={{ marginTop: 14, fontSize: 12 }}><a href="/account" className="rc-link">Lock settings</a></p>
        </section>
      )}
    </AppShell>
  );
}

export default function RecordsPage({ user }: { user?: User | null }) {
  const m = window.location.pathname.match(/^\/records\/([^/]+)\/?$/);
  return <LockGate user={user}>{m ? <StudentView reg={decodeURIComponent(m[1])} user={user} /> : <Search user={user} />}</LockGate>;
}
