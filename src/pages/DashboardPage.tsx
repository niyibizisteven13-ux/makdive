import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { authFetch } from '../utils/authFetch';
import AppShell, { Ic } from '../components/AppShell';
import type { User } from '../auth/authService';
import { attentionOf, hardestQuestion, summarizePercents, totalsOf, type ExamRow } from './dashboardMath';

/**
 * The Makdive dashboard. Every figure comes from the person's own exams (GET /api/exams, and /results for the class
 * statistics of one exam). Nothing is estimated or filled in: with no exams the page says so and offers the first step.
 */
// The class statistics hold marks, not percentages, so mean/median/highest are worked out here from each candidate's percent.
type Stats = {
  passRate: number | null; // percent, 0 to 100
  distribution: Array<{ from: number; to: number; count: number }>;
  questions: Array<{ number: string; marked: number; meanPercent: number | null }>;
  percents: number[];
};
type NbRow = { id: string; title: string; sources: number; updatedAt: string };

type Paper = { registrationNumber: string; entryId: string; examTitle: string; course: string | null; uploadedAt: string; status: 'received' | 'marked'; approval: 'pending' | 'approved'; published: boolean; total: number; maxTotal: number; percent: number; grade: string; hasOriginal: boolean; hasMarked: boolean };
const paperState = (p: Paper) => p.published ? { t: 'Released', c: 'g' } : p.status === 'received' ? { t: 'Received', c: 'n' } : p.approval === 'approved' ? { t: 'Approved', c: 'g' } : { t: 'AI-marked', c: 'a' };
const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  return m < 1 ? 'now' : m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
};
const pct = (n: number | null | undefined) => (n == null ? '–' : `${Math.round(n)}%`);


function Ring({ done, total }: { done: number; total: number }) {
  const r = 52, c = 2 * Math.PI * r, p = total ? Math.min(1, done / total) : 0;
  return (
    <svg width="132" height="132" viewBox="0 0 132 132" role="img" aria-label={total ? `${done} of ${total} papers marked` : 'No papers yet'}>
      <circle cx="66" cy="66" r={r} fill="none" stroke="var(--ring)" strokeWidth="12" />
      <circle cx="66" cy="66" r={r} fill="none" stroke="var(--green)" strokeWidth="12" strokeLinecap="round" strokeDasharray={`${c * p} ${c}`} transform="rotate(-90 66 66)" />
      <text x="66" y="74" textAnchor="middle" fontSize="26" fontWeight="700" fill="currentColor">{total ? `${Math.round(p * 100)}%` : '–'}</text>
    </svg>
  );
}

export default function DashboardPage({ user }: { user?: User | null }) {
  const [exams, setExams] = useState<ExamRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [papers, setPapers] = useState<Paper[] | null>(null);
  const [needProfile, setNeedProfile] = useState(false);
  const [nbs, setNbs] = useState<NbRow[] | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [stats, setStats] = useState<Stats | null | 'loading'>(null);

  const load = useCallback(() => {
    setFailed(false);
    authFetch('/api/exams').then(async (r) => { if (!r.ok) throw new Error(); const j = await r.json(); setExams(j.exams ?? []); }).catch(() => { setExams([]); setFailed(true); });
    authFetch('/api/account').then(async (r) => (r.ok ? r.json() : null)).then((j) => setNeedProfile(!!j && !j.profileComplete)).catch(() => undefined);
    authFetch('/api/records/recent?limit=8').then(async (r) => (r.ok ? r.json() : null)).then((j) => setPapers(j?.papers ?? [])).catch(() => setPapers([]));
    authFetch('/api/notebooks').then(async (r) => (r.ok ? r.json() : null)).then((j) => setNbs(j?.notebooks ?? [])).catch(() => setNbs([]));
  }, []);
  useEffect(load, [load]);

  const withMarks = useMemo(() => (exams ?? []).filter((e) => e.marked > 0), [exams]);
  useEffect(() => { if (!pick && withMarks.length) setPick(withMarks[0].examId); }, [withMarks, pick]);
  useEffect(() => {
    if (!pick) { setStats(null); return; }
    let live = true; setStats('loading');
    authFetch(`/api/exams/${encodeURIComponent(pick)}/results`).then(async (r) => (r.ok ? r.json() : null)).then((j) => { if (live) setStats(j?.statistics ? { passRate: j.statistics.passRate, distribution: j.statistics.distribution, questions: j.statistics.questions, percents: (j.candidates ?? []).map((c: { percent: number }) => c.percent).filter((x: unknown) => typeof x === 'number') } : null); }).catch(() => { if (live) setStats(null); });
    return () => { live = false; };
  }, [pick]);

  const t = useMemo(() => totalsOf(exams ?? []), [exams]);
  const attention = useMemo(() => attentionOf(exams ?? []), [exams]);

  const loading = exams === null;
  const hero = t.waiting ? { n: t.waiting, label: t.waiting === 1 ? 'paper waiting to be marked' : 'papers waiting to be marked' }
    : t.review ? { n: t.review, label: t.review === 1 ? 'paper needs your check' : 'papers need your check' }
    : { n: 0, label: '' };
  const target = attention[0]?.e.examId;
  const maxBin = stats && stats !== 'loading' ? Math.max(1, ...stats.distribution.map((d) => d.count)) : 1;
  const done = stats && stats !== 'loading' ? stats : null;
  const hardest = done ? hardestQuestion(done.questions) : undefined;
  const sum = done ? summarizePercents(done.percents) : null;

  return (
    <AppShell active="dash" user={user}>
        <div className="dz-top">
          <h1>Dashboard</h1>
          <div className="r"><a className="dz-btn" href="/exams/new"><Ic n="plus" s={16} />New exam</a></div>
        </div>

        {needProfile && <a className="dz-card" href="/account" style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12, textDecoration: 'none', color: 'inherit' }}><span style={{ flex: 1 }}><b>Finish your profile</b><br /><span style={{ color: 'var(--mute)', fontSize: 13 }}>Add your name and institution. They head your marks sheets.</span></span><Ic n="right" s={16} /></a>}

        {failed && <div className="dz-card" role="alert" style={{ marginBottom: 12 }}>Couldn&rsquo;t load your exams. <button className="dz-btn ghost" style={{ marginLeft: 10 }} onClick={load}>Try again</button></div>}

        {loading ? <div className="dz-skel" aria-busy="true" /> : (exams ?? []).length === 0 && !failed ? (
          <section className="dz-card dz-empty"><b>No exams yet</b>Add a question paper and your marking scheme, then the scripts.<div style={{ marginTop: 18 }}><a className="dz-btn" href="/exams/new"><Ic n="plus" s={16} />Create your first exam</a></div></section>
        ) : (
          <>
            <section className="dz-card dz-hero">
              <Ring done={t.marked} total={t.candidates} />
              <div className="t">
                {hero.n ? <><div className="n">{hero.n}</div><div className="s">{hero.label}</div></> : <><div className="n" style={{ fontSize: 'clamp(30px,6vw,44px)' }}>You&rsquo;re up to date.</div><div className="s">Nothing is waiting to be marked or checked.</div></>}
                {target && hero.n ? <div style={{ marginTop: 18 }}><a className="dz-btn" href={`/exams/${target}/review`}>{t.waiting ? 'Open exam' : 'Review now'} <Ic n="right" s={16} /></a></div> : null}
              </div>
            </section>

            <div className="dz-tiles">
              <div className="dz-tile"><b>{t.waiting}</b><span>To mark</span></div>
              <div className="dz-tile"><b>{t.review}</b><span>To check</span></div>
              <div className="dz-tile"><b>{t.marked}</b><span>Marked</span></div>
              <div className="dz-tile"><b>{t.released}</b><span>Released</span></div>
            </div>

            {papers && papers.length > 0 && (
              <section className="dz-card dz-sec" aria-labelledby="dz-pap">
                <h2 id="dz-pap">Recent papers</h2>
                <ul className="dz-list">
                  {papers.map((p) => (
                    <li key={p.entryId}><a className="dz-row" href={`/records/${encodeURIComponent(p.registrationNumber)}`}>
                      <span className="m"><b>{p.registrationNumber}</b><span>{p.course ? `${p.course} · ` : ''}{p.examTitle} · {ago(p.uploadedAt)} ago</span></span>
                      <span className={`dz-chip ${paperState(p).c}`}>{paperState(p).t}</span>
                      {p.status === 'marked' && <span style={{ color: 'var(--mute)', fontSize: 13 }}>{p.total}/{p.maxTotal} · {p.percent}%</span>}
                      <span style={{ color: 'var(--mute)', fontSize: 12 }}>{p.hasOriginal ? 'Original' : ''}{p.hasOriginal && p.hasMarked ? ' + ' : ''}{p.hasMarked ? 'Marked' : ''}</span>
                      <Ic n="right" s={16} />
                    </a></li>
                  ))}
                </ul>
              </section>
            )}

            <div className="dz-cols dz-sec">
              <section className="dz-card" aria-labelledby="dz-att">
                <h2 id="dz-att">Needs you</h2>
                {attention.length === 0 ? <div className="dz-empty" style={{ padding: '18px 0' }}>Nothing right now.</div> : (
                  <ul className="dz-list">
                    {attention.slice(0, 6).map(({ e, waiting, ready }) => (
                      <li key={e.examId}><a className="dz-row" href={`/exams/${e.examId}/review`}>
                        <span className="m"><b>{e.title}</b><span>{ago(e.updatedAt)} ago</span></span>
                        {waiting > 0 && <span className="dz-chip n">{waiting} to mark</span>}
                        {e.needsReview > 0 && <span className="dz-chip a">{e.needsReview} to check</span>}
                        {ready > 0 && <span className="dz-chip g">{ready} ready</span>}
                        <Ic n="right" s={16} />
                      </a></li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="dz-card" aria-labelledby="dz-res">
                <h2 id="dz-res">Results</h2>
                {withMarks.length === 0 ? <div className="dz-empty" style={{ padding: '18px 0' }}>Results appear here once papers are marked.</div> : (
                  <>
                    {withMarks.length > 1 && (
                      <select aria-label="Exam" value={pick ?? ''} onChange={(e) => setPick(e.target.value)} style={{ width: '100%', minHeight: 40, borderRadius: 12, border: '1px solid var(--line)', background: 'var(--card)', color: 'var(--ink)', padding: '0 12px', marginBottom: 12 }}>
                        {withMarks.map((e) => <option key={e.examId} value={e.examId}>{e.title}</option>)}
                      </select>
                    )}
                    {stats === 'loading' ? <div className="dz-skel" style={{ height: 150 }} /> : !stats ? <div className="dz-empty" style={{ padding: '18px 0' }}>Couldn&rsquo;t load these results.</div> : (
                      <>
                        <div className="dz-dist" role="img" aria-label={`Score distribution: ${stats.distribution.map((d) => `${d.from} to ${d.to} percent, ${d.count}`).join('; ')}`}>
                          {stats.distribution.map((d) => <div key={d.from}><span>{d.count || ''}</span><i className={d.count ? '' : 'z'} style={{ height: `${Math.max(3, (d.count / maxBin) * 100)}%` }} /></div>)}
                        </div>
                        <div className="dz-axis"><span>0%</span><span>100%</span></div>
                        <div className="dz-kv">
                          <div><b>{pct(sum?.mean)}</b><span>Average</span></div>
                          <div><b>{pct(sum?.median)}</b><span>Median</span></div>
                          <div><b>{pct(stats.passRate)}</b><span>Passed</span></div>
                          <div><b>{pct(sum?.max)}</b><span>Highest</span></div>
                        </div>
                        {hardest && <p style={{ margin: '16px 0 0', color: 'var(--mute)', fontSize: 14 }}>Hardest: question {hardest.number}, averaging {Math.round(hardest.meanPercent as number)}%.</p>}
                      </>
                    )}
                  </>
                )}
              </section>
            </div>

            <section className="dz-card dz-sec" aria-labelledby="dz-all">
              <h2 id="dz-all">All exams</h2>
              <ul className="dz-list">
                {(exams ?? []).map((e) => (
                  <li key={e.examId}><a className="dz-row" href={`/exams/${e.examId}/review`}>
                    <span className="m"><b>{e.title}</b><span>{e.marked} of {e.candidates} marked · {e.released} released · {ago(e.updatedAt)} ago</span></span>
                    {e.externalAi && <span className="dz-chip n">Your AI</span>}
                    <span className="dz-bar" aria-hidden style={{ width: 90 }}><i style={{ width: `${e.candidates ? Math.round((e.marked / e.candidates) * 100) : 0}%` }} /></span>
                    <Ic n="right" s={16} />
                  </a></li>
                ))}
              </ul>
            </section>
          </>
        )}

        <div className="dz-cols dz-sec">
          <section className="dz-card" aria-labelledby="dz-nb">
            <h2 id="dz-nb">Notebooks</h2>
            {nbs === null ? <div className="dz-skel" style={{ height: 60 }} /> : nbs.length === 0 ? <div className="dz-empty" style={{ padding: '12px 0' }}>No notebooks yet.<div style={{ marginTop: 14 }}><a className="dz-btn ghost" href="/notebooks">Open notebooks</a></div></div> : (
              <ul className="dz-list">{nbs.slice(0, 4).map((n) => <li key={n.id}><a className="dz-row" href="/notebooks"><span className="m"><b>{n.title}</b><span>{n.sources} {n.sources === 1 ? 'source' : 'sources'} · {ago(n.updatedAt)} ago</span></span><Ic n="right" s={16} /></a></li>)}</ul>
            )}
          </section>
          <section className="dz-card" aria-labelledby="dz-ai">
            <h2 id="dz-ai">Your AI</h2>
            <p style={{ margin: '0 0 16px', color: 'var(--mute)' }}>Mark with your own Claude or ChatGPT. You allow each exam.</p>
            <a className="dz-btn ghost" href="/connect">Connect</a>
          </section>
        </div>
    </AppShell>
  );
}
