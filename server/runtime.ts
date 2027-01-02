/**
 * Makdive's services, wired together: handwriting recognition, the examination service, marking with the lecturer's own AI
 * (Claude or ChatGPT through the connector) and notebooks. Every store is a folder on disk, owner-scoped, with its own retention.
 */
import { createVault, type VaultRecord } from './services/vault/vault.js';
import { createSecurityStatus } from './services/security/status.js';
import { publish } from './services/live/hub.js';
import path from 'node:path';
import { FileJobQueue } from './services/ai/jobs/fileJobQueue.js';
import { prisma } from './db.js';
import { getEmailSender } from './email/EmailSender.js';
import { lecturerNotice } from './email/lecturerNotice.js';
import { fileJobQueue, fileStore, markingTarget, readingTarget, userAgentTarget, userChatAvailable } from './ai.js';
import { OwnedRecordStore } from './services/storage/ownedRecordStore.js';
import { createDocumentService, type DocumentRecord, type PageReadingRecord } from './services/documents/service.js';
import { tesseractOcr } from './services/documents/ocr.js';
import { createExamService } from './services/exams/service.js';
import type { ExamRecord } from './services/exams/types.js';
import { markingLimits } from './services/exams/limits.js';
import { createExternalMarking } from './services/exams/external.js';
import { markingAllowance, addScriptsMarked } from './services/usageLimit.js';
import { JobError } from './services/ai/jobs/fileJobQueue.js';
import { createNotebooks, type NotebookRecord } from './services/notebooks/service.js';
import { signUploadLink } from './services/exams/uploadLink.js';
import { createRecords, type StudentRecord } from './services/records/service.js';
import { FileStore } from './services/ai/files/FileStore.js';
import { isReleased } from './services/exams/service.js';
import { getFileUrlSecret } from './auth/secrets.js';
import { isPrimary } from './utils/cluster.js';
import logger from './utils/logger.js';
import { createAutoPipeline } from './services/autoPipeline.js';
import { createAccount, type AccountRecord } from './services/account.js';
import { createShares, type ShareRecord } from './services/shares.js';
import type { CorrectionRecord } from './services/exams/corrections.js';
import type { SkillRecord, RequestRecord } from './services/mcp/skillTools.js';
import { createScanService, type ScanSession } from './services/scan/sessions.js';
import { scanPage as processPage } from './services/scan/pool.js';
import sharp from 'sharp';
import { imagesToPdf } from './services/exams/inputs.js';
import { renderPdfPages } from './services/ai/files/pdfPages.js';
import { extractText } from './services/ai/files/extract.js';
import { PDFDocument, PDFDict, PDFName, PDFRawStream } from 'pdf-lib';
import { createPaperView } from './services/paperView.js';
import { currentSummaries } from './services/exams/results.js';

const num = (v: string | undefined, d: number) => (Number(v) > 0 ? Number(v) : d);
const dir = (env: string | undefined, fallback: string) => path.resolve(env ?? fallback);
const forbiddenStrings = [process.cwd(), dir(process.env.FILE_STORE_DIR, './data/generated'), dir(process.env.JOBS_DIR, './data/jobs'), dir(process.env.DOCUMENTS_DIR, './data/documents'), dir(process.env.EXAMS_DIR, './data/exams')];

const visionTarget = () => (userChatAvailable() ? readingTarget() : null);

export const documentStore = new OwnedRecordStore<DocumentRecord>(process.env.DOCUMENTS_DIR ?? './data/documents');
export const documentService = createDocumentService({
  fileStore, queue: fileJobQueue, store: documentStore, forbiddenStrings,
  // Each page's reading is saved as it finishes, so an interrupted script resumes instead of being read again. Kept thirty days.
  pageStore: new OwnedRecordStore<PageReadingRecord>(process.env.DOC_PAGES_DIR ?? './data/document-pages', 30 * 24 * 60 * 60 * 1000),
  vision: async () => visionTarget(),
  agent: (userId) => userAgentTarget(userId, ''),
  ocr: process.env.DOC_OCR_CROSSCHECK === 'false' ? undefined : tesseractOcr,
  // No page ceiling unless DOC_MAX_PAGES is set: pages are read a few at a time.
  maxPages: num(process.env.DOC_MAX_PAGES, Number.MAX_SAFE_INTEGER),
});

/** Exams and everything in them are deleted 30 days after the last change (stated on the privacy page). */
const EXAM_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const examStore = new OwnedRecordStore<ExamRecord>(process.env.EXAMS_DIR ?? './data/exams', EXAM_RETENTION_MS);

export const correctionStore = new OwnedRecordStore<CorrectionRecord>(process.env.CORRECTIONS_DIR ?? './data/corrections', 2 * 365 * 24 * 60 * 60 * 1000);
export const examService = createExamService({
  corrections: correctionStore,
  beforeArchive: (u, e) => records.syncExam(u, e), fileStore, queue: fileJobQueue, store: examStore, documents: documentService, forbiddenStrings,
  agent: () => ({ ...markingTarget(), supportsVision: userChatAvailable() }),
  visionAvailable: () => visionTarget() !== null,
  disableScanGrading: true,
  maxPages: markingLimits.maxPagesPerPaper,
  // No ceiling on scripts per exam unless EXAM_MAX_SCRIPTS is set. The daily allowance per account is separate (see usageLimit.ts).
  maxCandidates: Math.min(markingLimits.maxCandidates, num(process.env.EXAM_MAX_SCRIPTS, Number.MAX_SAFE_INTEGER)),
  // Keeps records that already exist up to date with newly drawn papers. It never creates a student's record: that happens when the lecturer approves (or the whole-exam marking run files it).
  afterExport: async (u, e) => { if ((await records.examsWithRecords(u)).some((x) => x.examId === e)) await records.syncExam(u, e); },
  notify: async (userId, ev) => { const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } }); if (!user?.email) return; const n = lecturerNotice(ev, `${publicUrl()}/exams/${ev.examId}`); await getEmailSender().send({ to: user.email, ...n }); },
  beforeAi: async (userId) => { const g = await markingAllowance(userId); if (!g.allowed) throw new JobError('MARKING_LIMIT', g.message ?? 'Daily marking limit reached.'); },
  onUsage: (userId, u) => { if (u.what === 'mark' || u.what === 'remark') void addScriptsMarked(userId).catch(() => undefined); },
  maxBatchPages: markingLimits.maxBatchPages,
  visualEvidence: visionTarget() !== null,
  candidateConcurrency: num(process.env.EXAM_CANDIDATE_CONCURRENCY, 6),
  segmentBudgetMs: num(process.env.EXAM_SEGMENT_BUDGET_MS, 8 * 60 * 1000),
});

/**
 * Student records outlive the exam: kept 5 years after the last change (RECORDS_RETENTION_DAYS), or until the lecturer deletes them.
 * The privacy page states this period; change both together.
 */
const RECORDS_RETENTION_MS = num(process.env.RECORDS_RETENTION_DAYS, 5 * 365) * 24 * 60 * 60 * 1000;
export const recordStore = new OwnedRecordStore<StudentRecord>(process.env.RECORDS_DIR ?? './data/records', RECORDS_RETENTION_MS);
const recordFiles = new FileStore({ dir: process.env.RECORD_FILES_DIR ?? './data/record-files', secret: getFileUrlSecret(), defaultTtlMs: RECORDS_RETENTION_MS, maxFileBytes: num(process.env.MAX_UPLOAD_MB, 2048) * 1024 * 1024 });
/** Profile and passkeys: kept five years after the last change, like the records. */
export const accountStore = new OwnedRecordStore<AccountRecord>(process.env.ACCOUNT_DIR ?? './data/account', RECORDS_RETENTION_MS);
export const account = createAccount(accountStore);
export const records = createRecords({
  store: recordStore, files: recordFiles, exams: examStore, retentionMs: RECORDS_RETENTION_MS, profile: async (u) => { const p = await account.profileOf(u); return { name: [p.title, p.displayName].filter(Boolean).join(' ') || null, institution: p.institution || null }; }, isReleased, summaries: (e) => examService.summaries(e),
  readExamFile: async (userId, id) => { const f = await fileStore.read(id, userId); return { data: f.data, mime: f.meta.mime, name: f.meta.name }; },
});

/** Links lecturers make for students. Kept a year after the last change; each link also has its own expiry. */
export const shareStore = new OwnedRecordStore<ShareRecord>(process.env.SHARES_DIR ?? './data/shares', 400 * 24 * 60 * 60 * 1000);
export const shares = createShares({ store: shareStore, records, exams: examStore, secret: getFileUrlSecret(), baseUrl: () => publicUrl(),
  profile: async (u) => { const p = await account.profileOf(u); return { name: [p.title, p.displayName].filter(Boolean).join(' ') || null, institution: p.institution || null }; } });

/** The marked paper shown inside the AI chat: signed picture addresses, question-to-page map, and the lecturer's own mark changes. */
export const paperView = createPaperView({ records, exams: examStore, secret: getFileUrlSecret(), baseUrl: () => publicUrl(), sync: (u, e) => records.syncExam(u, e) });
export const paperAdjust = async (u: string, examId: string, reg: string, question: string, marks: number, reason: string) => {
  const r = await examService.overrideMark(u, examId, { submission: reg, question }, { marks, reason });
  const sub = examService.findSub(r.exam, reg); const s = currentSummaries(r.exam).summaries.find((x) => x.submissionId === sub?.id);
  return { question: r.question, before: r.before, after: r.after, total: s?.total ?? null, maxTotal: s?.maxTotal ?? null, note: r.rubricConflict ?? null };
};
export const visualDeps = {
  allowed: async (u: string, examId: string) => { const e = await examStore.get(examId, u); if (!e) throw Object.assign(new Error('No such examination.'), { status: 404 }); if (e.archivedAt) throw Object.assign(new Error('This examination is archived and read-only.'), { status: 409 }); if (!e.externalAi?.enabled) throw Object.assign(new Error('Marking with your own AI is not switched on for this examination. Ask the lecturer to switch it on in Makdive (Connect).'), { status: 403 }); },
  regions: (u: string, e: string, r: string, p: number) => examService.detectRegions(u, e, r, p), annotate: (u: string, e: string, r: string, i: { annotations?: unknown[]; remove?: string[]; dryRun?: boolean }) => examService.placeAnnotations(u, e, r, i as never),
  preview: (u: string, e: string, r: string, p: number) => examService.previewAnnotatedPage(u, e, r, p) as never, explain: (u: string, e: string, r?: string) => examService.explainAnnotations(u, e, r),
  enhance: (u: string, e: string, r: string, p: number, o: { mode?: string; rotate?: number; corners?: unknown }) => examService.reEnhancePage(u, e, r, p, o as never) as never,
  lines: (u: string, e: string, r: string, p: number) => examService.pageLines(u, e, r, p) as never, readPage: (u: string, e: string, r: string, p: number, i: { lines: Array<{ id: string; text: string; latex?: string; question?: string; crossedOut?: boolean; unclear?: boolean }>; pageNote?: string }) => examService.submitPageReading(u, e, r, p, i),
};
/** SmartScan: scripts being photographed, kept on the server from the first page so nothing is lost if a phone drops off or a page is refreshed (unsaved scans kept seven days). */
export const scanStore = new OwnedRecordStore<ScanSession>(process.env.SCAN_DIR ?? './data/scans', 7 * 24 * 60 * 60 * 1000);
export const scanService = createScanService({ fileStore, queue: fileJobQueue, store: scanStore, exams: examStore, addSubmissions: (u, e, f, m) => examService.addSubmissions(u, e, f as never, m) as never });
/** Skills the AI app saved for a lecturer (chains of existing tools) and the capabilities it asked for. Kept two years. */
export const skillStore = new OwnedRecordStore<SkillRecord>(process.env.SKILLS_DIR ?? './data/skills', 2 * 365 * 24 * 60 * 60 * 1000);
export const capabilityRequestStore = new OwnedRecordStore<RequestRecord>(process.env.CAPABILITY_REQUESTS_DIR ?? './data/capability-requests', 2 * 365 * 24 * 60 * 60 * 1000);
export const ecosystemDeps = {
  consent: (u: string, e: string) => visualDeps.allowed(u, e),
  examDetails: (u: string, e: string) => examService.examDetails(u, e), updateExam: (u: string, e: string, p: { title?: string; course?: string; passPercent?: number; idLabel?: string; notation?: 'marks' | 'codes' }) => examService.updateExam(u, e, p),
  validateScheme: (u: string, e: string) => examService.validateSchemeOf(u, e), scriptDetails: (u: string, e: string, r: string) => examService.scriptDetails(u, e, r), duplicates: (u: string, e: string) => examService.detectDuplicates(u, e),
  reorder: (u: string, e: string, r: string, order: number[]) => examService.reorderScriptPages(u, e, r, order),
  links: async (u: string, e: string, r: string) => { const x = await examService.documentLinks(u, e, r); const abs = (l: string | null) => (l ? `${publicUrl()}${l}` : null); return { ...x, original: abs(x.original), markedPaper: abs(x.markedPaper), markingReport: abs(x.markingReport) }; },
  enhanced: (u: string, e: string, r: string, p: number) => examService.enhancedPage(u, e, r, p) as never, checkScript: (u: string, e: string, r: string) => examService.checkScript(u, e, r),
  history: (u: string, e: string, r?: string, limit?: number) => examService.approvalHistory(u, e, r, limit), audit: (u: string, e: string, limit?: number) => examService.auditReport(u, e, limit), errors: (u: string, e: string) => examService.processingErrors(u, e),
  integrity: (u: string, e: string) => examService.recordIntegrity(u, e),
  recordCheck: async (u: string, e: string, reg: string) => { try { const r = await records.student(u, reg); const en = r.entries.find((x) => x.examId === e); return en ? { inRecords: true, total: en.total, hasOriginal: en.hasOriginal, hasMarked: en.hasMarked, hasReport: en.hasReport } : { inRecords: false }; } catch { return { inRecords: false }; } },
  scripts: async (u: string, e: string) => { const ex = await examService.load(u, e); const list = examService.summaries(ex).list; return ex.submissions.map((s) => { const x = list.find((y) => y.submissionId === s.id); return { registrationNumber: s.candidateId, total: x ? x.total : null, marked: !!ex.results[s.id] }; }); },
  notifications: (u: string, e: string, email: boolean) => examService.setNotifications(u, e, email),
  smartScan: async (u: string, e: string, o: { registrationNumber?: string; expectedPages?: number }) => { const s = await scanService.create(u, e, o); const token = signUploadLink(u, e, getFileUrlSecret(), Date.now(), undefined, 'scan'); return { url: `${publicUrl()}/scan/${token}`, expiresInMinutes: 120, registrationNumber: o.registrationNumber ?? null, expectedPages: o.expectedPages ?? null, scanId: s.id.slice(0, 8), tell: 'Give the lecturer this link to open on their phone. It opens the camera; pages are saved on the server as they are taken, so a refresh loses nothing. When they save, the script is in the examination: then mark it.' }; },
  mistakes: (u: string, e: string, limit?: number) => examService.commonMistakesOf(u, e, limit), consistency: (u: string, e: string, o: { minSimilarity?: number; minGapPercent?: number; limit?: number }) => examService.consistencyOf(u, e, o),
  remark: (u: string, e: string, r: string, q: string[] | null, reason: string) => examService.requestRemark(u, e, r, q, reason), cancel: (u: string, e: string) => examService.cancelMarking(u, e),
};
export const platformDeps = {
  records, shares,
  confirm: async (u: string, examId: string, reg: string, question?: string) => { await examService.confirmResults(u, examId, { submission: reg, ...(question ? { question } : {}) }); return { confirmed: true }; },
  release: (u: string, examId: string, refs: string[] | 'all') => examService.release(u, examId, refs).then((r: any) => ({ released: r.released as string[], skipped: r.skipped as Array<{ candidateId: string; reason: string }> })),
  engine: () => (userChatAvailable() ? 'makdive' : 'chatgpt') as 'makdive' | 'chatgpt', plan: (u: string, examId: string) => examService.chatPlan(u, examId),
  markAll: (u: string, examId: string) => examService.markAll(u, examId, { engine: userChatAvailable() ? 'makdive' : 'chat' }) as never, report: (u: string, examId: string) => examService.workflowReport(u, examId) as never,
  recordHuman: (u: string, examId: string, rows: Array<{ registrationNumber: string; marks: Array<{ question: string; marks: number }> }>, replace?: boolean) => examService.recordHumanMarks(u, examId, rows, { replace }) as never,
  accuracy: (u: string, examId: string) => examService.accuracy(u, examId) as never, accuracyAll: (u: string) => examService.accuracyAcrossExams(u) as never,
  preview: (u: string, examId: string, scripts: string[]) => examService.previewMerge(u, examId, scripts) as never,
  merge: (u: string, examId: string, i: { scripts: string[]; primary?: string; identity?: string }) => examService.mergeScripts(u, examId, { primary: i.primary ?? i.scripts[0], scripts: i.scripts, identity: i.identity }) as never,
  undoMerge: (u: string, examId: string, mergeId: string) => examService.undoMerge(u, examId, mergeId),
  setIdentity: (u: string, examId: string, ref: string, identity: string) => externalMarking.setIdentity(u, examId, ref, identity) as Promise<{ ok: boolean; was: string; now: string; name: string | null; note: string }>,
  setCleanup: async (u: string, examId: string, level: 'off' | 'standard' | 'strong') => { await examService.mutate(u, examId, (e) => { e.scanCleanup = level; }); await examService.requestExport(u, examId); },
};
export const workflowDeps = {
  exams: examStore, appUrl: () => publicUrl(),
  shareCounts: async (u: string) => { const m = new Map<string, number>(); for (const s of await shares.list(u)) if (!s.expired && !s.revoked) m.set(s.examId, (m.get(s.examId) ?? 0) + 1); return m; },
};
export const paperRebuild = async (u: string, examId: string) => { await examService.requestExport(u, examId); };

/** Notebooks: a person's sources, passages and cited notes (kept five years after the last change). */
export const notebookStore = new OwnedRecordStore<NotebookRecord>(process.env.NOTEBOOKS_DIR ?? './data/notebooks', 5 * 365 * 24 * 60 * 60 * 1000);
export const notebooks = createNotebooks({ store: notebookStore });

const publicUrl = () => (process.env.APP_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
/** Marking by the lecturer's own Claude or ChatGPT through the connector (consent per exam, proposals only). */
/** SmartScan for a photo attached in the chat: no questions asked, no extra step. Picks Handwriting mode for faint writing, Document otherwise. */
const scanAttachment = async (data: Buffer) => { const r = await processPage(data, { mode: 'auto' }); return { enhanced: r.enhanced, mode: r.mode, photoState: r.state, width: r.width, height: r.height, issues: r.quality.issues, corners: r.cornersFrac ?? null, note: r.note }; };
/** A PDF made of page photos is scanned page by page too. Typed or text-layer PDFs, and long ones (a class PDF), are left exactly as sent. */
const scanPdf = async (data: Buffer) => {
  if (data.subarray(0, 5).toString('latin1') !== '%PDF-') return null;
  const src = await PDFDocument.load(data, { ignoreEncryption: true, updateMetadata: false }); const total = src.getPageCount(); if (total > 15) return null;
  // Only a PDF whose every page is a big picture (a phone scan) is scanned; drawings, forms and typed pages are left alone.
  const bigPicture = (page: import('pdf-lib').PDFPage) => { const xo = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict); if (!xo) return false; return xo.keys().some((k) => { const o = xo.lookup(k); const st = o instanceof PDFRawStream ? o.dict : null; return !!st && st.get(PDFName.of('Subtype')) === PDFName.of('Image') && Number((st.lookup(PDFName.of('Width')) as { asNumber?: () => number } | undefined)?.asNumber?.() ?? 0) >= 800 && Number((st.lookup(PDFName.of('Height')) as { asNumber?: () => number } | undefined)?.asNumber?.() ?? 0) >= 800; }); };
  if (!src.getPages().every(bigPicture)) return null;
  const txt = await extractText({ name: 'x.pdf', mime: 'application/pdf', data }).catch(() => ({ kind: 'unsupported' as const, text: '' })); if (txt.kind === 'text' && (txt.text ?? '').replace(/--\s*\d+\s+of\s+\d+\s*--/g, '').trim().length >= 40) return null;
  const r = await renderPdfPages(data, { maxPages: 15, maxSide: 2600, scale: 3 }); if (!r.pages.length || r.pages.length !== total) return null;
  const done = []; for (const p of r.pages) done.push(await processPage(p, { mode: 'auto' }));
  const pdf = await imagesToPdf(done.map((d) => d.enhanced), { correct: false });
  const issues = done.flatMap((d, i) => d.quality.issues.map((q) => ({ ...q, message: `Page ${i + 1}: ${q.message}` })));
  return { enhanced: pdf, mode: done[0].mode, photoState: done[0].state, width: done[0].width, height: done[0].height, issues, corners: null, note: `${done.length} page(s) scanned.`, pages: done.map((d) => ({ mode: d.mode, photoState: d.state, width: d.width, height: d.height, issues: d.quality.issues, corners: d.cornersFrac ?? null })) };
};
export const externalMarking = createExternalMarking({
  scanAttachment, scanPdf,
  readFromRows: (u, e, r, c) => examService.readFromRows(u, e, r, c), pageLines: (u, e, r, p) => examService.pageLines(u, e, r, p) as never,
  originalImage: async (u, fileId, originalPage) => { const f = await fileStore.read(fileId, u); if (f.meta.mime === 'application/pdf') { const r = await renderPdfPages(f.data, { pages: [originalPage ?? 1], maxPages: 1, maxSide: 2200, scale: 3 }); if (!r.pages[0]) throw new Error('no such page'); return r.pages[0]; } return sharp(f.data, { limitInputPixels: 120_000_000 }).rotate().flatten({ background: '#ffffff' }).resize({ width: 2200, height: 2200, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer(); },
  store: examStore, documents: documentService,
  pageImage: (u, e, ref, page) => examService.pageImage(u, e, ref, page),
  requestExport: async (u, e) => { const r = await examService.requestExport(u, e); return { fresh: r.fresh }; },
  createExam: async (u, input) => { const e = await examService.createExam(u, input); return { id: e.id, title: e.title, passPercent: e.passPercent }; },
  mergeScripts: (u, e, i) => examService.mergeScripts(u, e, i), undoMerge: (u, e, m) => examService.undoMerge(u, e, m), previewMerge: (u, e, r) => examService.previewMerge(u, e, r) as never,
  processing: (u, e) => examService.processing(u, e), resumeProcessing: (u, e) => examService.resumeProcessing(u, e),
  archiveExam: (u, e) => examService.archiveExam(u, e), restoreExam: (u, e) => examService.restoreExam(u, e), listArchived: (u) => examService.listArchived(u),
  setScheme: async (u, e, scheme) => { const v = await examService.setSchemeJson(u, e, scheme, { confirm: false }); return { version: v.version, status: v.status, errors: v.errors, warnings: v.warnings }; },
  confirmScheme: async (u, e) => { const v = await examService.confirmScheme(u, e); return { version: v.version, status: v.status }; },
  readScript: async (u, e, sid) => { const d = await examService.readScript(u, e, sid); return d ? { id: d.id } : null; },
  fileExists: async (u, id) => { await fileStore.read(id, u); return true; },
  addScripts: async (u, e, files, mapping) => { const r = await examService.addSubmissions(u, e, files, mapping); return { accepted: r.accepted, rejected: r.rejected as any }; },
  reviewUrl: (e) => `${publicUrl()}/exams/${encodeURIComponent(e)}`,
  liveLink: (u, e) => { try { return `${publicUrl()}/live/${signUploadLink(u, e, getFileUrlSecret(), Date.now(), undefined, 'live')}`; } catch { return null; } },
  uploadLink: (u, e) => { try { return `${publicUrl()}/u/${signUploadLink(u, e, getFileUrlSecret())}`; } catch { return null; } },
});

let started = false;
/** Recovers saved jobs and clears expired jobs, files, documents and exams every hour (the primary server only, for the shared folders). */
export async function startRuntime(): Promise<void> {
  if (started) return;
  started = true;
  await fileJobQueue.init();
  const shared = isPrimary();
  // Papers follow their exam on their own: saved to the students' records, marked, marked copies built and saved. Primary server only.
  if (shared) {
    const pipeline = createAutoPipeline({
      exams: examStore, autoMark: !/^(off|false|0)$/i.test(process.env.AUTO_MARK ?? ''),
      startMarking: (u, e, o) => examService.startMarking(u, e, o), requestExport: (u, e) => examService.requestExport(u, e),
      syncRecords: (u, e) => records.syncExam(u, e), buildLedger: (u, e) => examService.ensureLedger(u, e), readScript: (u, e, sid) => examService.readScript(u, e, sid), log: (m, meta) => logger.info(m, meta),
    });
    examStore.onWrite = (rec) => { pipeline.schedule(rec.ownerId, rec.id); publish(rec.ownerId, 'exams', rec.id); };
  }
  const sweep = async () => {
    try {
      const none = async () => 0 as number;
      const [jobs, files, documents, exams] = await Promise.all([fileJobQueue.purgeExpired(), shared ? fileStore.purgeExpired() : none(), shared ? documentStore.purgeExpired() : none(), shared ? examStore.purgeExpired() : none()]);
      if (shared) { await recordFiles.purgeExpired().catch(() => 0); await recordStore.purgeExpired().catch(() => 0); }
      if (jobs.length || files || documents || exams) logger.info('[cleanup] expired items removed', { jobs: jobs.length, files, documents, exams });
    } catch (err) { logger.warn('[cleanup] sweep failed', { errorType: (err as Error)?.name }); }
  };
  void sweep();
  setInterval(() => void sweep(), 60 * 60 * 1000).unref();
}
export type { FileJobQueue };

export const vaultStore = new OwnedRecordStore<VaultRecord>(process.env.VAULT_DIR ?? './data/vault', 10 * 365 * 24 * 60 * 60 * 1000);
export const vault = createVault(vaultStore, fileStore);

/** Measured protection status for the app, and the start-up pass that seals older plain items once a master key is configured. */
export const security = createSecurityStatus([documentStore, examStore, recordStore, accountStore, shareStore, scanStore, notebookStore, vaultStore, fileStore, recordFiles]);
void security.maintain();
