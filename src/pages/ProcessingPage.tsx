import { useCallback, useEffect, useRef, useState } from 'react';
import AppShell from '../components/AppShell';
import type { User } from '../auth/authService';
import { authFetch } from '../utils/authFetch';
import MergeSheet from '../components/MergeSheet';

/**
 * Processing: the real state of a large examination, page by page. Every number comes from the page ledger and the scripts, never from a timer
 * or an estimate. Scripts that need a look say exactly why (missing, duplicate or out-of-order pages, unreadable writing, unmarked questions).
 */
type Issue = { code: string; severity: 'info' | 'warn' | 'error'; page?: number; detail: string };
type Wf = { state: string; done: boolean; stages: { received: number; identified: number; pagesTotal: number; pagesOrganized: number; merged: number; marking: number; marksSaved: number; annotated: number; completed: number; exceptions: number }; exceptions: Array<{ candidateId: string | null; type: string; detail: string; action: string; members?: string[] }>; merged: Array<{ candidateId: string; pages: number; reason: string }>; summary: { students: number; completed: number; averagePercent: number | null; passRate: number | null }; agreement?: { decided: number; kept: number; changed: number; keptPercent: number; meanChange: number; note: string } | null; error: string | null };
type Script = { submissionId: string; candidateId: string; candidateName: string | null; pages: number; readPages: number; phase: 'done' | 'working' | 'waiting' | 'failed'; error: string | null; boundary: string;
  check: { status: 'pending' | 'complete' | 'needs_review' | 'incomplete'; issues: Issue[]; questions: { required: number; answered: number; missing: string[] }; pages: { total: number; ledgered: number; read: number; blank: number; flagged: number } }; total: number | null; maxTotal: number | null; quality?: { overall: 'good' | 'check' | 'review'; lowest: number; measures: Array<{ key: string; label: string; score: number; reasons: string[] }>; note: string } | null };
type Data = { exam: { examId: string; title: string; course: string | null; archived: boolean; schemeConfirmed: boolean };
  counts: { students: number; pages: number; pagesRead: number; pagesPending: number; pagesInLedger: number; pagesFlagged: number; scriptsComplete: number; scriptsNeedReview: number; scriptsWorking: number; scriptsWaiting: number; errors: number };
  ledgerPending: number; run: { active: boolean; state: string; startedAt: string; done: number; total: number } | null; canResume: boolean; resumeCount: number; scripts: Script[] };

const CSS = `
.pr-head{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-top:6px}.pr-head h1{margin:0;font-size:clamp(26px,4vw,34px);letter-spacing:-.03em}.pr-head .sub{color:var(--mute);font-size:14px;margin-top:4px}
.pr-pill{display:inline-flex;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;font-size:13px;font-weight:600;background:var(--fill);color:var(--mute);margin-left:auto}
.pr-pill i{width:8px;height:8px;border-radius:50%;background:currentColor}.pr-pill.run{color:var(--green)}.pr-pill.run i{animation:pr-pulse 1.4s ease-in-out infinite}.pr-pill.warn{color:var(--amber)}.pr-pill.bad{color:var(--red)}.pr-pill.ok{color:var(--green)}
@keyframes pr-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.7)}}
.pr-q summary{cursor:pointer;list-style:none}.pr-q summary::-webkit-details-marker{display:none}.pr-qd{margin-top:6px;font-size:12.5px;display:grid;gap:4px;min-width:220px;max-width:360px}.pr-qr{color:var(--mute)}.pr-qn{color:var(--mute);font-size:11.5px;margin-top:4px}
.pr-hero{display:flex;align-items:center;gap:clamp(18px,4vw,36px);flex-wrap:wrap;margin-top:18px;padding:clamp(18px,3vw,28px)}
.pr-ring{position:relative;width:148px;height:148px;flex:none}.pr-ring svg{display:block;transform:rotate(-90deg)}.pr-ring .n{position:absolute;inset:0;display:grid;place-items:center;text-align:center}
.pr-ring b{font-size:34px;letter-spacing:-.04em;line-height:1}.pr-ring span{display:block;font-size:12px;color:var(--mute);margin-top:4px}
.pr-hero .t{flex:1;min-width:220px}.pr-hero .big{font-size:clamp(22px,3.4vw,30px);font-weight:700;letter-spacing:-.03em}.pr-hero .big small{font-size:.55em;color:var(--mute);font-weight:500;letter-spacing:0}
.pr-hero .line{color:var(--mute);margin-top:6px;font-size:15px}.pr-act{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px}
.pr-tiles{display:grid;gap:10px;grid-template-columns:repeat(2,1fr);margin-top:12px}@media(min-width:760px){.pr-tiles{grid-template-columns:repeat(4,1fr)}}
.pr-tile{background:var(--card);border-radius:18px;padding:14px 16px}.pr-tile b{display:block;font-size:26px;letter-spacing:-.04em}.pr-tile span{color:var(--mute);font-size:12.5px}.pr-tile.warn b{color:var(--amber)}.pr-tile.bad b{color:var(--red)}.pr-tile.ok b{color:var(--green)}
.pr-sec{margin-top:22px}.pr-sec h2{font-size:18px;letter-spacing:-.02em;margin:0 0 10px}
.pr-item{border-top:1px solid var(--line)}.pr-item:first-child{border-top:0}
.pr-item summary{display:flex;align-items:center;gap:12px;padding:14px 2px;cursor:pointer;list-style:none;min-height:56px}.pr-item summary::-webkit-details-marker{display:none}
.pr-item .m{flex:1;min-width:0}.pr-item .m b{display:block;font-size:16px}.pr-item .m span{color:var(--mute);font-size:13px}
.pr-chip{font-size:12px;font-weight:600;padding:3px 10px;border-radius:999px;background:var(--fill);color:var(--mute);white-space:nowrap}.pr-chip.ok{color:var(--green);background:color-mix(in srgb,var(--green) 14%,transparent)}.pr-chip.warn{color:var(--amber);background:color-mix(in srgb,var(--amber) 16%,transparent)}.pr-chip.bad{color:var(--red);background:color-mix(in srgb,var(--red) 13%,transparent)}.pr-chip.run{color:var(--green)}
.pr-issues{margin:0 0 14px;padding:0;list-style:none;display:grid;gap:8px}.pr-issues li{display:flex;gap:10px;font-size:14px;line-height:1.4;padding:10px 12px;border-radius:12px;background:var(--fill)}.pr-issues li i{flex:none;width:8px;height:8px;border-radius:50%;margin-top:6px;background:var(--mute)}.pr-issues li.warn i{background:var(--amber)}.pr-issues li.error i{background:var(--red)}
.pr-bar{height:6px;border-radius:99px;background:var(--fill);overflow:hidden;width:84px}.pr-bar i{display:block;height:100%;background:var(--green);border-radius:99px;transition:width .5s}
.pr-tbl{width:100%;border-collapse:collapse;font-size:14px}.pr-tbl th{color:var(--mute);font-weight:500;text-align:left;padding:8px 6px;font-size:12px}.pr-tbl td{padding:10px 6px;border-top:1px solid var(--line)}.pr-tbl .num{text-align:right;font-variant-numeric:tabular-nums}
.pr-err{color:var(--red);font-size:13px;margin-top:4px}
`;
const ago = (iso: string) => { const s = Math.max(1, Math.round((Date.now() - Date.parse(iso)) / 1000)); return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`; };
const statusChip = (s: Script) => s.phase === 'failed' ? { t: 'Error', c: 'bad' } : s.phase === 'working' ? { t: 'Working', c: 'run' } : s.phase === 'waiting' ? { t: 'Waiting', c: '' }
  : s.check.status === 'complete' ? { t: 'Complete', c: 'ok' } : s.check.status === 'incomplete' ? { t: 'Incomplete', c: 'bad' } : s.check.status === 'needs_review' ? { t: 'Check', c: 'warn' } : { t: 'Checking', c: '' };

function Ring({ pct, working }: { pct: number; working: boolean }) {
  const r = 64, c = 2 * Math.PI * r;
  return (
    <div className="pr-ring" role="img" aria-label={`${pct} percent of pages read`}>
      <svg width="148" height="148" viewBox="0 0 148 148"><circle cx="74" cy="74" r={r} fill="none" stroke="var(--fill)" strokeWidth="12" /><circle cx="74" cy="74" r={r} fill="none" stroke="var(--green)" strokeWidth="12" strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - pct / 100)} style={{ transition: 'stroke-dashoffset .6s cubic-bezier(.2,.7,.2,1)' }} /></svg>
      <div className="n"><div><b>{pct}%</b><span>{working ? 'reading' : 'read'}</span></div></div>
    </div>
  );
}

export default function ProcessingPage({ user }: { user?: User | null }) {
  const examId = window.location.pathname.match(/^\/exams\/([^/]+)\/processing\/?$/)?.[1] ?? '';
  const [sel, setSel] = useState<string[]>([]); const [merging, setMerging] = useState(false); const [merges, setMerges] = useState<Array<{ mergeId: string; primary: string; scripts: Array<{ candidateId: string; pages: number }>; pages: number; undone: boolean; canUndo: boolean; at: string }>>([]);
  const [wf, setWf] = useState<Wf | null>(null); const [starting, setStarting] = useState(false); const [suggest, setSuggest] = useState<string[] | null>(null);
  const [d, setD] = useState<Data | null>(null); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false); const [note, setNote] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const load = useCallback(async () => {
    authFetch(`/api/exams/${encodeURIComponent(examId)}/workflow`).then(async (r) => { if (r.ok) setWf(await r.json()); }).catch(() => undefined);
    try { const r = await authFetch(`/api/exams/${encodeURIComponent(examId)}/processing`); const j = await r.json().catch(() => ({})) as Data & { error?: string }; if (!r.ok) throw new Error(j.error || 'This examination could not be loaded.'); setD(j); setErr(''); return j; }
    catch (e) { setErr((e as Error).message); return null; }
  }, [examId]);
  useEffect(() => {
    let live = true;
    const tick = async () => { const j = await load(); if (!live) return; const busyNow = !!j && (j.run?.active || j.ledgerPending > 0 || j.counts.scriptsWorking > 0); timer.current = setTimeout(tick, busyNow ? 3000 : 20000); };
    void tick(); return () => { live = false; clearTimeout(timer.current); };
  }, [load]);
  const loadMerges = useCallback(() => { authFetch(`/api/exams/${encodeURIComponent(examId)}/merges`).then(async (r) => { if (r.ok) setMerges(((await r.json()) as { merges: typeof merges }).merges); }).catch(() => undefined); }, [examId]);
  useEffect(() => { loadMerges(); }, [loadMerges]);
  const undoMerge = async (mergeId: string) => { setBusy(true); setNote(''); try { const r = await authFetch(`/api/exams/${encodeURIComponent(examId)}/merge/${encodeURIComponent(mergeId)}/undo`, { method: 'POST' }); const j = await r.json().catch(() => ({})) as { error?: string }; if (!r.ok) throw new Error(j.error || 'Could not undo.'); setNote('Merge undone. The separate scripts are back.'); setSel([]); await load(); loadMerges(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };
  const markAll = async () => { setStarting(true); setNote(''); setErr(''); try { const r = await authFetch(`/api/exams/${encodeURIComponent(examId)}/mark-all`, { method: 'POST', body: JSON.stringify({}) }); const j = await r.json().catch(() => ({})) as { error?: string; reason?: string; alreadyRunning?: boolean }; if (!r.ok) throw new Error(j.error || 'Could not start.'); setNote(j.reason === 'no_scheme' ? 'Confirm the marking scheme first; then Makdive can mark everything.' : j.alreadyRunning ? 'Already running. It keeps going if you close this page.' : 'Started. Makdive reads, groups, marks and draws the marked papers by itself.'); await load(); } catch (e) { setErr((e as Error).message); } finally { setStarting(false); } };
  const resume = async () => { setBusy(true); setNote(''); try { const r = await authFetch(`/api/exams/${encodeURIComponent(examId)}/resume`, { method: 'POST' }); const j = await r.json().catch(() => ({})) as { error?: string; resumed?: number }; if (!r.ok) throw new Error(j.error || 'It could not be resumed.'); setNote(`Resumed ${j.resumed} script${j.resumed === 1 ? '' : 's'}. Pages already read are not read again.`); await load(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };

  const c = d?.counts; const pct = c && c.pages ? Math.min(100, Math.round((c.pagesRead / c.pages) * 100)) : 0;
  const active = !!d?.run?.active || (c?.scriptsWorking ?? 0) > 0;
  const attention = (d?.scripts ?? []).filter((s) => s.phase === 'failed' || (s.phase === 'done' && (s.check.status === 'needs_review' || s.check.status === 'incomplete')));
  const pill = !d ? null : active ? { t: 'Processing', c: 'run' } : (c?.errors ?? 0) > 0 ? { t: 'Errors', c: 'bad' } : attention.length ? { t: `${attention.length} to check`, c: 'warn' } : d.canResume ? { t: 'Stopped', c: 'warn' } : (c?.scriptsComplete ?? 0) > 0 ? { t: 'All done', c: 'ok' } : { t: 'Not started', c: '' };
  const sentence = !d || !c ? '' : active ? `Reading and marking now${d.run ? ` · started ${ago(d.run.startedAt)} ago` : ''}. You can close this page: it keeps going.`
    : d.canResume ? `Stopped with ${d.resumeCount} script${d.resumeCount === 1 ? '' : 's'} unfinished. Resume carries on from where it stopped.`
    : !d.exam.schemeConfirmed ? 'Confirm the marking scheme and processing starts by itself.' : c.pagesPending === 0 && c.pages > 0 ? 'Every page has been read.' : c.pages === 0 ? 'No pages yet. Upload the scripts.' : 'Waiting to start.';
  return (
    <AppShell active="exams" user={user}>
      <style>{CSS}</style>
      <p style={{ margin: '0 0 6px' }}><a href="/exams" className="rc-link" style={{ color: 'var(--mute)' }}>← Exams</a></p>
      {err && !d && <div className="dz-card dz-empty" role="alert"><b>{err}</b></div>}
      {!d ? (!err && <div className="dz-skel" aria-busy="true" />) : c && (
        <>
          <div className="pr-head">
            <div><h1>{d.exam.title}</h1><div className="sub">{d.exam.course ? `${d.exam.course} · ` : ''}{c.students} {c.students === 1 ? 'student' : 'students'} · {c.pages} {c.pages === 1 ? 'page' : 'pages'}</div></div>
            {pill && <span className={`pr-pill ${pill.c}`} role="status"><i />{pill.t}</span>}
          </div>
          {err && <div className="dz-card" role="alert" style={{ marginTop: 12, color: 'var(--red)' }}>{err}</div>}

          <section className="dz-card pr-hero" aria-label="Progress">
            <Ring pct={pct} working={active} />
            <div className="t">
              <div className="big">{c.pagesRead} <small>of {c.pages} pages read</small></div>
              <div className="line">{sentence}</div>
              <div className="pr-act">
                <button className="dz-btn" onClick={() => void markAll()} disabled={starting || !d.exam.schemeConfirmed || (!!wf && !wf.done && wf.state !== 'idle')}>{starting ? 'Starting…' : wf && !wf.done && wf.state !== 'idle' ? 'Working…' : 'Mark all students'}</button>
                <button className="dz-btn ghost" onClick={() => void resume()} disabled={!d.canResume || busy}>{busy ? 'Resuming…' : d.canResume ? `Resume processing (${d.resumeCount})` : 'Resume processing'}</button>
                <a className="dz-btn ghost" href={`/exams/${encodeURIComponent(d.exam.examId)}/review`}>Open exam</a>
              </div>
              {note && <div role="status" style={{ color: 'var(--green)', fontSize: 13, marginTop: 10 }}>{note}</div>}
              {d.ledgerPending > 0 && <div style={{ color: 'var(--mute)', fontSize: 13, marginTop: 10 }}>Checking the pages of {d.ledgerPending} script{d.ledgerPending === 1 ? '' : 's'}…</div>}
            </div>
          </section>

          {wf && (
            <section className="dz-card pr-sec" aria-labelledby="pr-wf"><h2 id="pr-wf">Workflow</h2>
              <div className="pr-tiles" style={{ marginTop: 6 }}>
                {([['Scripts received', wf.stages.received], ['Students identified', `${wf.stages.identified}/${wf.stages.received}`], ['Pages organised', `${wf.stages.pagesOrganized}/${wf.stages.pagesTotal}`], ['Being marked', wf.stages.marking], ['Marks saved', wf.stages.marksSaved], ['Marked papers drawn', `${wf.stages.annotated}/${wf.stages.marksSaved}`], ['Completed results', wf.stages.completed], ['Need your attention', wf.stages.exceptions]] as Array<[string, string | number]>).map(([t, v]) => <div key={t} className={`pr-tile${t === 'Need your attention' && wf.stages.exceptions ? ' warn' : t === 'Completed results' && wf.done ? ' ok' : ''}`}><b>{v}</b><span>{t}</span></div>)}
              </div>
              {wf.merged.length > 0 && <div style={{ color: 'var(--green)', fontSize: 13, marginTop: 10 }}>Combined automatically: {wf.merged.map((m) => `${m.candidateId} (${m.pages} pages)`).join(', ')}. Undo is in Merges below.</div>}
              {wf.error && <div role="alert" style={{ color: 'var(--red)', fontSize: 13, marginTop: 10 }}>{wf.error}</div>}
              {wf.done && wf.summary.students > 0 && <div style={{ marginTop: 12, fontSize: 14 }}><b>Final report:</b> {wf.summary.completed} of {wf.summary.students} students marked{wf.summary.averagePercent !== null ? `, average ${wf.summary.averagePercent}%` : ''}{wf.summary.passRate !== null ? `, pass rate ${wf.summary.passRate}%` : ''}. Approving and releasing stay with you.{wf.agreement ? ` You have decided ${wf.agreement.decided} marks so far: you kept ${wf.agreement.kept} (${wf.agreement.keptPercent}%) and changed ${wf.agreement.changed}${wf.agreement.changed ? `, by ${wf.agreement.meanChange} marks on average` : ''}.` : ''}</div>}
              {wf.exceptions.length > 0 && (
                <ul className="pr-issues" style={{ marginTop: 12 }}>
                  {wf.exceptions.map((x, i) => <li key={i} className="warn"><i /><span><b>{x.candidateId ?? 'Exam'}</b> · {x.detail} <span style={{ color: 'var(--mute)' }}>{x.action}</span>{x.type === 'possible_continuation' && x.members && d && <> <button className="dz-btn ghost" style={{ minHeight: 30, padding: '0 12px', fontSize: 12 }} onClick={() => { const ids = [x.candidateId!, ...x.members!].map((l) => d.scripts.find((s) => s.candidateId === l)?.submissionId).filter((v): v is string => !!v); setSuggest(ids); }}>Review and merge</button></>}</span></li>)}
                </ul>)}
            </section>)}

          <div className="pr-tiles">
            <div className="pr-tile"><b>{c.students}</b><span>Students</span></div>
            <div className="pr-tile"><b>{c.pages}</b><span>Total pages</span></div>
            <div className="pr-tile ok"><b>{c.pagesRead}</b><span>Processed pages</span></div>
            <div className="pr-tile"><b>{c.pagesPending}</b><span>Pending pages</span></div>
            <div className="pr-tile ok"><b>{c.scriptsComplete}</b><span>Completed scripts</span></div>
            <div className={`pr-tile ${c.scriptsNeedReview ? 'warn' : ''}`}><b>{c.scriptsNeedReview}</b><span>Need review</span></div>
            <div className={`pr-tile ${c.pagesFlagged ? 'warn' : ''}`}><b>{c.pagesFlagged}</b><span>Pages flagged</span></div>
            <div className={`pr-tile ${c.errors ? 'bad' : ''}`}><b>{c.errors}</b><span>Errors</span></div>
          </div>

          {attention.length > 0 && (
            <section className="dz-card pr-sec" aria-labelledby="pr-att"><h2 id="pr-att">Needs your attention</h2>
              {attention.map((s) => { const ch = statusChip(s); const bad = s.check.issues.filter((i) => i.severity !== 'info'); return (
                <details className="pr-item" key={s.submissionId} open={attention.length <= 3}>
                  <summary><span className="m"><b>{s.candidateId}</b><span>{s.candidateName ? `${s.candidateName} · ` : ''}{s.pages} page{s.pages === 1 ? '' : 's'}{s.phase === 'failed' ? ' · stopped' : ` · ${bad.length} to check`}</span></span><span className={`pr-chip ${ch.c}`}>{ch.t}</span></summary>
                  <ul className="pr-issues">{s.phase === 'failed' && <li className="error"><i />{s.error}</li>}{bad.map((i, k) => <li key={k} className={i.severity}><i />{i.detail}</li>)}</ul>
                </details>); })}
            </section>
          )}

          <section className="dz-card pr-sec" aria-labelledby="pr-all"><div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}><h2 id="pr-all" style={{ margin: 0 }}>All scripts</h2><span style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>{sel.length > 0 && <span style={{ color: 'var(--mute)', fontSize: 13 }}>{sel.length} selected</span>}<button className="dz-btn" disabled={sel.length < 2} title={sel.length < 2 ? 'Tick two or more scripts of the same student' : undefined} onClick={() => setMerging(true)}>Merge Scripts</button></span></div>
            {c.students === 0 ? <div className="dz-empty" style={{ padding: '14px 0' }}>No scripts yet.</div> : (
              <div style={{ overflowX: 'auto' }}>
                <table className="pr-tbl"><thead><tr><th style={{ width: 34 }} aria-label="Select" /><th>Student</th><th>Pages</th><th>Progress</th><th>Status</th><th>Check</th><th className="num">Marks</th></tr></thead>
                  <tbody>{d.scripts.map((s) => { const ch = statusChip(s); return (
                    <tr key={s.submissionId}><td><input type="checkbox" aria-label={`Select ${s.candidateId}`} checked={sel.includes(s.submissionId)} onChange={(e) => setSel((x) => (e.target.checked ? [...x, s.submissionId] : x.filter((i) => i !== s.submissionId)))} /></td><td><b>{s.candidateId}</b>{s.candidateName ? <span style={{ color: 'var(--mute)', fontSize: 12 }}> · {s.candidateName}</span> : null}</td><td>{s.readPages}/{s.pages}</td><td><div className="pr-bar" aria-hidden="true"><i style={{ width: `${s.pages ? Math.round((s.readPages / s.pages) * 100) : 0}%` }} /></div></td>
                      <td><span className={`pr-chip ${ch.c}`}>{ch.t}</span>{s.phase === 'failed' && <div className="pr-err">{s.error}</div>}</td>
                      <td>{s.quality ? (
                        <details className="pr-q"><summary><span className={`pr-chip ${s.quality.overall === 'good' ? '' : s.quality.overall === 'check' ? 'run' : 'bad'}`} style={s.quality.overall === 'good' ? { color: 'var(--green)' } : undefined}>{s.quality.overall === 'good' ? 'Looks fine' : s.quality.overall === 'check' ? 'Check' : 'Review'}</span></summary>
                          <div className="pr-qd">{s.quality.measures.map((m) => <div key={m.key}><b>{m.label}</b> <span style={{ color: m.score >= 75 ? 'var(--green)' : m.score >= 50 ? 'var(--amber)' : 'var(--red)' }}>{m.score}</span>{m.reasons.length > 0 && <span className="pr-qr"> {m.reasons.join(' ')}</span>}</div>)}<div className="pr-qn">{s.quality.note}</div></div></details>) : <span style={{ color: 'var(--mute)' }}>–</span>}</td><td className="num">{s.total === null ? '–' : `${s.total}/${s.maxTotal}`}</td></tr>); })}</tbody></table>
              </div>)}
          </section>
          {merges.length > 0 && (
            <section className="dz-card pr-sec" aria-labelledby="pr-merges"><h2 id="pr-merges">Merges</h2>
              {merges.slice().reverse().map((m) => (
                <div key={m.mergeId} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0', borderTop: '1px solid var(--line)', flexWrap: 'wrap' }}>
                  <span style={{ flex: 1, minWidth: 200 }}><b>{m.primary}</b><br /><span style={{ color: 'var(--mute)', fontSize: 13 }}>{m.scripts.map((s) => `${s.candidateId} (${s.pages})`).join(' + ')} → {m.pages} pages · {new Date(m.at).toLocaleString()}{m.undone ? ' · undone' : ''}</span></span>
                  {m.canUndo && <button className="dz-btn ghost" disabled={busy} onClick={() => void undoMerge(m.mergeId)}>Undo</button>}
                </div>))}
            </section>)}
        </>
      )}
      {suggest && d && <MergeSheet examId={examId} scripts={suggest} onClose={() => setSuggest(null)} onDone={() => { setSuggest(null); void load(); loadMerges(); }} />}
      {merging && d && <MergeSheet examId={examId} scripts={sel} onClose={() => { setMerging(false); }} onDone={() => { setSel([]); void load(); loadMerges(); }} />}
    </AppShell>
  );
}
