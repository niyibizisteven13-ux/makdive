import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { authFetch } from '../utils/authFetch';

/**
 * New exam: details, marking scheme, scripts, then mark. Each step calls the examination API directly; nothing is faked. The scheme is
 * read from the files the lecturer adds (or drafted from the question paper) and must be confirmed before any marking starts.
 */
type Step = 'details' | 'scheme' | 'scripts' | 'mark';
type Scheme = { version: number; status: 'needs_confirmation' | 'confirmed' | 'invalid'; errors: string[]; warnings: string[] } | null;
type Progress = { work: { total: number; finished: number; failed: number; percent: number }; run: { state: string; error: string | null } | null };
const STEPS: Array<[Step, string]> = [['details', 'Exam'], ['scheme', 'Scheme'], ['scripts', 'Scripts'], ['mark', 'Mark']];
const FILES = '.pdf,.png,.jpg,.jpeg,.webp,.heic,.docx,.txt,.zip';

const json = async <T,>(r: Response): Promise<T> => {
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { error?: string }).error || `Something went wrong (${r.status}).`);
  return j as T;
};
const api = (path: string, init?: RequestInit) => authFetch(`/api/exams${path}`, init);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function Mark({ size = 26 }: { size?: number }) { return <svg role="img" aria-label="Makdive" width={size} height={size} viewBox="0 0 64 64" fill="none"><path d="M11 42V12L32 54 53 12v30" stroke="currentColor" strokeWidth="7" strokeLinejoin="miter" /></svg>; }

function Shell({ children }: { children: ReactNode }) {
  return (
    <main className="fixed inset-0 z-50 flex justify-center overflow-y-auto overflow-x-hidden overscroll-contain bg-black px-4 pb-[max(2rem,env(safe-area-inset-bottom))] pt-[max(1.5rem,env(safe-area-inset-top))] text-white antialiased">
      <div className="my-auto w-full max-w-xl py-6">{children}</div>
    </main>
  );
}

function Drop({ label, hint, multiple, files, onFiles, id }: { label: string; hint: string; multiple?: boolean; files: File[]; onFiles: (f: File[]) => void; id: string }) {
  const [over, setOver] = useState(false);
  return (
    <div>
      <label htmlFor={id} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={(e) => { e.preventDefault(); setOver(false); onFiles(multiple ? [...files, ...Array.from(e.dataTransfer.files)] : Array.from(e.dataTransfer.files).slice(0, 1)); }}
        className={`block min-h-[96px] cursor-pointer rounded-2xl border border-dashed p-5 text-center transition ${over ? 'border-white bg-white/10' : 'border-white/20 bg-white/[0.04] hover:bg-white/[0.07]'}`}>
        <span className="block text-[15px] font-medium">{label}</span>
        <span className="mt-1 block text-[13px] text-neutral-400">{files.length ? files.map((f) => f.name).join(', ') : hint}</span>
        <input id={id} type="file" className="sr-only" accept={FILES} multiple={multiple} onChange={(e) => { const f = Array.from(e.target.files ?? []); onFiles(multiple ? [...files, ...f] : f.slice(0, 1)); e.target.value = ''; }} />
      </label>
      {files.length > 0 && <button type="button" onClick={() => onFiles([])} className="mt-2 min-h-[36px] text-[13px] text-neutral-400 underline-offset-2 hover:text-white hover:underline">Clear</button>}
    </div>
  );
}

const BTN = 'inline-flex min-h-[48px] items-center justify-center rounded-full bg-white px-6 text-[15px] font-semibold text-black transition hover:bg-neutral-200 disabled:opacity-40';
const GHOST = 'inline-flex min-h-[48px] items-center justify-center rounded-full border border-white/20 px-6 text-[15px] font-medium text-white transition hover:bg-white/10 disabled:opacity-40';

export default function NewExamPage() {
  const [step, setStep] = useState<Step>('details');
  const [examId, setExamId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [course, setCourse] = useState('');
  const [idKind, setIdKind] = useState('Registration number'); const [idOther, setIdOther] = useState('');
  const [pass, setPass] = useState('50');
  const [scheme, setScheme] = useState<Scheme>(null);
  const [mode, setMode] = useState<'files' | 'draft'>('files');
  const [schemeFiles, setSchemeFiles] = useState<File[]>([]);
  const [paper, setPaper] = useState<File[]>([]);
  const [scripts, setScripts] = useState<File[]>([]);
  const [added, setAdded] = useState<{ accepted: number; rejected: Array<{ fileName?: string; reason?: string; error?: string }> } | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const run = useCallback(async (what: string, fn: () => Promise<void>) => {
    setBusy(what); setError('');
    try { await fn(); } catch (e) { if (alive.current) setError((e as Error).message); } finally { if (alive.current) setBusy(null); }
  }, []);

  const refresh = useCallback(async (id: string) => {
    const j = await json<{ scheme: Scheme; progress: Progress }>(await api(`/${encodeURIComponent(id)}`));
    if (!alive.current) return j;
    setScheme(j.scheme); setProgress(j.progress); return j;
  }, []);

  /** Waits for a background job (reading a scheme, marking) to finish. */
  const waitJob = async (id: string, jobId: string, onTick?: () => void) => {
    for (let i = 0; i < 1200 && alive.current; i++) {
      const j = await json<{ job: { status: string; error?: { message?: string } | string | null }; progress: Progress }>(await api(`/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}`));
      setProgress(j.progress); onTick?.();
      if (j.job.status === 'completed') return;
      if (j.job.status === 'failed' || j.job.status === 'cancelled') throw new Error(typeof j.job.error === 'string' ? j.job.error : j.job.error?.message || 'This did not finish. Try again.');
      await wait(i < 10 ? 1500 : 3000);
    }
  };

  const createExam = () => run('create', async () => {
    const p = Number(pass);
    if (!title.trim()) throw new Error('Give the exam a name.');
    if (!Number.isFinite(p) || p < 0 || p > 100) throw new Error('The pass mark is a percentage from 0 to 100.');
    const j = await json<{ examId: string }>(await api('', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: title.trim(), ...(idKind !== 'Registration number' ? { idLabel: (idKind === 'Other' ? idOther.trim() : idKind) || undefined } : {}), ...(course.trim() ? { course: course.trim() } : {}), passPercent: p }) }));
    setExamId(j.examId); setStep('scheme');
  });

  const readScheme = () => run('scheme', async () => {
    if (!examId) return;
    const form = new FormData();
    if (mode === 'files') { if (!schemeFiles.length) throw new Error('Add the marking scheme.'); schemeFiles.forEach((f) => form.append('scheme', f)); paper.forEach((f) => form.append('questionPaper', f)); }
    else { if (!paper.length) throw new Error('Add the question paper.'); paper.forEach((f) => form.append('questionPaper', f)); }
    const r = await api(`/${encodeURIComponent(examId)}/rubric${mode === 'draft' ? '/draft' : ''}`, { method: 'POST', body: form });
    const j = await json<{ job: { id: string } }>(r);
    await waitJob(examId, j.job.id);
    await refresh(examId);
  });

  const confirmScheme = () => run('confirm', async () => {
    if (!examId) return;
    await json(await api(`/${encodeURIComponent(examId)}/rubric/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }));
    await refresh(examId); setStep('scripts');
  });

  const addScripts = () => run('scripts', async () => {
    if (!examId) return;
    if (!scripts.length) throw new Error('Add the students’ scripts.');
    const form = new FormData(); scripts.forEach((f) => form.append('scripts', f));
    const r = await api(`/${encodeURIComponent(examId)}/submissions`, { method: 'POST', body: form });
    const j = await r.json().catch(() => ({})) as { accepted?: unknown[]; rejected?: Array<{ fileName?: string; reason?: string; error?: string }>; error?: string };
    if (!r.ok && !j.accepted?.length && !j.rejected?.length) throw new Error(j.error || `Something went wrong (${r.status}).`);
    setAdded({ accepted: j.accepted?.length ?? 0, rejected: j.rejected ?? [] }); setScripts([]); await refresh(examId);
  });

  const startMarking = () => run('mark', async () => {
    if (!examId) return;
    const j = await json<{ jobId: string }>(await api(`/${encodeURIComponent(examId)}/mark`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }));
    setStep('mark');
    await waitJob(examId, j.jobId);
    await refresh(examId);
  });

  const stepIndex = STEPS.findIndex(([k]) => k === step);
  const confirmed = scheme?.status === 'confirmed';
  const inputCls = 'w-full min-h-[48px] rounded-2xl border border-white/15 bg-white/[0.05] px-4 text-[16px] text-white placeholder:text-neutral-500 focus:border-white focus:outline-none';

  return (
    <Shell>
      <header className="mb-6 flex items-center gap-3">
        <a href="/dashboard" aria-label="Back to the dashboard" className="-ml-2 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-neutral-300 hover:bg-white/10"><Mark /></a>
        <h1 className="text-[26px] font-semibold tracking-[-0.03em]">New exam</h1>
      </header>
      <ol className="mb-6 flex gap-2" aria-label="Steps">
        {STEPS.map(([k, label], i) => (
          <li key={k} aria-current={k === step ? 'step' : undefined} className={`flex-1 rounded-full px-3 py-2 text-center text-[13px] font-medium ${i < stepIndex ? 'bg-white/15 text-white' : i === stepIndex ? 'bg-white text-black' : 'bg-white/[0.05] text-neutral-500'}`}>{label}</li>
        ))}
      </ol>
      {error && <div role="alert" className="mb-4 rounded-2xl border border-red-400/30 bg-red-500/10 px-4 py-3 text-[14px] text-red-200">{error}</div>}

      <section className="rounded-3xl border border-white/10 bg-white/[0.055] p-5 backdrop-blur-xl">
        {step === 'details' && (
          <div className="space-y-4">
            <div><label htmlFor="t" className="mb-1 block text-[13px] text-neutral-400">Name</label><input id="t" className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Microeconomics final, Group A" maxLength={200} autoFocus /></div>
            <div><label htmlFor="c" className="mb-1 block text-[13px] text-neutral-400">Course (optional)</label><input id="c" className={inputCls} value={course} onChange={(e) => setCourse(e.target.value)} placeholder="ECON 201" maxLength={100} /></div>
            <div><label htmlFor="idk" className="mb-1 block text-[13px] text-neutral-400">Students are identified by</label>
              <select id="idk" className={inputCls} value={idKind} onChange={(e) => setIdKind(e.target.value)}>{['Registration number', 'Student number', 'National ID', 'Index number', 'Other'].map((o) => <option key={o} value={o}>{o}</option>)}</select>
              {idKind === 'Other' && <input aria-label="Identifier name" className={`${inputCls} mt-2`} value={idOther} onChange={(e) => setIdOther(e.target.value)} placeholder="What do your class lists call it?" maxLength={40} />}</div>
            <div><label htmlFor="p" className="mb-1 block text-[13px] text-neutral-400">Pass mark (%)</label><input id="p" className={inputCls} inputMode="numeric" value={pass} onChange={(e) => setPass(e.target.value.replace(/[^\d.]/g, ''))} /></div>
            <button className={`${BTN} w-full`} disabled={!!busy} onClick={createExam}>{busy === 'create' ? 'Creating…' : 'Continue'}</button>
          </div>
        )}

        {step === 'scheme' && (
          <div className="space-y-4">
            {!confirmed && scheme?.status !== 'needs_confirmation' && (
              <>
                <div className="flex gap-2" role="tablist" aria-label="Marking scheme">
                  {([['files', 'I have a scheme'], ['draft', 'Write one from the questions']] as const).map(([k, l]) => (
                    <button key={k} role="tab" aria-selected={mode === k} onClick={() => setMode(k)} className={`min-h-[44px] flex-1 rounded-full px-3 text-[14px] font-medium ${mode === k ? 'bg-white text-black' : 'bg-white/[0.07] text-neutral-300 hover:bg-white/10'}`}>{l}</button>
                  ))}
                </div>
                {mode === 'files' && <Drop id="scheme" label="Marking scheme" hint="PDF, photo or document. Up to 5 files." multiple files={schemeFiles} onFiles={setSchemeFiles} />}
                <Drop id="paper" label="Question paper" hint={mode === 'draft' ? 'Required: the scheme is written from it.' : 'Optional. Helps match answers to questions.'} files={paper} onFiles={setPaper} />
                {mode === 'draft' && <p className="text-[13px] text-neutral-400">A drafted scheme is only a starting point. You read it and confirm it before anything is marked.</p>}
                <button className={`${BTN} w-full`} disabled={!!busy} onClick={readScheme}>{busy === 'scheme' ? 'Reading…' : mode === 'draft' ? 'Draft the scheme' : 'Read the scheme'}</button>
              </>
            )}
            {scheme && scheme.status !== 'confirmed' && (
              <div>
                <p className="text-[15px] font-medium">{scheme.status === 'invalid' ? 'The scheme has problems' : 'Check the scheme, then confirm it'}</p>
                {scheme.errors.length > 0 && <ul className="mt-2 list-disc space-y-1 pl-5 text-[14px] text-red-200">{scheme.errors.map((x, i) => <li key={i}>{x}</li>)}</ul>}
                {scheme.warnings.length > 0 && <ul className="mt-2 list-disc space-y-1 pl-5 text-[14px] text-amber-200">{scheme.warnings.map((x, i) => <li key={i}>{x}</li>)}</ul>}
                {scheme.status === 'needs_confirmation' && <p className="mt-2 text-[13px] text-neutral-400">You can read and edit the full scheme on the exam page after you finish. Confirm only when it matches your paper.</p>}
                <div className="mt-4 flex flex-wrap gap-2">
                  {scheme.status === 'needs_confirmation' && <button className={BTN} disabled={!!busy} onClick={confirmScheme}>{busy === 'confirm' ? 'Confirming…' : 'Confirm the scheme'}</button>}
                  <button className={GHOST} disabled={!!busy} onClick={() => { setScheme(null); setSchemeFiles([]); }}>Start the scheme again</button>
                </div>
              </div>
            )}
            {confirmed && <button className={`${BTN} w-full`} onClick={() => setStep('scripts')}>Continue</button>}
          </div>
        )}

        {step === 'scripts' && (
          <div className="space-y-4">
            <Drop id="scripts" label="Students’ scripts" hint="PDFs or photos. One file per student, or a ZIP of them." multiple files={scripts} onFiles={setScripts} />
            <p className="text-[13px] text-neutral-400">Name each file with the registration number, for example <span className="text-neutral-200">REG037.pdf</span>. Names stay out of the marking.</p>
            <button className={`${BTN} w-full`} disabled={!!busy || !scripts.length} onClick={addScripts}>{busy === 'scripts' ? 'Uploading…' : 'Add scripts'}</button>
            {added && (
              <div className="rounded-2xl bg-white/[0.05] p-4 text-[14px]">
                <p><span className="font-semibold">{added.accepted}</span> added.{added.rejected.length > 0 && <> <span className="font-semibold text-amber-200">{added.rejected.length}</span> could not be used.</>}</p>
                {added.rejected.length > 0 && <ul className="mt-2 list-disc space-y-1 pl-5 text-neutral-300">{added.rejected.slice(0, 6).map((r, i) => <li key={i}>{r.fileName ?? 'A file'}: {r.reason ?? r.error ?? 'not readable'}</li>)}</ul>}
              </div>
            )}
            {(progress?.work.total ?? 0) > 0 && <button className={`${BTN} w-full`} disabled={!!busy} onClick={startMarking}>{busy === 'mark' ? 'Starting…' : `Mark ${progress!.work.total} ${progress!.work.total === 1 ? 'script' : 'scripts'}`}</button>}
          </div>
        )}

        {step === 'mark' && (
          <div className="space-y-4">
            <p className="text-[15px] font-medium">{progress?.run?.state === 'completed' || progress?.run?.state === 'completed_with_warnings' ? 'Marking finished' : progress?.run?.state === 'failed' ? 'Marking stopped' : 'Marking…'}</p>
            <div className="h-2 overflow-hidden rounded-full bg-white/10" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress?.work.percent ?? 0}><div className="h-full rounded-full bg-white transition-all" style={{ width: `${progress?.work.percent ?? 0}%` }} /></div>
            <p className="text-[14px] text-neutral-400">{progress ? `${progress.work.finished} of ${progress.work.total} scripts done${progress.work.failed ? `, ${progress.work.failed} failed` : ''}` : ''}</p>
            {progress?.run?.error && <p className="text-[14px] text-red-200">{progress.run.error}</p>}
            <p className="text-[13px] text-neutral-400">You can leave this page. Marking carries on, and the marks wait for your review.</p>
            <a className={`${BTN} w-full`} href={examId ? `/exams/${examId}/review` : '/exams'}>Review the marks</a>
          </div>
        )}
      </section>
    </Shell>
  );
}
