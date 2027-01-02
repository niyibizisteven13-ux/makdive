import { randomUUID, createHash } from 'node:crypto';
import sharp from 'sharp';
import type { FileStore } from '../ai/files/FileStore.js';
import type { FileJobQueue, JobContext } from '../ai/jobs/fileJobQueue.js';
import type { OwnedRecord, OwnedRecordStore } from '../storage/ownedRecordStore.js';
import type { ExamRecord } from '../exams/types.js';
import type { Corners, PhotoState } from '../documents/perspective.js';
import { fingerprintFile } from '../exams/ledger.js';
import { imagesToPdf } from '../exams/inputs.js';
import { type ProcessedPage, type Rotation } from './process.js';
import { scanPage } from './pool.js';
import type { EnhanceMode } from './enhance.js';
import { ENHANCE_MODES } from './enhance.js';
import type { QualityIssue } from './quality.js';

/**
 * SmartScan sessions. A session is one student's script being scanned, kept on the server from the first photo: a dropped connection or a browser refresh loses nothing.
 * Every page keeps its ORIGINAL photo (never changed) and an ENHANCED copy made from it by a background job, with the settings used. Saving builds the script from the
 * enhanced pages and hands it to the normal examination service, so reading, marking, annotation and records are the existing ones.
 */
export class ScanError extends Error { constructor(readonly code: string, message: string, readonly status = 400) { super(message); } }

export interface ScanPage {
  id: string; version: number; addedAt: string; updatedAt: string; by: string;
  originalFileId: string; originalName: string; originalSha: string; fp: string;
  mode: EnhanceMode; rotate: Rotation; autoCrop: boolean; corners?: Corners;
  state: 'queued' | 'processing' | 'ready' | 'failed'; attempts: number; error?: string;
  workingFileId?: string; enhancedFileId?: string; thumbFileId?: string;
  photoState?: PhotoState; note?: string; cornersFrac?: Corners; autoRotated?: boolean; applied?: string[];
  quality?: { issues: QualityIssue[]; facts: { width: number; height: number; approxDpi: number; sharpness: number; inkPercent: number } }; width?: number; height?: number;
}
export interface ScanSession extends OwnedRecord {
  examId: string; registrationNumber?: string; expectedPages?: number; status: 'open' | 'saved' | 'cancelled'; pages: ScanPage[]; savedSubmissionId?: string; savedAt?: string;
  log: Array<{ at: string; type: string; detail?: string }>;
}
export interface ScanRecordOnSubmission { sessionId: string; savedAt: string; by: string; pages: Array<{ n: number; originalFileId: string; enhancedFileId: string; mode: EnhanceMode; rotation: Rotation; corners: Corners | null; photoState: PhotoState; width: number; height: number; issues: string[]; at: string }> }

export interface ScanDeps {
  fileStore: FileStore; queue: FileJobQueue; store: OwnedRecordStore<ScanSession>; exams: OwnedRecordStore<ExamRecord>;
  addSubmissions: (userId: string, examId: string, files: Array<{ name: string; buffer: Buffer; mime?: string }>, mapping: Array<{ fileName: string; candidateId: string }>) => Promise<{ accepted: Array<{ id: string; candidateId: string; pages: number }>; rejected: Array<{ fileName: string; reason: string; code?: string }> }>;
  retentionMs?: number; maxPages?: number; maxPhotoBytes?: number;
}
const RETENTION = 30 * 24 * 3600 * 1000; const hamming = (a: string, b: string) => { let n = 0; for (let i = 0; i < Math.min(a.length, b.length); i++) { let x = parseInt(a[i], 16) ^ parseInt(b[i], 16); while (x) { n += x & 1; x >>= 1; } } return n; };
const now = () => new Date().toISOString();

export function createScanService(deps: ScanDeps) {
  const ttl = deps.retentionMs ?? RETENTION; const maxPages = deps.maxPages ?? 120; const maxBytes = deps.maxPhotoBytes ?? 40 * 1024 * 1024;
  const put = (userId: string, name: string, data: Buffer, kind: 'image' = 'image') => deps.fileStore.put({ userId, name, mime: 'image/jpeg', kind, data, ttlMs: ttl }).then((m) => m.id);

  async function load(userId: string, sessionId: string): Promise<ScanSession> { const s = await deps.store.get(sessionId, userId).catch(() => null); if (!s) throw new ScanError('NOT_FOUND', 'No such scan.', 404); return s; }
  const mutate = (userId: string, sessionId: string, fn: (s: ScanSession) => void) => deps.store.update(sessionId, userId, fn).then((s) => { if (!s) throw new ScanError('NOT_FOUND', 'No such scan.', 404); return s; });
  const open = (s: ScanSession) => { if (s.status !== 'open') throw new ScanError('CLOSED', s.status === 'saved' ? 'This scan has been saved; start a new one.' : 'This scan was cancelled.', 409); };

  async function create(userId: string, examId: string, o: { registrationNumber?: string; expectedPages?: number } = {}) {
    const exam = await deps.exams.get(examId, userId); if (!exam) throw new ScanError('NOT_FOUND', 'No such examination.', 404); if (exam.archivedAt) throw new ScanError('ARCHIVED', 'This examination is archived.', 409);
    if (o.registrationNumber && !/^[\w.-]{1,40}$/.test(o.registrationNumber)) throw new ScanError('BAD_IDENTITY', 'A registration number may contain only letters, digits, dot, dash and underscore.');
    const s = await deps.store.put(randomUUID(), userId, { examId, ...(o.registrationNumber ? { registrationNumber: o.registrationNumber } : {}), ...(o.expectedPages ? { expectedPages: Math.min(500, Math.max(1, Math.floor(o.expectedPages))) } : {}), status: 'open', pages: [], log: [{ at: now(), type: 'created' }] } as Omit<ScanSession, keyof OwnedRecord>);
    return s;
  }

  /** Enqueues (re)processing of one page. The key includes the page version, so a retry of the same request never starts the work twice. */
  async function enqueue(userId: string, s: ScanSession, p: ScanPage) {
    await deps.queue.submit({ type: 'scan.process', ownerId: userId, payload: { sessionId: s.id, pageId: p.id, version: p.version }, idempotencyKey: `scan:${s.id}:${p.id}:${p.version}`, maxAttempts: 3 });
  }

  async function addPage(userId: string, sessionId: string, file: { name: string; buffer: Buffer }, o: { replaceId?: string; mode?: EnhanceMode } = {}) {
    const s = await load(userId, sessionId); open(s); if (s.pages.length >= maxPages && !o.replaceId) throw new ScanError('TOO_MANY', `A scan can hold ${maxPages} pages.`, 413);
    if (file.buffer.length > maxBytes) throw new ScanError('TOO_LARGE', `A photo can be at most ${Math.round(maxBytes / 1048576)} MB.`, 413);
    let meta; try { meta = await sharp(file.buffer, { limitInputPixels: 120_000_000 }).metadata(); } catch { meta = null; }
    if (!meta?.format || !['jpeg', 'png', 'webp', 'heif', 'tiff', 'avif'].includes(meta.format)) throw new ScanError('NOT_AN_IMAGE', 'That file is not a photo Makdive can read. Send a JPEG, PNG, WebP or HEIC image.', 415);
    const sha = createHash('sha256').update(file.buffer).digest('hex'); const dup = s.pages.find((p) => p.originalSha === sha && p.id !== o.replaceId); // the very same file twice: one retry of an upload must not add a second page
    if (dup) return { page: dup, duplicateUpload: true };
    const fp = (await fingerprintFile(await sharp(file.buffer, { limitInputPixels: 120_000_000 }).rotate().jpeg({ quality: 70 }).toBuffer(), 'image/jpeg', 1))[0]?.fp ?? '';
    const originalFileId = await deps.fileStore.put({ userId, name: (file.name || 'page').replace(/[^\w.\- ]/g, '_').slice(0, 100), mime: `image/${meta.format === 'jpeg' ? 'jpeg' : meta.format}`, kind: 'image', data: file.buffer, ttlMs: ttl }).then((m) => m.id);
    const page: ScanPage = { id: randomUUID(), version: 1, addedAt: now(), updatedAt: now(), by: userId, originalFileId, originalName: file.name.slice(0, 120), originalSha: sha, fp, mode: o.mode ?? 'document', rotate: 0, autoCrop: true, state: 'queued', attempts: 0 };
    const u = await mutate(userId, sessionId, (x) => { open(x); if (o.replaceId) { const i = x.pages.findIndex((p) => p.id === o.replaceId); if (i >= 0) { x.log.push({ at: now(), type: 'retake', detail: `page ${i + 1}: the earlier photo is kept in storage, the new one replaces it` }); x.pages[i] = page; return; } } x.pages.push(page); x.log.push({ at: now(), type: 'page_added', detail: page.id.slice(0, 8) }); });
    await enqueue(userId, u, page); return { page, duplicateUpload: false };
  }

  async function adjust(userId: string, sessionId: string, pageId: string, patch: { mode?: EnhanceMode; rotate?: number; corners?: Corners | null; autoCrop?: boolean }) {
    if (patch.mode && !ENHANCE_MODES.includes(patch.mode)) throw new ScanError('BAD_MODE', `Mode must be one of ${ENHANCE_MODES.join(', ')}.`);
    if (patch.rotate !== undefined && ![0, 90, 180, 270].includes(((patch.rotate % 360) + 360) % 360)) throw new ScanError('BAD_ROTATION', 'Rotation must be 0, 90, 180 or 270 degrees.');
    let target: ScanPage | undefined; const u = await mutate(userId, sessionId, (s) => { open(s); const p = s.pages.find((x) => x.id === pageId); if (!p) throw new ScanError('NOT_FOUND', 'No such page.', 404);
      if (patch.mode) p.mode = patch.mode; if (patch.rotate !== undefined) { p.rotate = (((patch.rotate % 360) + 360) % 360) as Rotation; if (p.corners) delete p.corners; /* corners belong to the picture as it was rotated */ }
      if (patch.corners === null) delete p.corners; else if (patch.corners) p.corners = patch.corners; if (patch.autoCrop !== undefined) p.autoCrop = patch.autoCrop;
      p.version++; p.state = 'queued'; p.attempts = 0; delete p.error; p.updatedAt = now(); s.log.push({ at: now(), type: 'page_adjusted', detail: `${p.id.slice(0, 8)} ${Object.keys(patch).join(',')}` }); target = p; });
    await enqueue(userId, u, target!); return target!;
  }

  async function remove(userId: string, sessionId: string, pageId: string) { await mutate(userId, sessionId, (s) => { open(s); const i = s.pages.findIndex((p) => p.id === pageId); if (i < 0) throw new ScanError('NOT_FOUND', 'No such page.', 404); s.pages.splice(i, 1); s.log.push({ at: now(), type: 'page_deleted', detail: pageId.slice(0, 8) }); }); }
  async function reorder(userId: string, sessionId: string, order: string[]) {
    return mutate(userId, sessionId, (s) => { open(s); const ids = s.pages.map((p) => p.id); if (order.length !== ids.length || new Set(order).size !== ids.length || order.some((id) => !ids.includes(id))) throw new ScanError('BAD_ORDER', 'Give every page exactly once.'); s.pages = order.map((id) => s.pages.find((p) => p.id === id)!); s.log.push({ at: now(), type: 'reordered' }); });
  }
  async function cancel(userId: string, sessionId: string) { await mutate(userId, sessionId, (s) => { open(s); s.status = 'cancelled'; s.log.push({ at: now(), type: 'cancelled' }); }); return { cancelled: true }; }

  /** The processing job: original in, working and enhanced copies out. Retried by the queue on a passing failure; a page deleted or changed meanwhile is skipped. */
  async function run(job: { ownerId: string; payload: { sessionId: string; pageId: string; version: number } }, _ctx?: JobContext) {
    const { sessionId, pageId, version } = job.payload; const userId = job.ownerId; const s = await deps.store.get(sessionId, userId).catch(() => null); const p = s?.pages.find((x) => x.id === pageId); if (!s || !p || p.version !== version || s.status !== 'open') return { skipped: true };
    await mutate(userId, sessionId, (x) => { const q = x.pages.find((y) => y.id === pageId); if (q && q.version === version) { q.state = 'processing'; q.attempts++; } });
    try {
      const orig = (await deps.fileStore.read(p.originalFileId, userId)).data;
      const r: ProcessedPage = await scanPage(orig, { mode: p.mode, rotate: p.rotate, corners: p.corners, autoCrop: p.autoCrop });
      const [workingFileId, enhancedFileId, thumbFileId] = await Promise.all([put(userId, `page-${pageId.slice(0, 8)}-working.jpg`, r.working), put(userId, `page-${pageId.slice(0, 8)}-enhanced.jpg`, r.enhanced), sharp(r.enhanced).resize({ width: 360, height: 480, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer().then((b) => put(userId, `page-${pageId.slice(0, 8)}-thumb.jpg`, b))]);
      await mutate(userId, sessionId, (x) => { const q = x.pages.find((y) => y.id === pageId); if (!q || q.version !== version) return; Object.assign(q, { state: 'ready', workingFileId, enhancedFileId, thumbFileId, photoState: r.state, note: r.note, cornersFrac: r.cornersFrac, autoRotated: r.autoRotated, applied: r.applied, quality: r.quality, width: r.width, height: r.height, updatedAt: now() }); delete q.error; });
    } catch (err) {
      const last = (p.attempts ?? 0) >= 2; await mutate(userId, sessionId, (x) => { const q = x.pages.find((y) => y.id === pageId); if (q && q.version === version) { q.state = last ? 'failed' : 'queued'; q.error = last ? 'This photo could not be processed. Retake it or send it again.' : undefined; } }).catch(() => undefined);
      if (!last) throw err; // lets the queue try again
    }
    return { processed: true };
  }
  deps.queue.register('scan.process', run as never);

  /** A page that has been queued or processing for a while with no worker (a restart, a crash) is queued again. */
  async function resume(userId: string, sessionId: string) {
    const s = await load(userId, sessionId); if (s.status !== 'open') return s; const stale = s.pages.filter((p) => (p.state === 'queued' || p.state === 'processing') && Date.now() - Date.parse(p.updatedAt) > 90_000);
    for (const p of stale) { const u = await mutate(userId, sessionId, (x) => { const q = x.pages.find((y) => y.id === p.id); if (q) { q.version++; q.state = 'queued'; q.updatedAt = now(); } }); await enqueue(userId, u, u.pages.find((y) => y.id === p.id)!); }
    return stale.length ? load(userId, sessionId) : s;
  }

  /** What the page (and API) shows. No file ids, no storage paths. */
  function view(s: ScanSession) {
    const dupOf = (p: ScanPage, i: number) => { const j = s.pages.findIndex((q, k) => k < i && q.fp && p.fp && hamming(q.fp, p.fp) <= 4); return j >= 0 ? j + 1 : null; };
    const pages = s.pages.map((p, i) => { const d = dupOf(p, i); const issues = [...(p.quality?.issues ?? []), ...(d ? [{ code: 'duplicate', severity: 'warn', message: `This looks like the same page as page ${d}. Delete one of them if it was photographed twice.` }] : [])];
      return { id: p.id, updatedKey: `${p.version}-${p.updatedAt.slice(11, 19)}`, number: i + 1, state: p.state, error: p.error ?? null, mode: p.mode, rotate: p.rotate, autoCrop: p.autoCrop, manualCorners: !!p.corners, photoState: p.photoState ?? null, note: p.note ?? null, corners: p.corners ?? p.cornersFrac ?? null, width: p.width ?? null, height: p.height ?? null, issues, duplicateOf: d, applied: p.applied ?? [] }; });
    const warnings = pages.reduce((n, p) => n + p.issues.filter((i) => i.severity === 'warn').length, 0); const busy = pages.some((p) => p.state === 'queued' || p.state === 'processing');
    const incomplete = s.expectedPages && s.pages.length !== s.expectedPages ? `You said this script has ${s.expectedPages} page${s.expectedPages === 1 ? '' : 's'}, and ${s.pages.length} ${s.pages.length === 1 ? 'is' : 'are'} scanned.` : null;
    return { id: s.id, examId: s.examId, registrationNumber: s.registrationNumber ?? null, expectedPages: s.expectedPages ?? null, status: s.status, pages, busy, warnings, incomplete, savedAs: s.savedSubmissionId ? s.registrationNumber ?? null : null };
  }

  async function image(userId: string, sessionId: string, pageId: string, which: 'original' | 'enhanced' | 'working' | 'thumb', width = 1400): Promise<Buffer> {
    const s = await load(userId, sessionId); const p = s.pages.find((x) => x.id === pageId); if (!p) throw new ScanError('NOT_FOUND', 'No such page.', 404);
    const id = which === 'original' ? p.originalFileId : which === 'enhanced' ? p.enhancedFileId : which === 'working' ? p.workingFileId : p.thumbFileId; if (!id) throw new ScanError('NOT_READY', 'This page is still being processed.', 409);
    const data = (await deps.fileStore.read(id, userId)).data; const w = Math.max(200, Math.min(2600, width));
    return sharp(data, { limitInputPixels: 120_000_000 }).rotate().resize({ width: w, height: w * 2, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 84 }).toBuffer(); // the stored file is never touched; this is a resized view
  }

  /** Builds the script from the enhanced pages and files it through the normal examination service. Warnings and duplicates must be acknowledged; a script can be saved once. */
  async function save(userId: string, sessionId: string, o: { registrationNumber?: string; acknowledgeWarnings?: boolean; acknowledgeIncomplete?: boolean }) {
    const s = await load(userId, sessionId); open(s); const reg = (o.registrationNumber ?? s.registrationNumber ?? '').trim();
    if (!reg) throw new ScanError('NEED_IDENTITY', 'Say whose script this is (their registration number) before saving, so it is not mixed with another student.');
    if (!/^[\w.-]{1,40}$/.test(reg)) throw new ScanError('BAD_IDENTITY', 'A registration number may contain only letters, digits, dot, dash and underscore.');
    if (!s.pages.length) throw new ScanError('EMPTY', 'There are no pages to save.'); const v = view(s);
    if (v.busy) throw new ScanError('BUSY', 'Some pages are still being processed. Wait a moment, then save.', 409); if (s.pages.some((p) => p.state === 'failed')) throw new ScanError('FAILED_PAGE', 'A page could not be processed. Retake or delete it, then save.', 409);
    if (v.incomplete && !o.acknowledgeIncomplete) throw new ScanError('INCOMPLETE', `${v.incomplete} Save anyway only if that is right.`, 409);
    const dups = v.pages.filter((p) => p.duplicateOf); if (dups.length && !o.acknowledgeWarnings) throw new ScanError('DUPLICATES', `Page ${dups.map((d) => d.number).join(', ')} look like duplicates. Delete them, or confirm that they are different pages.`, 409);
    if (v.warnings > dups.length && !o.acknowledgeWarnings) throw new ScanError('WARNINGS', 'Some pages have quality warnings (see the page list). Retake them, or confirm to continue.', 409);
    const images = await Promise.all(s.pages.map(async (p) => (await deps.fileStore.read(p.enhancedFileId!, userId)).data)); const single = images.length === 1;
    const name = `${reg}.${single ? 'jpg' : 'pdf'}`; const buffer = single ? images[0] : await imagesToPdf(images, { correct: false });
    const out = await deps.addSubmissions(userId, s.examId, [{ name, buffer, mime: single ? 'image/jpeg' : 'application/pdf', preProcessed: true } as never], [{ fileName: name, candidateId: reg }]);
    if (!out.accepted.length) throw new ScanError(out.rejected[0]?.code ?? 'REJECTED', out.rejected[0]?.reason ?? 'The script was not accepted.', 409);
    const sub = out.accepted[0]; const at = now();
    const scan: ScanRecordOnSubmission = { sessionId: s.id, savedAt: at, by: userId, pages: s.pages.map((p, i) => ({ n: i + 1, originalFileId: p.originalFileId, enhancedFileId: p.enhancedFileId!, mode: p.mode, rotation: p.rotate, corners: p.corners ?? p.cornersFrac ?? null, photoState: p.photoState ?? 'unchanged', width: p.width ?? 0, height: p.height ?? 0, issues: (p.quality?.issues ?? []).map((q) => q.code), at: p.updatedAt })) };
    await deps.exams.update(s.examId, userId, (e) => { const x = e.submissions.find((y) => y.id === sub.id); if (x) x.scan = scan as never; e.audit.push({ revision: e.resultRevision, at, actor: userId, type: 'submission_added', submissionId: sub.id, candidateId: reg, after: { scan: s.pages.length, session: s.id.slice(0, 8) } } as never); });
    await mutate(userId, sessionId, (x) => { x.status = 'saved'; x.savedSubmissionId = sub.id; x.savedAt = at; x.registrationNumber = reg; x.log.push({ at, type: 'saved', detail: `${reg}, ${s.pages.length} pages` }); });
    return { saved: true, registrationNumber: reg, pages: s.pages.length, scriptId: sub.id };
  }

  async function list(userId: string, examId: string) { return (await deps.store.list(userId, 200)).filter((s) => s.examId === examId && s.status === 'open').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((s) => ({ id: s.id, registrationNumber: s.registrationNumber ?? null, pages: s.pages.length, updatedAt: s.updatedAt })); }
  return { create, addPage, adjust, remove, reorder, cancel, resume, view, image, save, list, load };
}
export type ScanService = ReturnType<typeof createScanService>;
