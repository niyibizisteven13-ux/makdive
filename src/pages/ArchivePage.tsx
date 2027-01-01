import { useCallback, useEffect, useState } from 'react';
import AppShell from '../components/AppShell';
import type { User } from '../auth/authService';
import { authFetch } from '../utils/authFetch';

/**
 * The archive: examinations the lecturer has finished with. They leave the active lists, become read-only and are kept for years. Every student
 * keeps their original and marked paper in Records, and the marks sheet can still be downloaded. Restoring brings an exam back.
 */
type Archived = { examId: string; title: string; course: string | null; archivedAt: string | null; keptUntil: string | null; students: number; marked: number; released: number; averagePercent: number | null; passRate: number | null };
const date = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');
async function save(path: string, name: string) {
  const r = await authFetch(path); if (!r.ok) throw new Error('This file is not available.');
  const b = await r.blob(); const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
const CSS = `
.ar-grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));margin-top:18px}
.ar-card{display:flex;flex-direction:column;gap:14px}
.ar-card h3{margin:0;font-size:18px;letter-spacing:-.02em}.ar-card .sub{color:var(--mute);font-size:13px;margin-top:3px}
.ar-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.ar-stats div{background:var(--fill);border-radius:12px;padding:10px 12px}.ar-stats b{display:block;font-size:20px;letter-spacing:-.03em}.ar-stats span{color:var(--mute);font-size:12px}
.ar-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:auto}
.ar-lock{display:inline-flex;align-items:center;gap:6px;color:var(--mute);font-size:12px}
`;

export default function ArchivePage({ user }: { user?: User | null }) {
  const [items, setItems] = useState<Archived[] | null>(null); const [err, setErr] = useState(''); const [busy, setBusy] = useState('');
  const load = useCallback(() => { authFetch('/api/exams/archived').then(async (r) => { if (!r.ok) throw new Error(); setItems(((await r.json()) as { exams: Archived[] }).exams); }).catch(() => { setItems([]); setErr('The archive could not be loaded.'); }); }, []);
  useEffect(load, [load]);
  const restore = async (id: string) => { setBusy(id); try { const r = await authFetch(`/api/exams/${encodeURIComponent(id)}/restore`, { method: 'POST' }); if (!r.ok) throw new Error(); load(); } catch { setErr('That exam could not be restored.'); } finally { setBusy(''); } };
  return (
    <AppShell active="archive" user={user}>
      <style>{CSS}</style>
      <div className="dz-top"><h1>Archive</h1></div>
      <p style={{ color: 'var(--mute)', margin: '4px 0 0' }}>Finished exams, kept safe. Read-only until you restore them.</p>
      {err && <div className="dz-card" role="alert" style={{ marginTop: 14 }}>{err}</div>}
      {items === null ? <div className="dz-skel" style={{ marginTop: 18 }} /> : items.length === 0 ? (
        <section className="dz-card dz-empty" style={{ marginTop: 18 }}><b>Nothing archived yet</b>When marking is done, archive the exam from Exams. Students keep their papers in Records.</section>
      ) : (
        <div className="ar-grid">{items.map((x) => (
          <section className="dz-card ar-card" key={x.examId} aria-label={x.title}>
            <div><h3>{x.title}</h3><div className="sub">{x.course ? `${x.course} · ` : ''}Archived {date(x.archivedAt)}</div></div>
            <div className="ar-stats"><div><b>{x.students}</b><span>Students</span></div><div><b>{x.averagePercent === null ? '–' : `${x.averagePercent}%`}</b><span>Average</span></div><div><b>{x.passRate === null ? '–' : `${x.passRate}%`}</b><span>Passed</span></div></div>
            <div className="ar-lock">Kept until {date(x.keptUntil)} · {x.released} of {x.marked} released</div>
            <div className="ar-actions">
              <button className="dz-btn" onClick={() => void save(`/api/records/exams/${encodeURIComponent(x.examId)}/marks.xlsx`, `${x.title}-marks.xlsx`).catch(() => setErr('The marks sheet is not available.'))}>Marks sheet</button>
              <button className="dz-btn ghost" onClick={() => void save(`/api/records/exams/${encodeURIComponent(x.examId)}/class.pdf`, `${x.title}-class.pdf`).catch(() => setErr('The class PDF is not available.'))}>Class PDF</button>
              <a className="dz-btn ghost" href="/records">Records</a>
              <button className="dz-btn ghost" disabled={busy === x.examId} onClick={() => void restore(x.examId)}>{busy === x.examId ? 'Restoring…' : 'Restore'}</button>
            </div>
          </section>))}</div>
      )}
    </AppShell>
  );
}
