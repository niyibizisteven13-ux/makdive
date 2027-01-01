import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { authFetch } from '../utils/authFetch';

/**
 * Merge Scripts: pages of ONE student that were saved as separate records become one script. Shows every selected record, lets the lecturer choose
 * the primary record, correct the identity, set the page order (drag, or the arrows) and leave out a page scanned twice. Originals are never deleted
 * and the merge can be undone. Nothing changes until "Confirm merge".
 */
type PlanScript = { submissionId: string; candidateId: string; candidateName: string | null; pages: number; placeholder: boolean; marked: boolean; released: boolean };
type Ref = { submissionId: string; page: number };
type Plan = { scripts: PlanScript[]; order: Ref[]; orderedBy: string; duplicates: Array<{ keep: Ref; duplicate: Ref }>; blockers: string[]; warnings: string[]; suggestedPrimary: string };
const key = (r: Ref) => `${r.submissionId}:${r.page}`;

function Thumb({ examId, r, label }: { examId: string; r: Ref; label: string }) {
  const [src, setSrc] = useState('');
  useEffect(() => { let url = ''; let live = true; authFetch(`/api/exams/${encodeURIComponent(examId)}/submissions/${encodeURIComponent(r.submissionId)}/pages/${r.page}`).then((x) => (x.ok ? x.blob() : null)).then((b) => { if (b && live) { url = URL.createObjectURL(b); setSrc(url); } }).catch(() => undefined); return () => { live = false; if (url) URL.revokeObjectURL(url); }; }, [examId, r.submissionId, r.page]);
  return src ? <img src={src} alt={label} loading="lazy" /> : <div className="mg-ph" aria-hidden="true" />;
}

const CSS = `
.mg-back{--bg:#f5f5f7;--card:#fff;--ink:#1d1d1f;--mute:#6e6e73;--line:#e5e5ea;--fill:#ececf0;--green:#10a37f;--amber:#c77700;--red:#d93025;position:fixed;inset:0;z-index:80;background:rgba(0,0,0,.45);display:grid;place-items:end center;backdrop-filter:blur(6px)}@media(min-width:760px){.mg-back{place-items:center}}
.mg{width:min(860px,100%);max-height:94dvh;overflow:auto;background:var(--card);color:var(--ink);border-radius:26px 26px 0 0;padding:22px 20px calc(20px + env(safe-area-inset-bottom));box-shadow:0 -10px 50px rgba(0,0,0,.3)}@media(min-width:760px){.mg{border-radius:26px}}
.mg-back *{box-sizing:border-box}@media(prefers-color-scheme:dark){.mg-back{--bg:#000;--card:#111113;--ink:#f5f5f7;--mute:#98989d;--line:#232326;--fill:#1c1c1e}}
.mg .dz-btn{width:fit-content;display:inline-flex;align-items:center;gap:8px;min-height:40px;padding:0 18px;border-radius:999px;background:var(--ink);color:var(--bg);font-weight:600;font-size:14px;border:0;cursor:pointer}.mg .dz-btn.ghost{background:transparent;color:var(--ink);border:1px solid var(--line)}.mg .dz-btn:disabled{opacity:.45;cursor:not-allowed}
.mg h2{margin:0;font-size:22px;letter-spacing:-.03em}.mg .sub{color:var(--mute);font-size:14px;margin:4px 0 0}.mg h3{font-size:14px;margin:20px 0 8px;letter-spacing:-.01em}
.mg-scripts{display:grid;gap:8px}.mg-s{display:flex;gap:12px;align-items:center;border:1px solid var(--line);border-radius:14px;padding:12px 14px;cursor:pointer}.mg-s[aria-checked=true]{border-color:var(--green);box-shadow:0 0 0 1px var(--green)}
.mg-s .m{flex:1;min-width:0}.mg-s b{display:block}.mg-s span{color:var(--mute);font-size:13px}.mg-radio{width:20px;height:20px;border-radius:50%;border:2px solid var(--line);flex:none;display:grid;place-items:center}.mg-s[aria-checked=true] .mg-radio{border-color:var(--green)}.mg-s[aria-checked=true] .mg-radio::after{content:"";width:10px;height:10px;border-radius:50%;background:var(--green)}
.mg-tag{font-size:11px;font-weight:600;padding:3px 9px;border-radius:999px;background:var(--fill);color:var(--mute)}.mg-tag.ok{color:var(--green)}
.mg-pages{display:grid;grid-template-columns:repeat(auto-fill,minmax(112px,1fr));gap:10px}.mg-p{position:relative;border:2px solid var(--line);border-radius:12px;overflow:hidden;background:var(--fill);cursor:grab;touch-action:none}.mg-p.out{opacity:.4}.mg-p.over{border-color:var(--green)}
.mg-p img,.mg-ph{display:block;width:100%;aspect-ratio:3/4;object-fit:cover;background:var(--fill)}.mg-no{position:absolute;left:6px;top:6px;background:rgba(0,0,0,.7);color:#fff;font-size:12px;font-weight:700;border-radius:999px;min-width:24px;height:24px;display:grid;place-items:center;padding:0 7px}
.mg-cap{display:flex;justify-content:space-between;align-items:center;gap:4px;padding:5px 7px;font-size:11.5px;color:var(--mute)}.mg-cap button{border:0;background:transparent;color:var(--ink);font-size:14px;cursor:pointer;padding:2px 5px;border-radius:6px}.mg-cap button:disabled{opacity:.25}
.mg input[type=text]{min-height:44px;border-radius:12px;border:1px solid var(--line);background:var(--bg);color:var(--ink);padding:0 12px;font:inherit;width:100%}
.mg-alert{border-radius:14px;padding:11px 14px;font-size:14px;margin-top:8px}.mg-alert.bad{background:color-mix(in srgb,var(--red) 12%,transparent);color:var(--red)}.mg-alert.warn{background:color-mix(in srgb,var(--amber) 14%,transparent);color:var(--amber)}.mg-alert.ok{background:color-mix(in srgb,var(--green) 14%,transparent);color:var(--green)}
.mg-row{display:flex;gap:10px;flex-wrap:wrap;margin-top:18px;align-items:center}.mg-ack{display:flex;gap:10px;align-items:flex-start;font-size:14px;margin-top:10px}
`;

export default function MergeSheet({ examId, scripts: selected, onClose, onDone }: { examId: string; scripts: string[]; onClose: () => void; onDone: () => void }) {
  const [plan, setPlan] = useState<Plan | null>(null); const [err, setErr] = useState(''); const [primary, setPrimary] = useState(''); const [order, setOrder] = useState<Ref[]>([]); const [out, setOut] = useState<Set<string>>(new Set());
  const [identity, setIdentity] = useState(''); const [ack, setAck] = useState(false); const [busy, setBusy] = useState(false); const [done, setDone] = useState<{ mergeId: string; candidateId: string; pages: number } | null>(null); const [drag, setDrag] = useState<string | null>(null); const [over, setOver] = useState<string | null>(null);
  useEffect(() => { let live = true; authFetch(`/api/exams/${encodeURIComponent(examId)}/merge/preview`, { method: 'POST', body: JSON.stringify({ scripts: selected }) }).then(async (r) => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'Could not prepare the merge.'); if (!live) return; const p = j as Plan; setPlan(p); setPrimary(p.suggestedPrimary); setOrder(p.order); setOut(new Set(p.duplicates.map((d) => key(d.duplicate)))); const pr = p.scripts.find((s) => s.submissionId === p.suggestedPrimary); setIdentity(pr ? `${pr.candidateId}${pr.candidateName ? ` ${pr.candidateName}` : ''}` : ''); }).catch((e) => live && setErr((e as Error).message)); return () => { live = false; }; }, [examId, selected]);
  const byId = useMemo(() => new Map((plan?.scripts ?? []).map((s) => [s.submissionId, s])), [plan]);
  const label = (r: Ref) => `${byId.get(r.submissionId)?.candidateId ?? ''} page ${r.page}`;
  const pick = (id: string) => { setPrimary(id); const s = byId.get(id); if (s && !s.placeholder) setIdentity(`${s.candidateId}${s.candidateName ? ` ${s.candidateName}` : ''}`); };
  const move = (i: number, d: number) => setOrder((o) => { const n = [...o]; const j = i + d; if (j < 0 || j >= n.length) return o; [n[i], n[j]] = [n[j], n[i]]; return n; });
  const drop = (target: string) => { if (!drag || drag === target) return; setOrder((o) => { const from = o.findIndex((r) => key(r) === drag), to = o.findIndex((r) => key(r) === target); if (from < 0 || to < 0) return o; const n = [...o]; const [m] = n.splice(from, 1); n.splice(to, 0, m); return n; }); setDrag(null); setOver(null); };
  const included = order.filter((r) => !out.has(key(r))); const real = (plan?.scripts ?? []).filter((s) => !s.placeholder);
  const different = new Set(real.map((s) => s.candidateId.toLowerCase())).size > 1;
  const confirm = useCallback(async () => {
    if (!plan) return; setBusy(true); setErr('');
    try {
      const pr = byId.get(primary); const typed = identity.trim(); const same = pr && typed.toLowerCase() === `${pr.candidateId}${pr.candidateName ? ` ${pr.candidateName}` : ''}`.toLowerCase();
      const body = { primary, scripts: selected, order: included, exclude: order.filter((r) => out.has(key(r))).map((r) => ({ ...r, reason: 'the same sheet scanned twice' })), ...(typed && !same ? { identity: typed } : {}), ...(different ? { acknowledgeDifferentStudents: ack } : {}) };
      const r = await authFetch(`/api/exams/${encodeURIComponent(examId)}/merge`, { method: 'POST', body: JSON.stringify(body) }); const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'The merge did not work. Nothing was changed.'); setDone(j); onDone();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }, [plan, primary, identity, selected, included, order, out, different, ack, byId, examId, onDone]);
  const undo = async () => { if (!done) return; setBusy(true); try { const r = await authFetch(`/api/exams/${encodeURIComponent(examId)}/merge/${encodeURIComponent(done.mergeId)}/undo`, { method: 'POST' }); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Could not undo.'); onDone(); onClose(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };
  const blocked = !plan || plan.blockers.length > 0 || included.length === 0 || (different && !ack);
  return createPortal(
    <div className="mg-back" role="dialog" aria-modal="true" aria-label="Merge scripts" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <style>{CSS}</style>
      <div className="mg">
        {done ? (
          <>
            <h2>Merged</h2><p className="sub">One script for {done.candidateId}, {done.pages} page{done.pages === 1 ? '' : 's'}.</p>
            <div className="mg-alert ok" role="status">All originals are kept. The whole script is now read and marked as one, and you get one total and one marked paper.</div>
            {err && <div className="mg-alert bad" role="alert">{err}</div>}
            <div className="mg-row"><button className="dz-btn" onClick={onClose}>Done</button><button className="dz-btn ghost" disabled={busy} onClick={() => void undo()}>{busy ? 'Undoing…' : 'Undo merge'}</button></div>
          </>
        ) : (
          <>
            <h2>Merge scripts</h2><p className="sub">Combine the pages of one student into a single script. Originals are kept, and you can undo it.</p>
            {err && <div className="mg-alert bad" role="alert">{err}</div>}
            {!plan && !err && <div className="dz-skel" style={{ marginTop: 16 }} />}
            {plan && (
              <>
                {plan.blockers.map((b) => <div key={b} className="mg-alert bad" role="alert">{b}</div>)}
                {plan.warnings.map((w) => <div key={w} className="mg-alert warn">{w}</div>)}
                <h3>Primary record (the student)</h3>
                <div className="mg-scripts" role="radiogroup" aria-label="Primary record">
                  {plan.scripts.map((s) => (
                    <div key={s.submissionId} className="mg-s" role="radio" aria-checked={primary === s.submissionId} tabIndex={0} onClick={() => pick(s.submissionId)} onKeyDown={(e) => (e.key === ' ' || e.key === 'Enter') && pick(s.submissionId)}>
                      <span className="mg-radio" />
                      <div className="m"><b>{s.candidateId}{s.candidateName ? ` · ${s.candidateName}` : ''}</b><span>{s.pages} page{s.pages === 1 ? '' : 's'}{s.placeholder ? ' · made-up label' : ''}{s.marked ? ' · has marks' : ''}</span></div>
                      {!s.placeholder && <span className="mg-tag ok">Has identity</span>}
                    </div>))}
                </div>
                <h3>Registration number or name for the merged script</h3>
                <input type="text" value={identity} onChange={(e) => setIdentity(e.target.value)} aria-label="Registration number or name" placeholder="e.g. 2200000001 Student Name" />
                <h3>Final page order <span style={{ color: 'var(--mute)', fontWeight: 400 }}>· {plan.orderedBy === 'printed page numbers' ? 'by printed page numbers' : 'in the order you selected'} · drag, or use the arrows</span></h3>
                <div className="mg-pages">
                  {order.map((r, i) => { const k = key(r); const skipped = out.has(k); const n = skipped ? '–' : included.findIndex((x) => key(x) === k) + 1; return (
                    <div key={k} className={`mg-p${skipped ? ' out' : ''}${over === k ? ' over' : ''}`} draggable onDragStart={() => setDrag(k)} onDragOver={(e) => { e.preventDefault(); setOver(k); }} onDrop={() => drop(k)} onDragEnd={() => { setDrag(null); setOver(null); }}>
                      <Thumb examId={examId} r={r} label={label(r)} /><span className="mg-no">{n}</span>
                      <div className="mg-cap"><span>{label(r)}</span><span><button aria-label="Move earlier" disabled={i === 0} onClick={() => move(i, -1)}>‹</button><button aria-label="Move later" disabled={i === order.length - 1} onClick={() => move(i, 1)}>›</button></span></div>
                      <div className="mg-cap" style={{ paddingTop: 0 }}><button onClick={() => setOut((o) => { const n2 = new Set(o); if (n2.has(k)) n2.delete(k); else n2.add(k); return n2; })}>{skipped ? 'Include' : 'Leave out'}</button></div>
                    </div>); })}
                </div>
                <p className="sub" style={{ marginTop: 8 }}>{included.length} page{included.length === 1 ? '' : 's'} in the merged script{out.size ? `, ${out.size} left out (kept in the original file)` : ''}.</p>
                {different && <label className="mg-ack"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /><span>These records carry different student identities. I confirm they are the same student.</span></label>}
                <div className="mg-row"><button className="dz-btn" disabled={blocked || busy} onClick={() => void confirm()}>{busy ? 'Merging…' : 'Confirm merge'}</button><button className="dz-btn ghost" onClick={onClose}>Cancel</button></div>
              </>)}
          </>)}
      </div>
    </div>,
    document.body,
  );
}
