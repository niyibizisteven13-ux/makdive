import sharp from 'sharp';
import { singleFlight, withRetry, logPaper, newRequestId } from '../reliability.js';
import { imagesToPdf } from '../exams/inputs.js';
import { renderPdfPages } from '../ai/files/pdfPages.js';
import { createHash } from 'node:crypto';
import { marksCsv, marksWorkbook, fillClassList, type SheetRow, type SheetMeta } from './sheets.js';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { OwnedRecord, OwnedRecordStore } from '../storage/ownedRecordStore.js';
import type { FileStore } from '../ai/files/FileStore.js';
import type { ExamRecord, CandidateResult } from '../exams/types.js';
import type { CandidateSummary } from '../exams/results.js';

/**
 * Student examination records. When a lecturer approves (releases) marks, Makdive saves, per student: the marks per question, total,
 * grade, and a copy of the original paper and of the paper marked in pen. These outlive the exam itself (which is cleared after 30
 * days), so a student's page keeps their whole history. Everything is owner-scoped and can be deleted by the lecturer.
 */
export interface RecordQuestion { number: string; marks: number | null; maxMarks: number }
export interface RecordEntry {
  entryId: string; examId: string; submissionId: string; examTitle: string; course: string | null; examDate: string;
  /** What the lecturer's school calls the identifier (registration number, student number...). */
  idLabel?: string;
  /** When the paper reached Makdive. */
  uploadedAt: string;
  /** When the lecturer released the marks ('' until then). */
  releasedAt: string;
  /**
   * Where the paper stands, as three separate facts:
   * status: 'received' (original saved, not marked yet) or 'marked' (the AI has marked it and the marked copy is being or was made);
   * approval: 'pending' until the lecturer has confirmed or corrected every mark, then 'approved';
   * published: true only once the lecturer has released the result. A marked copy exists long before any of this.
   */
  status: 'received' | 'marked'; approval: 'pending' | 'approved'; published: boolean;
  total: number; maxTotal: number; percent: number; grade: string; passed: boolean | null; passPercent: number;
  questions: RecordQuestion[];
  /** 'scan' when Makdive holds the paper, 'chat' when it was marked in an AI chat from photos Makdive never received. */
  source: 'scan' | 'chat';
  /** The result version this entry was saved from (changes when a mark changes and is released again). */
  stamp: string;
  files: { originalId?: string; originalFileId?: string; originalName?: string; originalMime?: string; markedId?: string; markedStamp?: string; reportId?: string; reportStamp?: string };
}
export interface StudentRecord extends OwnedRecord { registrationNumber: string; name?: string | null; entries: RecordEntry[] }

export interface RecordsDeps {
  store: OwnedRecordStore<StudentRecord>;
  /** A file store that keeps files for years (the records' own). */
  files: FileStore;
  exams: OwnedRecordStore<ExamRecord>;
  readExamFile: (userId: string, fileId: string) => Promise<{ data: Buffer; mime: string; name: string }>;
  summaries: (e: ExamRecord) => { list: CandidateSummary[] };
  isReleased: (r: CandidateResult | undefined) => boolean;
  retentionMs: number;
  /** The lecturer's profile, for sheet headings. Optional. */
  profile?: (userId: string) => Promise<{ name?: string | null; institution?: string | null } | null>;
}

export class RecordsError extends Error { constructor(public code: string, message: string, public status = 400) { super(message); } }

export const normalizeReg = (raw: string) => raw.trim().toUpperCase().replace(/\s+/g, '');

/** The grade for a percentage. A to C are fixed bands; D starts at the exam's pass mark (never above 60); below it is F. */
export function gradeFor(percent: number, passPercent: number): string {
  if (percent >= 80) return 'A';
  if (percent >= 70) return 'B';
  if (percent >= 60) return 'C';
  return percent >= Math.min(passPercent, 60) ? 'D' : 'F';
}

/** One record per account and registration number, found without a search (the id is a hash). */
export function recordId(userId: string, reg: string): string {
  const h = createHash('sha256').update(`${userId}\u0000${normalizeReg(reg)}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Helvetica can only draw Latin-1: anything else would stop the PDF, so it is shown as a question mark. */
const latin = (s: string) => String(s ?? '').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '?');

/** The picture sizes offered: small phone, phone at high density or tablet, laptop, and zoomed in. */
export const PAGE_WIDTHS = [640, 1100, 1800, 2600];

export function createRecords(deps: RecordsDeps) {
  const queues = new Map<string, Promise<unknown>>();
  /** One save at a time per account, so two approvals at once cannot overwrite each other's records. */
  const serial = <T>(userId: string, f: () => Promise<T>): Promise<T> => {
    const run = (queues.get(userId) ?? Promise.resolve()).catch(() => undefined).then(f);
    queues.set(userId, run); run.finally(() => { if (queues.get(userId) === run) queues.delete(userId); }).catch(() => undefined);
    return run;
  };
  const ttl = deps.retentionMs;

  async function getRecord(userId: string, reg: string): Promise<StudentRecord | null> {
    return deps.store.get(recordId(userId, reg), userId);
  }

  async function putFile(userId: string, name: string, mime: string, data: Buffer) {
    const kind = mime === 'application/pdf' ? 'pdf' : mime.startsWith('image/') ? 'image' : 'document';
    return deps.files.put({ userId, name: name.slice(0, 160), mime, kind, data, ttlMs: ttl });
  }
  const dropFile = (userId: string, id?: string) => (id ? deps.files.delete(id, userId).catch(() => undefined) : Promise.resolve());

  /**
   * Saves (or refreshes) the records of every student whose marks in this exam are released. Safe to run again: unchanged entries and
   * files are kept, a changed mark replaces the old entry and its marked paper. Returns how many entries were saved or updated.
   */
  function syncExam(userId: string, examId: string): Promise<{ saved: number; withMarkedPaper: number }> {
    return serial(userId, async () => {
      const exam = await deps.exams.get(examId, userId);
      if (!exam) throw new RecordsError('NOT_FOUND', 'No such examination.', 404);
      const { list } = deps.summaries(exam);
      // The newest finished export (by its own date, whatever order they are stored in): earlier ones are drafts.
      const set = [...exam.artifacts].filter((a) => a.status === 'ready').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
      let saved = 0, withMarked = 0;
      const byId = new Map(list.map((x) => [x.submissionId, x]));
      const total = (() => { const sv = [...exam.schemes].reverse().find((x) => x.status === 'confirmed' && x.scheme); return sv?.scheme?.totalMarks ?? 0; })();
      for (const sub of exam.submissions) {
        if (sub.state === 'failed' && !sub.fileId) continue;
        const res = exam.results[sub.id];
        const s = byId.get(sub.id);
        const reg = normalizeReg(sub.candidateId); if (!reg) continue;
        const rec = (await getRecord(userId, reg)) ?? null;
        const entries = rec?.entries ? [...rec.entries] : [];
        const key = `${exam.id}:${sub.id}`;
        const at = entries.findIndex((e) => e.entryId === key);
        const prev = at >= 0 ? entries[at] : undefined;
        const files: RecordEntry['files'] = { ...(prev?.files ?? {}) };
        const stamp = res?.updatedAt ?? 'received';

        // The paper as attached: copied into the records' own long-term storage the first time Makdive sees it, and never replaced by
        // anything else. Photos taken in a chat were never sent to Makdive, so those entries hold marks only.
        if (!sub.fromChat && (!files.originalId || files.originalFileId !== sub.fileId)) {
          try {
            // The student's own paper is what they handed in. A photo scanned by SmartScan is filed as the untouched photo (or the PDF as sent), never the enhanced copy made from it.
            const f = await (async () => {
              const pages = sub.scan?.pages ?? []; const ids = [...new Set(pages.map((p) => p.originalFileId))];
              if (pages.length && ids.length === 1) { const o = await deps.readExamFile(userId, ids[0]); return { ...o, name: o.mime === 'application/pdf' ? `${sub.candidateId}.pdf` : o.name }; }
              if (pages.length && ids.length === pages.length) { const imgs = await Promise.all(ids.map(async (id) => (await deps.readExamFile(userId, id)).data)); return { data: await imagesToPdf(imgs, { correct: false }), mime: 'application/pdf', name: `${sub.candidateId}-original-photos.pdf` }; }
              return deps.readExamFile(userId, sub.fileId);
            })();
            const meta = await putFile(userId, f.name?.includes('.') ? f.name : (sub.fileName || f.name), f.mime, f.data);
            await dropFile(userId, files.originalId);
            Object.assign(files, { originalId: meta.id, originalFileId: sub.fileId, originalName: meta.name, originalMime: meta.mime });
          } catch { /* the upload may already have expired: keep what we had */ }
        }
        // The AI-marked paper: its own file beside the original, drawn from the stored scan. It is replaced only by a newer marked copy.
        const markedId = set?.candidatePdfs[sub.id]; const markedStamp = set?.candidatePdfStamps[sub.id];
        // The marks were taken off this script (for example it was merged with other pages and is waiting to be marked again): its old marked copy no longer describes it.
        if (!res && files.markedId) { await dropFile(userId, files.markedId); delete files.markedId; delete files.markedStamp; }
        if (markedId && markedStamp && files.markedStamp !== markedStamp) {
          try {
            const f = await deps.readExamFile(userId, markedId);
            const meta = await putFile(userId, `${reg}-marked.pdf`, 'application/pdf', f.data);
            await dropFile(userId, files.markedId);
            Object.assign(files, { markedId: meta.id, markedStamp });
          } catch { /* the export may not be ready yet: a later sync adds it */ }
        }
        // The student's marking report, filed beside the marked paper; replaced only by a newer one, dropped if the marks were taken off.
        const reportId = set?.candidateReports?.[sub.id]; const reportStamp = set?.candidateReportStamps?.[sub.id];
        if (!res && files.reportId) { await dropFile(userId, files.reportId); delete files.reportId; delete files.reportStamp; }
        else if (reportId && reportStamp && files.reportStamp !== reportStamp) {
          try { const f = await deps.readExamFile(userId, reportId); const meta = await putFile(userId, `${reg}-report.pdf`, 'application/pdf', f.data); await dropFile(userId, files.reportId); Object.assign(files, { reportId: meta.id, reportStamp }); } catch { /* a later sync adds it */ }
        }
        if (files.markedId) withMarked++;

        const marked = !!res && !!s;
        const approved = !!res && res.questions.length > 0 && res.questions.every((q) => !!q.confirmed || !!q.override);
        const published = deps.isReleased(res);
        const entry: RecordEntry = {
          entryId: key, examId: exam.id, submissionId: sub.id, examTitle: exam.title, course: exam.course ?? null, idLabel: exam.idLabel ?? 'Registration number',
          examDate: exam.createdAt, uploadedAt: prev?.uploadedAt ?? sub.uploadedAt ?? new Date().toISOString(), releasedAt: published ? res!.released!.at : '',
          status: marked ? 'marked' : 'received', approval: approved || published ? 'approved' : 'pending', published,
          total: s?.total ?? 0, maxTotal: s?.maxTotal ?? total, percent: s ? Math.round(s.percent * 10) / 10 : 0,
          grade: s ? gradeFor(s.percent, exam.passPercent) : '-', passed: s?.passed ?? null, passPercent: exam.passPercent,
          questions: (s?.questions ?? []).map((q) => ({ number: q.number, marks: q.marks, maxMarks: q.maxMarks })),
          source: sub.fromChat ? 'chat' : 'scan', stamp, files,
        };
        const changed = !prev || JSON.stringify({ ...prev, files: 0 }) !== JSON.stringify({ ...entry, files: 0 }) || JSON.stringify(prev.files) !== JSON.stringify(files);
        if (!changed) continue;
        if (at >= 0) entries[at] = entry; else entries.push(entry);
        entries.sort((a, b) => (b.releasedAt || b.uploadedAt).localeCompare(a.releasedAt || a.uploadedAt));
        const name = rec?.name || sub.candidateName || null;
        await deps.store.put(recordId(userId, reg), userId, { registrationNumber: reg, name, entries });
        saved++;
      }
      // A paper that was given a new identity (for example "C001" became a name, or a number was added) must not stay under its old id.
      const current = new Map(exam.submissions.map((s) => [s.id, normalizeReg(s.candidateId)]));
      // Scripts merged into another script keep no record of their own: their pages live in the merged script's record (and the originals in the merge record).
      const mergedAway = new Set((exam.merges ?? []).filter((m) => !m.undoneAt).flatMap((m) => m.removed.map((s) => s.id)));
      for (const r of await deps.store.list(userId, 5000)) {
        const stale = r.entries.filter((e) => e.examId === exam.id && (mergedAway.has(e.submissionId) || (current.has(e.submissionId) && current.get(e.submissionId) !== normalizeReg(r.registrationNumber))));
        if (!stale.length) continue;
        for (const e of stale) await removeEntryFiles(userId, e);
        const keep = r.entries.filter((e) => !stale.includes(e));
        if (keep.length) await deps.store.put(recordId(userId, r.registrationNumber), userId, { registrationNumber: r.registrationNumber, name: r.name, entries: keep }); else await deps.store.delete(recordId(userId, r.registrationNumber), userId);
        saved++;
      }
      return { saved, withMarkedPaper: withMarked };
    });
  }

  async function search(userId: string, q: string) {
    const needle = q.trim().toLowerCase();
    const all = await deps.store.list(userId, 5000);
    const rows = all.filter((r) => !needle || r.registrationNumber.toLowerCase().includes(needle) || (r.name ?? '').toLowerCase().includes(needle))
      .map((r) => { const last = r.entries[0]; return { registrationNumber: r.registrationNumber, name: r.name ?? null, exams: r.entries.length, lastExam: last?.examTitle ?? null, lastPercent: last?.percent ?? null, lastGrade: last?.grade ?? null, updatedAt: r.updatedAt }; });
    // An exact registration number first, then those that start with it, then the rest.
    const rank = (reg: string) => (reg.toLowerCase() === needle ? 0 : reg.toLowerCase().startsWith(needle) ? 1 : 2);
    return rows.sort((a, b) => rank(a.registrationNumber) - rank(b.registrationNumber) || a.registrationNumber.localeCompare(b.registrationNumber)).slice(0, 200);
  }

  async function student(userId: string, reg: string) {
    const r = await getRecord(userId, reg);
    if (!r) throw new RecordsError('NOT_FOUND', 'No record for this registration number.', 404);
    const entries = r.entries.map(({ files, ...e }) => ({ ...e, hasOriginal: !!files.originalId, hasMarked: !!files.markedId, hasReport: !!files.reportId, markedStamp: files.markedStamp ?? null, originalMime: files.originalMime ?? null }));
    const avg = entries.length ? Math.round((entries.reduce((a, e) => a + e.percent, 0) / entries.length) * 10) / 10 : null;
    return { registrationNumber: r.registrationNumber, name: r.name ?? null, average: avg, entries };
  }

  /** The newest papers across all students, for the dashboard. Registration numbers only. */
  async function recent(userId: string, limit = 8) {
    const all = await deps.store.list(userId, 5000);
    const rows = all.flatMap((r) => r.entries.map((e) => ({ registrationNumber: r.registrationNumber, name: r.name ?? null, entryId: e.entryId, examId: e.examId, examTitle: e.examTitle, course: e.course, uploadedAt: e.uploadedAt, status: e.status, approval: e.approval, published: e.published, total: e.total, maxTotal: e.maxTotal, percent: e.percent, grade: e.grade, hasOriginal: !!e.files.originalId, hasMarked: !!e.files.markedId })));
    return rows.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt)).slice(0, Math.max(1, Math.min(30, limit)));
  }

  async function setName(userId: string, reg: string, name: string | null) {
    return serial(userId, async () => {
      const r = await getRecord(userId, reg); if (!r) throw new RecordsError('NOT_FOUND', 'No record for this registration number.', 404);
      const clean = name?.trim().slice(0, 120) || null;
      await deps.store.put(r.id, userId, { registrationNumber: r.registrationNumber, name: clean, entries: r.entries });
      return { registrationNumber: r.registrationNumber, name: clean };
    });
  }

  /** The stored paper (original or marked) of one entry, for viewing or download. */
  async function paper(userId: string, reg: string, entryId: string, which: 'original' | 'marked' | 'report') {
    const r = await getRecord(userId, reg);
    const e = r?.entries.find((x) => x.entryId === entryId);
    const id = which === 'original' ? e?.files.originalId : which === 'report' ? e?.files.reportId : e?.files.markedId;
    if (!r || !e || !id) throw new RecordsError('NOT_FOUND', which === 'original' ? 'The original paper was not stored (marked in a chat from photos).' : which === 'report' ? 'The marking report is not ready yet.' : 'The marked paper is not ready yet.', 404);
    // A read that fails for a passing reason (busy disk, network storage) is tried again; a file that is simply not there is not.
    const f = await withRetry(() => deps.files.read(id, userId), { tries: 3, baseMs: 120 }).then((r) => r.value).catch((err: { code?: string; message?: string }) => { if (/ENOENT|not found|expired|no such/i.test(`${err?.code} ${err?.message}`)) return null; throw err; });
    if (!f) throw new RecordsError('NOT_FOUND', 'This file is no longer available.', 404);
    const safe = `${r.registrationNumber}-${e.examTitle}-${which}`.replace(/[^\w.\-]+/g, '_').slice(0, 100);
    return { data: f.data, mime: f.meta.mime, filename: `${safe}.${f.meta.mime === 'application/pdf' ? 'pdf' : (f.meta.mime.split('/')[1] || 'bin')}` };
  }

  /** The stored paper as page pictures, so any phone or laptop can show it (embedded PDFs often do not show on phones). */
  const pageCache = new Map<string, Buffer>(); const flights = new Map<string, Promise<{ data: Buffer; count: number | undefined }>>(); const counts = new Map<string, number>();
  /**
   * `width` picks a size that suits the screen (a phone is sent a small picture, a zoomed laptop a large one) and `enhance` cleans a scan up for
   * reading: paper is brought to white, faint pencil is lifted and edges are sharpened. The student's own writing and the lecturer's marks are
   * never redrawn, only made clearer.
   */
  async function pageImage(userId: string, reg: string, entryId: string, which: 'original' | 'marked', page: number, opts: { width?: number; enhance?: boolean } = {}) {
    const f = await paper(userId, reg, entryId, which);
    const width = PAGE_WIDTHS.includes(opts.width ?? 0) ? opts.width! : 1800; const enhance = !!opts.enhance;
    const key = `${userId}:${reg}:${entryId}:${which}:${page}:${f.data.length}:${width}:${enhance ? 'e' : 'p'}`;
    const hit = pageCache.get(key); if (hit) return { data: hit, count: undefined as number | undefined };
    // Two windows (or a retry) asking for the same page while it is being drawn share one drawing.
    return singleFlight(flights, key, async () => {
    let jpg: Buffer; let count = 1;
    if (f.mime === 'application/pdf') {
      const r = await renderPdfPages(f.data, { pages: [page], maxPages: 1, maxSide: width, scale: width > 1800 ? 3 : 2 });
      count = r.total; if (!r.pages[0]) throw new RecordsError('NOT_FOUND', `Page ${page} does not exist.`, 404); jpg = r.pages[0];
    } else {
      if (page !== 1) throw new RecordsError('NOT_FOUND', `Page ${page} does not exist.`, 404);
      jpg = await sharp(f.data, { limitInputPixels: 80_000_000 }).rotate().flatten({ background: '#ffffff' }).resize({ width, height: width, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
    }
    if (enhance) jpg = await sharp(jpg).normalise({ lower: 1, upper: 99 }).sharpen({ sigma: width <= 800 ? 0.5 : 0.8, m1: 0.6, m2: 1.5 }).jpeg({ quality: width <= 800 ? 80 : 86, mozjpeg: true }).toBuffer();
    pageCache.set(key, jpg); if (pageCache.size > 60) pageCache.delete(pageCache.keys().next().value!);
    return { data: jpg, count };
    });
  }
  async function pageCountOf(userId: string, reg: string, entryId: string, which: 'original' | 'marked') {
    // The page count comes from the PDF's own page list: no page is drawn (drawing a scan just to count pages was slow on first use and made the viewer time out).
    // A stored file never changes, so the count is remembered by its id and the file is not even read again.
    const r0 = await getRecord(userId, reg); const e0 = r0?.entries.find((x) => x.entryId === entryId); const fid = which === 'original' ? e0?.files.originalId : e0?.files.markedId; const ck = fid ? `${userId}:${fid}` : '';
    if (ck && counts.has(ck)) return counts.get(ck)!;
    const f = await paper(userId, reg, entryId, which);
    const n = f.mime !== 'application/pdf' ? 1 : (await PDFDocument.load(f.data, { updateMetadata: false, throwOnInvalidObject: false })).getPageCount();
    if (ck) { counts.set(ck, n); if (counts.size > 500) counts.delete(counts.keys().next().value!); }
    return n;
  }

  async function removeEntryFiles(userId: string, e: RecordEntry) { await dropFile(userId, e.files.originalId); await dropFile(userId, e.files.markedId); }

  async function deleteStudent(userId: string, reg: string) {
    return serial(userId, async () => {
      const r = await getRecord(userId, reg); if (!r) return false;
      for (const e of r.entries) await removeEntryFiles(userId, e);
      return deps.store.delete(r.id, userId);
    });
  }
  async function deleteEntry(userId: string, reg: string, entryId: string) {
    return serial(userId, async () => {
      const r = await getRecord(userId, reg); const e = r?.entries.find((x) => x.entryId === entryId); if (!r || !e) return false;
      await removeEntryFiles(userId, e);
      const rest = r.entries.filter((x) => x.entryId !== entryId);
      if (!rest.length) return deps.store.delete(r.id, userId);
      await deps.store.put(r.id, userId, { registrationNumber: r.registrationNumber, name: r.name ?? null, entries: rest }); return true;
    });
  }

  /** Exams that have records, for the class export. */
  async function examsWithRecords(userId: string) {
    const all = await deps.store.list(userId, 5000); const by = new Map<string, { examId: string; title: string; course: string | null; date: string; students: number }>();
    for (const r of all) for (const e of r.entries) { const x = by.get(e.examId) ?? { examId: e.examId, title: e.examTitle, course: e.course, date: e.examDate, students: 0 }; x.students++; by.set(e.examId, x); }
    return [...by.values()].sort((a, b) => b.date.localeCompare(a.date));
  }

  /** Every student's entry for one exam (their record's name and number with the entry). Used for sharing results, where the owner is known. */
  async function forExam(userId: string, examId: string) {
    const all = await deps.store.list(userId, 5000); const out: Array<{ registrationNumber: string; name: string | null; entry: RecordEntry }> = [];
    for (const r of all) { const entry = r.entries.find((x) => x.examId === examId); if (entry) out.push({ registrationNumber: r.registrationNumber, name: r.name ?? null, entry }); }
    return out;
  }
  async function idLabelOf(userId: string, examId: string) { return (await forExam(userId, examId))[0]?.entry.idLabel ?? null; }

  // ── Marks sheets ───────────────────────────────────────────────────────────
  async function sheetData(userId: string, examId: string): Promise<{ rows: SheetRow[]; meta: SheetMeta }> {
    const all = await deps.store.list(userId, 5000); let first: RecordEntry | null = null; const rows: SheetRow[] = [];
    for (const r of all) { const e = r.entries.find((x) => x.examId === examId); if (!e) continue; first ??= e;
      const marked = e.status === 'marked';
      rows.push({ id: r.registrationNumber, name: r.name ?? null, marks: marked ? e.total : null, maxMarks: e.maxTotal, percent: marked ? e.percent : null, grade: marked ? e.grade : '', passed: marked ? e.passed : null,
        status: e.published ? 'Released' : !marked ? 'Not marked yet' : e.approval === 'approved' ? 'Approved' : 'Provisional' }); }
    if (!first) throw new RecordsError('NOT_FOUND', 'No papers for this exam yet.', 404);
    rows.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    const prof = await deps.profile?.(userId).catch(() => null);
    return { rows, meta: { examTitle: first.examTitle, course: first.course, idLabel: first.idLabel ?? 'Registration number', date: first.examDate, lecturer: prof?.name ?? null, institution: prof?.institution ?? null } };
  }
  async function marksSheet(userId: string, examId: string, format: 'xlsx' | 'csv', names: boolean) {
    const { rows, meta } = await sheetData(userId, examId); const stem = `${meta.examTitle}-marks`.replace(/[^\w.\- ]+/g, '_').slice(0, 80);
    if (format === 'csv') return { data: Buffer.from(marksCsv(rows, meta, { names }), 'utf8'), mime: 'text/csv; charset=utf-8', filename: `${stem}.csv` };
    return { data: await marksWorkbook(rows, meta, { names }), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: `${stem}.xlsx` };
  }
  async function fillSheet(userId: string, examId: string, file: Buffer, filename: string, marksHeader?: string) {
    const { rows } = await sheetData(userId, examId);
    try { return await fillClassList(file, filename, rows, { marksHeader }); }
    catch (e) { const code = (e as { code?: string }).code; if (code) throw new RecordsError(code, (e as Error).message, 422); throw new RecordsError('UNREADABLE_SHEET', 'That file could not be read. Upload an Excel (.xlsx) or CSV class list.', 422); }
  }

  // ── PDFs ────────────────────────────────────────────────────────────────
  async function fonts(doc: PDFDocument) { return { f: await doc.embedFont(StandardFonts.Helvetica), b: await doc.embedFont(StandardFonts.HelveticaBold) }; }
  const text = (p: PDFPage, s: string, x: number, y: number, size: number, font: PDFFont, color = rgb(0.1, 0.1, 0.12)) => p.drawText(latin(s), { x, y, size, font, color });
  const fit = (str: string, font: PDFFont, size: number, width: number) => { let t = latin(str); if (font.widthOfTextAtSize(t, size) <= width) return t; while (t.length > 1 && font.widthOfTextAtSize(`${t}...`, size) > width) t = t.slice(0, -1); return `${t}...`; };

  /** A student's results as one PDF: who, and every exam with its marks per question, total and grade. */
  async function studentPdf(userId: string, reg: string): Promise<Buffer> {
    const r = await getRecord(userId, reg); if (!r) throw new RecordsError('NOT_FOUND', 'No record for this registration number.', 404);
    const doc = await PDFDocument.create(); const { f, b } = await fonts(doc);
    doc.setTitle(`Results ${r.registrationNumber}`); doc.setProducer('Makdive'); doc.setCreator('Makdive');
    let page = doc.addPage([595, 842]); let y = 790; const M = 48;
    const need = (h: number) => { if (y - h < 56) { page = doc.addPage([595, 842]); y = 790; } };
    text(page, 'makdive', M, y, 13, b); text(page, 'Examination results', M, y - 34, 22, b); y -= 62;
    text(page, `Registration number: ${r.registrationNumber}`, M, y, 12, f); y -= 17;
    if (r.name) { text(page, `Name: ${r.name}`, M, y, 12, f); y -= 17; }
    text(page, `Exams: ${r.entries.length}`, M, y, 12, f); y -= 30;
    for (const e of r.entries) {
      need(60 + e.questions.length * 15);
      page.drawRectangle({ x: M, y: y - 6, width: 595 - M * 2, height: 1, color: rgb(0.85, 0.85, 0.87) }); y -= 22;
      text(page, fit(`${e.course ? e.course + ' \u00B7 ' : ''}${e.examTitle}`, b, 13, 400), M, y, 13, b);
      text(page, e.status === 'received' ? 'Not marked yet' : `${e.total}/${e.maxTotal}  ${e.percent}%  Grade ${e.grade}${e.passed === false ? '  (below pass mark)' : ''}`, 595 - M - 190, y, 11, b); y -= 16;
      text(page, e.published ? `Marks released ${e.releasedAt.slice(0, 10)}` : e.status === 'received' ? 'Received. Not marked yet.' : e.approval === 'approved' ? 'Approved by the lecturer. Not released.' : 'Marked by AI. Waiting for the lecturer to approve. Provisional.', M, y, 9.5, f, rgb(0.42, 0.42, 0.45)); y -= 18;
      for (const q of e.questions) { text(page, `Question ${q.number}`, M + 8, y, 10.5, f); text(page, `${q.marks ?? '-'} / ${q.maxMarks}`, M + 200, y, 10.5, f); y -= 15; }
      y -= 10;
    }
    return Buffer.from(await doc.save());
  }

  /** Every released paper of one exam, marked in pen, in registration-number order, behind a cover and a results table. */
  async function classPdf(userId: string, examId: string): Promise<Buffer> {
    const all = await deps.store.list(userId, 5000);
    const rows = all.map((r) => ({ r, e: r.entries.find((x) => x.examId === examId) })).filter((x): x is { r: StudentRecord; e: RecordEntry } => !!x.e && x.e.status === 'marked')
      .sort((a, b) => a.r.registrationNumber.localeCompare(b.r.registrationNumber, undefined, { numeric: true }));
    if (!rows.length) throw new RecordsError('NOT_FOUND', 'No marked papers for this exam yet.', 404);
    const doc = await PDFDocument.create(); const { f, b } = await fonts(doc); const first = rows[0].e;
    doc.setTitle(`${first.examTitle}: marked papers`); doc.setProducer('Makdive'); doc.setCreator('Makdive');
    let page = doc.addPage([595, 842]); const M = 48; let y = 760;
    text(page, 'makdive', M, 790, 13, b); text(page, fit(first.examTitle, b, 26, 500), M, y, 26, b); y -= 28;
    if (first.course) { text(page, first.course, M, y, 14, f); y -= 22; }
    text(page, `${rows.length} marked paper${rows.length === 1 ? '' : 's'} \u00B7 ${first.examDate.slice(0, 10)}`, M, y, 11, f, rgb(0.42, 0.42, 0.45)); y -= 38;
    if (rows.some((x) => !x.e.published)) { text(page, '* not yet released by the lecturer (provisional)', M, y, 9, f, rgb(0.42, 0.42, 0.45)); y -= 18; }
    const cols = [M, M + 130, M + 330, M + 400, M + 450]; ['Registration number', 'Name', 'Marks', '%', 'Grade'].forEach((h, i) => text(page, h, cols[i], y, 9.5, b)); y -= 8;
    for (const { r, e } of rows) {
      if (y < 60) { page = doc.addPage([595, 842]); y = 790; }
      y -= 16; page.drawRectangle({ x: M, y: y - 4, width: 595 - M * 2, height: 0.5, color: rgb(0.88, 0.88, 0.9) });
      text(page, r.registrationNumber, cols[0], y, 10, f); text(page, fit(r.name ?? '', f, 10, 190), cols[1], y, 10, f);
      text(page, `${e.total}/${e.maxTotal}`, cols[2], y, 10, f); text(page, `${e.percent}`, cols[3], y, 10, f); text(page, e.published ? e.grade : `${e.grade}*`, cols[4], y, 10, b);
    }
    for (const { r, e } of rows) {
      let copied = false;
      if (e.files.markedId) {
        try {
          const src = await PDFDocument.load((await deps.files.read(e.files.markedId, userId)).data, { ignoreEncryption: true });
          for (const p of await doc.copyPages(src, src.getPageIndices())) doc.addPage(p);
          copied = true;
        } catch { /* fall through to the placeholder */ }
      }
      if (!copied) {
        const p = doc.addPage([595, 842]);
        text(p, `${r.registrationNumber}${r.name ? ' \u00B7 ' + r.name : ''}`, M, 760, 16, b);
        text(p, `${e.total}/${e.maxTotal}  ${e.percent}%  Grade ${e.grade}`, M, 735, 12, f);
        text(p, e.source === 'chat' ? 'Marked in a chat from photos. Makdive holds the marks, not the paper.' : 'The marked paper is not available.', M, 710, 11, f, rgb(0.42, 0.42, 0.45));
      }
    }
    return Buffer.from(await doc.save());
  }

  return { syncExam, search, student, recent, setName, paper, pageImage, pageCountOf, deleteStudent, deleteEntry, examsWithRecords, studentPdf, classPdf, marksSheet, fillSheet, forExam, idLabelOf };
}
export type Records = ReturnType<typeof createRecords>;
