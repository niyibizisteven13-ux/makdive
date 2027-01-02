import { createHash, randomUUID } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import type { FileStore } from '../ai/files/FileStore.js';
import { extractText } from '../ai/files/extract.js';
import { FileJobQueue, JobError, type FileJob, type JobContext } from '../ai/jobs/fileJobQueue.js';
import { isOvernight, runOvernight } from '../ai/batchMode.js';
import { StructuredOutputError } from '../ai/llm/structuredJson.js';
import type { ProviderAdapter } from '../ai/providers/types.js';
import { documentText, finalText } from '../documents/pipeline.js';
import type { DocumentService } from '../documents/service.js';
import { OwnedRecordStore, type OwnedRecord } from '../storage/ownedRecordStore.js';
import { annotateScript } from './annotate.js';
import { verifyMarkedPdf } from './verifyPdf.js';
import { computeLayout, elementBoxes, freeSpace, overlapArea, boxArea, SYMBOL, NOTE_CHAR, type PageBox } from './layout.js';
import { renderPdfPages } from '../ai/files/pdfPages.js';
import { processedToViewed } from './pdfGeometry.js';
import { expandArchives, imagesToPdf, InputError, isPdf, isTyped, typedToPdf } from './inputs.js';
import { scanPage as processPage } from '../scan/pool.js';
import type { EnhanceMode } from '../scan/enhance.js';
import type { Corners } from '../documents/perspective.js';
import { needsScanRecognition, SCANNED_PAPER_MESSAGE } from './scanPolicy.js';
import { splitClassPdf } from './classSplit.js';
import { loadPages } from '../documents/pages.js';
import { buildBundle, safeName, type BundleFile } from './bundle.js';
import { markCandidate } from './marking.js';
import { matchAnswers } from './matching.js';
import { analyzeScript, fingerprintFile, pageFacts, BLANK_INK, type ScriptCheck } from './ledger.js';
import { buildReportData, renderExamReport, validateExamReport } from './report.js';
import { classStatistics, currentSummaries, effectiveMarks, openFlags, schemeOf, summarizeCandidate, assessmentState, type CandidateSummary } from './results.js';
import { changedQuestions, extractScheme, questionKey, validateScheme, type MarkingScheme } from './scheme.js';
import { DEFAULT_PREFERENCES, type ArtifactSet, type AuditEvent, type CandidateResult, type CandidateState, type ExamEvent, type ExamRecord, type LayoutOverride, type MarkingPreferences, type MarkingRun, type MergeRecord, type PenKind, type PenMark, type PenColour, type QuestionResult, type SchemeVersion, type Submission } from './types.js';
import { buildWorkbook } from './workbook.js';
import { identityFromPaper, isPlaceholderId, sameName, resolveIdentity, testFromPaper, isGenericTitle, courseCodeOf } from './identity.js';
import { buildMergedPdf, planMerge, type PageRef } from './merge.js';
import { proposeGroups, stagesOf, labelsIn, continuityOk, AI_GROUP_SYSTEM, AI_GROUP_SCHEMA, type WorkflowException, type ScriptDigest } from './workflow.js';
import { correctionLines, type CorrectionRecord } from './corrections.js';
import { accuracyReport, accuracyByCourse } from './accuracy.js';
import { cleanScan } from './scanClean.js';
import { correctPerspective } from '../documents/perspective.js';
import { detectInkLines, numberedPage } from '../documents/inkLines.js';
import { commonMistakes, consistency } from './patterns.js';
import { buildStudentReport } from './studentReport.js';
import { qualityOf } from './quality.js';
import { gradeFor } from '../records/service.js';
import { generateStructured } from '../ai/llm/structuredJson.js';

/**
 * Examination marking service: exams, versioned marking schemes, candidate uploads, background marking
 * runs (one job per batch, candidates processed with bounded concurrency and resumable after a restart),
 * examiner overrides, transcription corrections with targeted re-marking, revisions and artifact exports.
 */

export class ExamInputError extends Error {
  constructor(public code: string, message: string, public status = 400, public details?: unknown) {
    super(message);
  }
}

export interface ExamAiTarget {
  adapter: ProviderAdapter;
  model: string;
  fallbackModel?: string | null;
  supportsVision?: boolean;
}

export type LecturerEvent =
  | { type: 'marking_finished'; examId: string; title: string; scripts: number; marked: number; failed: number; needAttention: number; papersReady: boolean }
  | { type: 'papers_ready'; examId: string; title: string; papers: number };

export interface ExamDeps {
  fileStore: FileStore;
  queue: FileJobQueue;
  /** Queue for overnight (half-price batch) marking runs, whose jobs may wait many hours. Absent = not offered. */
  overnightQueue?: FileJobQueue;
  store: OwnedRecordStore<ExamRecord>;
  documents: DocumentService;
  /** Text model for scheme extraction and marking. */
  agent: (userId: string) => ExamAiTarget | Promise<ExamAiTarget>;
  /** Where lecturers' mark changes are remembered (correction memory). Optional. */
  corrections?: OwnedRecordStore<CorrectionRecord>;
  /** Whether handwriting recognition is available (a vision-capable model is configured). */
  visionAvailable: () => boolean;
  /** Runs just before an examination is archived (saves each student's record into long-term storage). */
  beforeArchive?: (userId: string, examId: string) => Promise<unknown>;
  forbiddenStrings?: string[];
  maxPages?: number;
  maxCandidates?: number;
  maxBatchPages?: number;
  visualEvidence?: boolean;
  disableScanGrading?: boolean;
  beforeAi?: (userId: string) => Promise<void>;
  /** Tells the lecturer something happened (an email). Counts only, never student details. May throw; the service never lets that affect marking. */
  notify?: (userId: string, event: LecturerEvent) => Promise<void>;
  /** Called after new marked papers have been drawn, so the student records can file them. Failures are logged and never affect marking. */
  afterExport?: (userId: string, examId: string) => Promise<unknown>;
  candidateConcurrency?: number;
  /** Time a marking job works before handing over to a continuation job (stays under the queue deadline). */
  segmentBudgetMs?: number;
  retryDelayMs?: number;
  /**
   * Premium gate for new marking work (marking, re-marking, scheme reading or drafting, exports). Checked
   * here, inside the service, so chat, REST and any later route all go through it. Absent = allowed.
   */
  entitlement?: (userId: string) => Promise<{ allowed: boolean; code?: string; message?: string; upgradeUrl?: string }>;
  /** Called once per marked or re-marked script with the model tokens it used, for credits and cost tracking. */
  onUsage?: (userId: string, u: { model: string; input: number; output: number; what: 'mark' | 'remark' | 'read' | 'split'; batch?: boolean; extra?: Array<{ model: string; input: number; output: number }> }) => void;
  /** Credits an AI call costs (the billing formula), to show what a marking run used. */
  creditsFor?: (model: string, input: number, output: number, batch?: boolean, what?: 'mark' | 'remark' | 'read' | 'split', extra?: Array<{ model: string; input: number; output: number }>) => number;
}

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Marks a reading whose words came from an AI app and whose positions came from Makdive's ink detection. */
const AI_READING = 'ai-app-reading-v1';
/** A PDF longer than this is assumed to hold several students unless told otherwise (CLASS_FILE_MIN_PAGES). Not a limit: any length can be one script. */
const CLASS_FILE_MIN_PAGES = Math.max(2, Number(process.env.CLASS_FILE_MIN_PAGES) || 40);

/** Released and unchanged since: any later change to marks or layout makes the PDF a draft again. */
export const isReleased = (r: CandidateResult | undefined) => !!r?.released && r.released.resultUpdatedAt === r.updatedAt;
/** Stamp of what a candidate PDF was drawn from (result version and release state). */
/** A marked paper is redrawn when marks, release, corrections or the student's identity (id) change. */
/** Bumped when the drawing of marked papers improves, so earlier marked papers are redrawn once (their marks are not touched). */
import { RENDER_VERSION } from './renderVersion.js';
/** A marked paper is redrawn when the marks change, and also when the reading it was drawn from changes (the positions come from the reading). */
const readKey = (sub?: { documentId?: string; reading?: { at: string } }) => `${sub?.documentId ?? ''}${sub?.reading ? `@${sub.reading.at}` : ''}`;
const pdfStamp = (r: CandidateResult, corrections = true, reading = '') => `${r.updatedAt}|${isReleased(r) ? 'released' : 'draft'}${corrections ? '' : '|no-corrections'}|${r.candidateId}|r${RENDER_VERSION}${reading ? `|${reading}` : ''}`;
const STOPPED = 'Stopped by teacher';
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const now = () => new Date().toISOString();
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res) => { const t = setTimeout(res, ms); signal?.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true }); });

interface MarkJobPayload { examId: string; runId: string; segment: number }
interface RemarkJobPayload { examId: string; submissionId: string; questionIds: string[]; reason: string; actor: string }
interface ExportJobPayload { examId: string; revision: number }
interface SchemeJobPayload { examId: string; schemeFileIds: Array<{ fileId: string; name: string }>; questionPaper?: { fileId: string; name: string }; autoMark: boolean; actor: string; /** No official scheme: the AI drafts one for the teacher to confirm. */ draft?: boolean }

export interface UploadFile { name: string; buffer: Buffer; mime?: string; /** Set when this file is one student's part of a class PDF. */ boundary?: import('./types.js').ScriptBoundary; /** Already cropped, straightened and enhanced (by SmartScan): do not straighten it again. */ preProcessed?: boolean; /** The untouched photo this file was made from, with how it was scanned (SmartScan on a photo attached in a chat). Stored beside the file and listed on the script. */ scanOf?: { original: Buffer; mime: string; mode: string; photoState: string; width: number; height: number; issues: string[]; corners?: unknown; /** A PDF of page photos: one entry per page, all from the same original file. */ pages?: Array<{ mode: string; photoState: string; width: number; height: number; issues: string[]; corners?: unknown }> } }
export interface CandidateMapping { fileName: string; candidateId: string; candidateName?: string }

const CANDIDATE_IN_NAME = /(?:^|[^a-z0-9])((?:cand(?:idate)?|c|s|std|student)[-_ ]?\d{1,6}|[a-z]{1,3}\d{2,6})(?:[^a-z0-9]|$)/i;

export function candidateIdFromFileName(name: string): string | null {
  const stem = name.replace(/\.[a-z0-9]{1,5}$/i, '');
  const m = CANDIDATE_IN_NAME.exec(stem);
  if (!m) return null;
  return m[1].toUpperCase().replace(/^(?:CANDIDATE|CAND)[-_ ]?/, 'C').replace(/[-_ ]/g, '');
}

/** Parses a candidate manifest (CSV/TSV or JSON): candidate id, file name, optional name. */
export function parseManifest(text: string): CandidateMapping[] {
  const t = text.trim();
  if (t.startsWith('[') || t.startsWith('{')) {
    const raw = JSON.parse(t);
    const arr = Array.isArray(raw) ? raw : Array.isArray(raw.candidates) ? raw.candidates : [];
    return arr.map((r: any) => ({ fileName: String(r.fileName ?? r.file ?? ''), candidateId: String(r.candidateId ?? r.id ?? ''), candidateName: r.candidateName ?? r.name ? String(r.candidateName ?? r.name) : undefined }))
      .filter((r: CandidateMapping) => r.fileName && r.candidateId);
  }
  const lines = t.split(/\r?\n/).map((l) => l.split(/[,\t;]/).map((c) => c.trim().replace(/^"|"$/g, ''))).filter((c) => c.length >= 2);
  const header = lines[0]?.map((c) => c.toLowerCase()) ?? [];
  const hasHeader = header.some((h) => /file|candidate|id|name/.test(h));
  const idx = (re: RegExp, d: number) => { const i = header.findIndex((h) => re.test(h)); return hasHeader && i >= 0 ? i : d; };
  const iId = idx(/candidate|^id$/, 0), iFile = idx(/file/, 1), iName = idx(/^name|student|full/, 2);
  return (hasHeader ? lines.slice(1) : lines).map((c) => ({ candidateId: c[iId], fileName: c[iFile], candidateName: c[iName] || undefined })).filter((r) => r.candidateId && r.fileName);
}

export function createExamService(deps: ExamDeps) {
  const concurrency = Math.max(1, Math.min(8, Math.floor(deps.candidateConcurrency || 4)));
  const budget = deps.segmentBudgetMs ?? 8 * 60 * 1000;
  // Overnight: every script at once, so each step of all scripts shares one batch; one job runs the night.
  const OVERNIGHT_CONCURRENCY = 200;
  const OVERNIGHT_BUDGET_MS = 24 * 3600_000;
  const queueFor = (run: Pick<MarkingRun, 'mode'> | undefined) => (run?.mode === 'overnight' && deps.overnightQueue ? deps.overnightQueue : deps.queue);
  const maxCandidates = deps.maxCandidates ?? Number.MAX_SAFE_INTEGER;

  // Live viewers of an exam's events (this process). Other processes replay from the stored record.
  const listeners = new Map<string, Set<(ev: ExamEvent) => void>>();
  function subscribe(examId: string, fn: (ev: ExamEvent) => void): () => void {
    const set = listeners.get(examId) ?? new Set();
    set.add(fn);
    listeners.set(examId, set);
    return () => { set.delete(fn); if (!set.size) listeners.delete(examId); };
  }
  /** Appends an event to the record inside an update, so the event and the state change are saved together. */
  const emit = (e: ExamRecord, ev: Omit<ExamEvent, 'v' | 'seq' | 'at'>) => {
    e.eventSeq = (e.eventSeq ?? 0) + 1;
    (e.events ??= []).push({ v: 1, seq: e.eventSeq, at: now(), ...ev, message: ev.message.slice(0, 300) });
    if (e.events.length > 2000) e.events.splice(0, e.events.length - 2000);
  };

  // Serialises read-modify-write updates per exam (candidates are processed concurrently).
  const locks = new Map<string, Promise<unknown>>();
  async function mutate(userId: string, examId: string, fn: (e: ExamRecord) => void): Promise<ExamRecord> {
    const prev = locks.get(examId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      let before = 0;
      const rec = await deps.store.update(examId, userId, (e) => { before = e.eventSeq ?? 0; fn(e); });
      if (!rec) throw new ExamInputError('NOT_FOUND', 'Examination not found.', 404);
      const fresh = (rec.events ?? []).filter((ev) => ev.seq > before);
      if (fresh.length) for (const l of listeners.get(examId) ?? []) for (const ev of fresh) { try { l(ev); } catch { /* a viewer never breaks marking */ } }
      return rec;
    });
    locks.set(examId, run);
    try { return await run; } finally { if (locks.get(examId) === run) locks.delete(examId); }
  }

  async function load(userId: string, examId: string): Promise<ExamRecord> {
    const e = await deps.store.get(examId, userId);
    if (!e) throw new ExamInputError('NOT_FOUND', 'Examination not found.', 404);
    return e;
  }

  async function requirePremium(userId: string) {
    if (!deps.entitlement) return;
    const d = await deps.entitlement(userId);
    if (!d.allowed) throw new ExamInputError(d.code === 'UPGRADE_REQUIRED' ? 'UPGRADE_REQUIRED' : 'LIMIT_REACHED', d.message ?? 'Marking is not available on your plan.', d.code === 'UPGRADE_REQUIRED' ? 402 : 429, d.upgradeUrl ? { upgradeUrl: d.upgradeUrl } : undefined);
  }

  const audit = (e: ExamRecord, ev: Omit<AuditEvent, 'revision' | 'at'>) => { e.audit.push({ ...ev, revision: e.resultRevision, at: now() }); if (e.audit.length > 5000) e.audit.splice(0, e.audit.length - 5000); };
  const findSub = (e: ExamRecord, ref: string) => e.submissions.find((s) => s.id === ref) ?? e.submissions.find((s) => s.candidateId.toLowerCase() === ref.toLowerCase()) ?? e.submissions.find((s) => sameName(s.candidateName, ref) && !!s.candidateName);
  const findQuestion = (scheme: MarkingScheme, ref: string) => scheme.questions.find((q) => q.id === ref) ?? scheme.questions.find((q) => questionKey(q.number) === questionKey(ref));
  const latestScheme = (e: ExamRecord) => e.schemes[e.schemes.length - 1] ?? null;
  const confirmedScheme = (e: ExamRecord) => [...e.schemes].reverse().find((s) => s.status === 'confirmed') ?? null;

  // ── Exams ───────────────────────────────────────────────────────────────
  async function createExam(userId: string, input: { title?: string; course?: string; passPercent?: number; idLabel?: string } = {}): Promise<ExamRecord> {
    const passPercent = input.passPercent ?? 50;
    if (!(passPercent >= 0 && passPercent <= 100)) throw new ExamInputError('INVALID_REQUEST', 'passPercent must be between 0 and 100.');
    return deps.store.create(userId, {
      title: (input.title ?? 'Examination').trim().slice(0, 200) || 'Examination', ...(input.course?.trim() ? { course: input.course.trim().slice(0, 100) } : {}), ...(input.idLabel?.trim() ? { idLabel: input.idLabel.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 40) } : {}), passPercent, questionPaper: null, schemes: [], submissions: [], runs: [],
      results: {}, resultRevision: 0, audit: [], artifacts: [],
    } as Omit<ExamRecord, keyof OwnedRecord>);
  }

  // ── Marking scheme ──────────────────────────────────────────────────────
  function addSchemeVersion(e: ExamRecord, actor: string, v: { scheme: MarkingScheme | null; errors: string[]; warnings: string[]; source: SchemeVersion['source']; autoConfirm: boolean }): SchemeVersion {
    const prev = confirmedScheme(e)?.scheme ?? null;
    const status: SchemeVersion['status'] = v.errors.length || !v.scheme ? 'invalid' : v.autoConfirm && !v.warnings.length ? 'confirmed' : 'needs_confirmation';
    const sv: SchemeVersion = {
      version: (latestScheme(e)?.version ?? 0) + 1, status, scheme: v.scheme, errors: v.errors, warnings: v.warnings, source: v.source, createdAt: now(), createdBy: actor,
      ...(status === 'confirmed' ? { confirmedAt: now(), confirmedBy: actor } : {}), changedQuestionIds: v.scheme ? changedQuestions(prev, v.scheme) : [],
    };
    e.schemes.push(sv);
    if (status === 'confirmed' && v.scheme && prev) flagSchemeChange(e, sv);
    audit(e, { actor, type: 'scheme_version', after: { version: sv.version, status }, reason: v.source.note });
    return sv;
  }

  /** A changed scheme never silently rewrites existing marks: affected results are flagged instead. */
  function flagSchemeChange(e: ExamRecord, sv: SchemeVersion) {
    const changed = new Set(sv.changedQuestionIds ?? []);
    if (!changed.size) return;
    for (const r of Object.values(e.results)) for (const q of r.questions) {
      if (changed.has(q.questionId) && q.ai && !q.ai.reviewFlags.some((f) => f.code === 'scheme_changed')) {
        q.ai.reviewFlags.push({ code: 'scheme_changed', severity: 'high', detail: `The marking scheme changed (version ${sv.version}); re-mark this question or confirm the mark.` });
      }
    }
    e.resultRevision++;
  }

  async function setSchemeJson(userId: string, examId: string, input: unknown, opts: { confirm?: boolean } = {}) {
    const v = validateScheme(input);
    let sv: SchemeVersion | undefined;
    await mutate(userId, examId, (e) => { sv = addSchemeVersion(e, userId, { ...v, source: { kind: 'json', fileIds: [] }, autoConfirm: !!opts.confirm }); });
    return sv!;
  }

  async function confirmScheme(userId: string, examId: string, version?: number) {
    let out: SchemeVersion | undefined;
    await mutate(userId, examId, (e) => {
      const sv = version ? e.schemes.find((s) => s.version === version) : latestScheme(e);
      if (!sv) throw new ExamInputError('NO_SCHEME', 'No marking scheme has been uploaded for this examination.', 409);
      if (sv.status === 'invalid') throw new ExamInputError('SCHEME_INVALID', 'This scheme version has errors and cannot be confirmed.', 422, sv.errors);
      if (sv.status !== 'confirmed') {
        sv.status = 'confirmed'; sv.confirmedAt = now(); sv.confirmedBy = userId;
        audit(e, { actor: userId, type: 'scheme_confirmed', after: { version: sv.version } });
        flagSchemeChange(e, sv);
      }
      out = sv;
    });
    return out!;
  }

  /** Edits the marks of one question in the latest scheme, creating a new version. */
  async function editSchemeQuestion(userId: string, examId: string, questionRef: string, patch: { maxMarks?: number }) {
    const e = await load(userId, examId);
    const base = latestScheme(e)?.scheme ?? null;
    if (!base) throw new ExamInputError('NO_SCHEME', 'There is no structured scheme to edit yet.', 409);
    const q = findQuestion(base, questionRef);
    if (!q) throw new ExamInputError('UNKNOWN_QUESTION', `No question "${questionRef}" in the marking scheme.`, 404);
    const next = structuredClone(base);
    const nq = next.questions.find((x) => x.id === q.id)!;
    if (patch.maxMarks !== undefined) {
      if (nq.criteria.length === 1) nq.criteria[0].marks = patch.maxMarks;
      nq.maxMarks = patch.maxMarks;
      next.totalMarks = next.questions.reduce((a, x) => a + x.maxMarks, 0);
    }
    const v = validateScheme(next);
    let sv: SchemeVersion | undefined;
    await mutate(userId, examId, (r) => { sv = addSchemeVersion(r, userId, { ...v, source: { kind: 'edit', fileIds: [], note: `Question ${q.number}: ${JSON.stringify(patch)}` }, autoConfirm: false }); });
    return sv!;
  }

  async function storeUpload(userId: string, f: UploadFile, kind: 'pdf' | 'image' | 'document' | 'text') {
    return deps.fileStore.put({ userId, name: f.name.replace(/[^\w.\- ]/g, '_').slice(0, 120) || 'upload', mime: f.mime || 'application/octet-stream', kind, data: f.buffer, ttlMs: RETENTION_MS });
  }

  /** Stores the scheme (and optional question paper) and queues extraction. */
  async function submitSchemeDocuments(userId: string, examId: string, input: { scheme: UploadFile[]; questionPaper?: UploadFile; autoMark?: boolean }) {
    await deps.beforeAi?.(userId);
    if (!input.scheme.length) throw new ExamInputError('NO_SCHEME', 'Upload the official marking scheme.');
    await load(userId, examId);
    await requirePremium(userId);
    const schemeFileIds = [];
    for (const f of input.scheme) schemeFileIds.push({ fileId: (await storeUpload(userId, f, 'document')).id, name: f.name });
    let questionPaper: SchemeJobPayload['questionPaper'];
    if (input.questionPaper) {
      questionPaper = { fileId: (await storeUpload(userId, input.questionPaper, 'document')).id, name: input.questionPaper.name };
      await mutate(userId, examId, (e) => { e.questionPaper = { ...questionPaper!, documentId: undefined }; });
    }
    const { job } = await deps.queue.submit<SchemeJobPayload>({ type: 'exam.scheme', ownerId: userId, payload: { examId, schemeFileIds, questionPaper, autoMark: !!input.autoMark, actor: userId } });
    return job;
  }

  /**
   * No official marking scheme: queue an AI draft from the question paper (if given) or from the questions as
   * they appear on the candidates' scripts. A draft is never used until the teacher confirms it.
   */
  async function draftScheme(userId: string, examId: string, input: { questionPaper?: UploadFile } = {}) {
    await deps.beforeAi?.(userId);
    const exam = await load(userId, examId);
    await requirePremium(userId);
    let questionPaper: SchemeJobPayload['questionPaper'];
    if (input.questionPaper) {
      questionPaper = { fileId: (await storeUpload(userId, input.questionPaper, 'document')).id, name: input.questionPaper.name };
      await mutate(userId, examId, (e) => { e.questionPaper = { ...questionPaper!, documentId: undefined }; });
    } else if (exam.questionPaper) questionPaper = { fileId: exam.questionPaper.fileId, name: exam.questionPaper.name };
    if (!questionPaper && !exam.submissions.length) throw new ExamInputError('NO_SOURCE', 'Send the question paper or at least one candidate script so I can draft a marking scheme.');
    const { job } = await deps.queue.submit<SchemeJobPayload>({ type: 'exam.scheme', ownerId: userId, payload: { examId, schemeFileIds: [], questionPaper, autoMark: false, actor: userId, draft: true } });
    return job;
  }

  /** Why a mark ended up on the summary page instead of beside the answer, in words the lecturer (or the AI app) can act on. */
  function explainUnplaced(doc: { result: { pages: Array<{ source: string; elements: Array<{ id: string; checks: { region: string }; crossedOut?: boolean }> }> } }, res: CandidateResult, questions: string[], notRead?: string): Array<{ question: string; reason: string }> {
    const pages = doc.result.pages; const all = pages.flatMap((p) => p.elements.map((e) => ({ ...e, source: p.source }))); const byId = new Map(all.map((e) => [e.id, e]));
    return questions.map((n) => {
      const q = res.questions.find((x) => x.number === n);
      const fail = (reason: string) => ({ question: n, reason });
      if (!q) return fail('The question has no result.');
      if (effectiveMarks(q) === null) return fail('No mark was given, so there is nothing to draw.');
      if (notRead) return fail(notRead);
      if (!pages.length || !all.length) return fail('No handwriting was recognised on any page, so there are no positions to draw on.');
      if (pages.every((p) => p.source === 'pdf_text_layer')) return fail('The pages were read from a PDF text layer, which has no positions. The script needs to be read again with the handwriting recogniser.');
      const ids = [...new Set([...(q.ai?.evidenceElementIds ?? []), ...q.mappedElementIds])];
      if (!ids.length) return fail('No writing was matched to this question: the answer is not labelled with the question number, and the marker cited no lines.');
      const found = ids.map((id) => byId.get(id)).filter(Boolean) as typeof all;
      if (!found.length) return fail('The marks cite lines that are not in this reading of the script.');
      if (found.every((e) => e.crossedOut)) return fail('The matched writing is crossed out.');
      if (found.every((e) => e.checks.region !== 'ok' || e.source !== 'recognition')) return fail('The position of the matched writing could not be worked out reliably.');
      return fail('There was no free space beside the answer that avoids the handwriting.');
    });
  }

  // ── Skills for AI examiners: details, duplicates, reordering, document links, checks, history, integrity, audit ──────────────────────────────────────
  const idOf = (e: ExamRecord, id: string) => e.submissions.find((s) => s.id === id)?.candidateId ?? id;

  async function examDetails(userId: string, examId: string) {
    const e = await load(userId, examId); const sv = confirmedScheme(e); const draft = latestScheme(e); const results = Object.values(e.results);
    return { examId: e.id, title: e.title, course: e.course ?? null, idLabel: e.idLabel ?? 'Registration number', passPercent: e.passPercent, createdAt: e.createdAt, archived: !!e.archivedAt,
      scheme: sv?.scheme ? { status: 'confirmed', version: sv.version, questions: sv.scheme.questions.length, totalMarks: sv.scheme.totalMarks } : draft ? { status: draft.status, version: draft.version, questions: draft.scheme?.questions.length ?? 0, totalMarks: draft.scheme?.totalMarks ?? null } : null,
      registrationNumbers: e.submissions.map((s) => s.candidateId).slice(0, 300),
      counts: { scripts: e.submissions.length, marked: results.length, confirmed: results.filter((r) => r.questions.length && r.questions.every((q) => !!q.confirmed || !!q.override)).length, released: results.filter((r) => isReleased(r)).length, merged: (e.merges ?? []).filter((m) => !m.undoneAt).length },
      settings: { credit: (e.preferences ?? DEFAULT_PREFERENCES).credit, feedback: (e.preferences ?? DEFAULT_PREFERENCES).feedback, redCorrections: (e.preferences ?? DEFAULT_PREFERENCES).corrections, learnFromCorrections: (e.preferences ?? DEFAULT_PREFERENCES).learn !== false, verification: (e.preferences ?? DEFAULT_PREFERENCES).verification ?? 'standard', scanCleanup: e.scanCleanup ?? 'standard', markWithOwnAi: !!e.externalAi?.enabled, emailNotifications: e.notifications?.email !== false, stepMarks: (e.preferences ?? DEFAULT_PREFERENCES).notation ?? 'marks' } };
  }

  async function updateExam(userId: string, examId: string, patch: { title?: string; course?: string; passPercent?: number; idLabel?: string; notation?: 'marks' | 'codes' }) {
    const exam = await load(userId, examId); assertActive(exam); const change: Record<string, { before: unknown; after: unknown }> = {};
    const title = patch.title?.trim(); const course = patch.course?.trim(); const idLabel = patch.idLabel?.trim();
    if (title !== undefined && (!title || title.length > 200)) throw new ExamInputError('INVALID_REQUEST', 'The title must be 1 to 200 characters.');
    if (patch.passPercent !== undefined && !(patch.passPercent >= 0 && patch.passPercent <= 100)) throw new ExamInputError('INVALID_REQUEST', 'The pass mark is a percentage from 0 to 100.');
    if (patch.passPercent !== undefined && patch.passPercent !== exam.passPercent && Object.values(exam.results).some((r) => isReleased(r))) throw new ExamInputError('PASS_MARK_LOCKED', 'Results have been released, so the pass mark cannot change: students have already seen pass or fail.', 409);
    const u = await mutate(userId, examId, (e) => {
      if (title !== undefined && title !== e.title) { change.title = { before: e.title, after: title }; e.title = title; }
      if (course !== undefined && course !== (e.course ?? '')) { change.course = { before: e.course ?? null, after: course || null }; if (course) e.course = course.slice(0, 100); else delete e.course; }
      if (idLabel !== undefined && idLabel !== (e.idLabel ?? '')) { change.idLabel = { before: e.idLabel ?? null, after: idLabel || null }; if (idLabel) e.idLabel = idLabel.slice(0, 40); else delete e.idLabel; }
      if (patch.notation && patch.notation !== (e.preferences ?? DEFAULT_PREFERENCES).notation) { change.notation = { before: (e.preferences ?? DEFAULT_PREFERENCES).notation ?? 'marks', after: patch.notation }; e.preferences = { ...DEFAULT_PREFERENCES, ...(e.preferences ?? {}), notation: patch.notation }; e.resultRevision++; }
      if (patch.passPercent !== undefined && patch.passPercent !== e.passPercent) { change.passPercent = { before: e.passPercent, after: patch.passPercent }; e.passPercent = patch.passPercent; e.resultRevision++; }
      if (Object.keys(change).length) audit(e, { actor: userId, type: 'exam_update', before: Object.fromEntries(Object.entries(change).map(([k, v]) => [k, v.before])), after: Object.fromEntries(Object.entries(change).map(([k, v]) => [k, v.after])) });
    });
    return { updated: Object.keys(change), examId: u.id, title: u.title, course: u.course ?? null, passPercent: u.passPercent, idLabel: u.idLabel ?? null };
  }

  /** Is the latest marking scheme (draft or confirmed) consistent: marks add up, criteria add up, nothing vague? */
  async function validateSchemeOf(userId: string, examId: string) {
    const e = await load(userId, examId); const v = latestScheme(e); if (!v?.scheme) return { exists: false, valid: false, errors: ['There is no marking scheme yet.'], warnings: [] };
    const check = validateScheme(v.scheme); const problems: string[] = [...check.errors]; const sum = v.scheme.questions.reduce((a, q) => a + q.maxMarks, 0);
    if (Math.abs(sum - v.scheme.totalMarks) > 1e-9) problems.push(`The questions add up to ${sum} but the paper total is ${v.scheme.totalMarks}.`);
    for (const q of v.scheme.questions) { if (q.marking === 'criteria' && q.criteria.length) { const c = q.criteria.reduce((a, x) => a + x.marks, 0); if (Math.abs(c - q.maxMarks) > 1e-9) problems.push(`Question ${q.number}: the criteria add up to ${c}, not ${q.maxMarks}.`); } if (q.marking === 'criteria' && !q.criteria.length && !q.alternativePaths.length) problems.push(`Question ${q.number} has no criteria, so it is too vague to mark fairly.`); }
    return { exists: true, version: v.version, status: v.status, valid: problems.length === 0, errors: [...new Set(problems)], warnings: check.warnings, questions: v.scheme.questions.length, totalMarks: v.scheme.totalMarks };
  }

  async function scriptDetails(userId: string, examId: string, ref: string) {
    const e = await load(userId, examId); const sub = findSub(e, ref); if (!sub) throw new ExamInputError('UNKNOWN_CANDIDATE', `No script "${ref}".`, 404);
    const res = e.results[sub.id]; const p = await processing(userId, examId).then((x) => x.scripts.find((s) => s.submissionId === sub.id)).catch(() => undefined); const merge = (e.merges ?? []).find((m) => m.id === sub.mergeId);
    return { registrationNumber: sub.candidateId, scriptId: sub.id, pages: sub.pages, state: sub.state, identityFoundBy: sub.identity, madeUpLabel: isPlaceholderSub(sub), straightenedPhoto: sub.perspective?.note ?? null, scannedWithSmartScan: !!sub.scan, scanPages: sub.scan?.pages.length ?? 0, scanWarnings: [...new Set((sub.scan?.pages ?? []).flatMap((p) => p.issues))], reading: sub.reading ?? null, fileName: sub.fileName, format: sub.mime, uploadedAt: sub.uploadedAt, storedInMakdive: !sub.fromChat, readByMakdive: !!sub.documentId, markedBy: sub.via === 'ai_app' ? 'the AI app' : 'Makdive', testNamedOnPaper: sub.testName ?? null,
      pagesRead: p?.readPages ?? null, pageCheck: p ? { status: p.check.status, issues: p.check.issues.slice(0, 8) } : null,
      mergedFrom: sub.sources?.map((s) => ({ label: s.candidateId, file: s.fileName, pages: s.pages, becamePages: s.mergedPages })) ?? null, mergeId: merge?.id ?? null, mergeExcluded: merge?.excluded ?? [],
      marks: res ? (() => { const s = summaries(e).list.find((x) => x.submissionId === sub.id); return s ? { total: s.total, maxTotal: s.maxTotal, percent: s.percent, passed: s.passed, complete: s.complete, released: isReleased(res), penMarks: (res.pen ?? []).length } : null; })() : null };
  }

  async function detectDuplicates(userId: string, examId: string) {
    const e = await load(userId, examId); const hamming = (a: string, b: string) => { let n = 0; for (let i = 0; i < Math.min(a.length, b.length); i++) { const x = parseInt(a[i], 16) ^ parseInt(b[i], 16); n += [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4][x]; } return n; };
    const bySha = new Map<string, string[]>(); for (const s of e.submissions) if (s.sha256) bySha.set(s.sha256, [...(bySha.get(s.sha256) ?? []), s.candidateId]);
    const pages = (e.pages ?? []).filter((p) => p.fp && !p.blank); const samePages: Array<{ a: { script: string; page: number }; b: { script: string; page: number } }> = [];
    for (let i = 0; i < pages.length && samePages.length < 40; i++) for (let j = i + 1; j < pages.length && samePages.length < 40; j++) if (pages[i].submissionId !== pages[j].submissionId && hamming(pages[i].fp, pages[j].fp) <= 3) samePages.push({ a: { script: idOf(e, pages[i].submissionId), page: pages[i].n }, b: { script: idOf(e, pages[j].submissionId), page: pages[j].n } });
    const names = new Map<string, string[]>(); for (const s of e.submissions) if (s.candidateName) { const k = s.candidateName.toLowerCase().replace(/[^a-z]/g, '').split('').sort().join(''); names.set(k, [...(names.get(k) ?? []), s.candidateId]); }
    return { sameFile: [...bySha.values()].filter((v) => v.length > 1), samePageInDifferentScripts: samePages, sameNameOnDifferentScripts: [...names.values()].filter((v) => v.length > 1), note: 'A page that appears in two scripts may be scanned twice or handed in twice. Check before merging. Different students with the same name are reported too.' };
  }

  /** Puts the pages of one script in a new order. The original file is kept and the change can be undone (it is recorded as a merge of one script). */
  async function reorderScriptPages(userId: string, examId: string, ref: string, order: number[]) {
    const e = await load(userId, examId); const sub = findSub(e, ref); if (!sub) throw new ExamInputError('UNKNOWN_CANDIDATE', `No script "${ref}".`, 404);
    const want = Array.from({ length: sub.pages }, (_, i) => i + 1);
    if (order.length !== sub.pages || [...order].sort((a, b) => a - b).some((v, i) => v !== want[i])) throw new ExamInputError('BAD_PAGE_ORDER', `Give every page from 1 to ${sub.pages} exactly once, in the new order.`);
    if (order.every((v, i) => v === i + 1)) throw new ExamInputError('NO_CHANGE', 'That is already the order.', 409);
    const r = await mergeScripts(userId, examId, { primary: sub.id, scripts: [sub.id], order: order.map((page) => ({ submissionId: sub.id, page })), exclude: [], allowSingle: true });
    return { ...r, reordered: true, newOrder: order, undo: `makdive_undo_merge with mergeId ${r.mergeId}` };
  }

  /** Short-lived links the lecturer can open: the original scan, the marked paper and the marking report. */
  async function documentLinks(userId: string, examId: string, ref: string) {
    const e = await load(userId, examId); const sub = findSub(e, ref); if (!sub) throw new ExamInputError('UNKNOWN_CANDIDATE', `No script "${ref}".`, 404);
    const art = e.artifacts.find((a) => a.status === 'ready' && a.candidatePdfs[sub.id]); const ttl = 15 * 60 * 1000; const url = (id?: string) => (id ? deps.fileStore.signedUrl(id, ttl) : null);
    return { registrationNumber: sub.candidateId, original: sub.fromChat ? null : url(sub.fileId), markedPaper: art ? url(art.candidatePdfs[sub.id]) : null, markingReport: art?.candidateReports?.[sub.id] ? url(art.candidateReports[sub.id]) : null, markedPaperIsCurrent: art ? art.resultRevision === e.resultRevision : false, linksExpireInMinutes: 15, note: 'These links open the lecturer\u2019s own documents. Give them only to the lecturer, in this chat. For a permanent copy use Records.' };
  }

  /** The page as the marked copy's clean-up makes it, to compare with the original (makdive_get_script_page). */
  async function enhancedPage(userId: string, examId: string, ref: string, page: number) {
    const jpg = await pageImage(userId, examId, ref, page); const before = await sharp(jpg).metadata(); const c = await cleanScan(jpg, 'standard'); const after = await sharp(c.jpeg).metadata();
    return { jpeg: c.jpeg, original: { width: before.width ?? null, height: before.height ?? null }, enhanced: { width: after.width ?? null, height: after.height ?? null }, changes: c.changes, shapeUnchanged: Math.abs((after.height! / after.width!) - (before.height! / before.width!)) < 0.01 };
  }

  /** Every arithmetic and consistency check the code can make on one marked script: limits, sums, percentage, pass or fail, and the state of each question. */
  async function checkScript(userId: string, examId: string, ref: string) {
    const e = await load(userId, examId); const sub = findSub(e, ref); const res = sub ? e.results[sub.id] : undefined; const sv = confirmedScheme(e);
    if (!sub || !res) throw new ExamInputError('UNKNOWN_CANDIDATE', `No marked script "${ref}".`, 404); if (!sv?.scheme) throw new ExamInputError('NO_SCHEME', 'There is no confirmed marking scheme.', 409);
    const problems: string[] = []; let total = 0;
    for (const sq of sv.scheme.questions) if (!res.questions.some((q) => q.questionId === sq.id)) problems.push(`Question ${sq.number} has no result.`);
    for (const q of res.questions) {
      const m = effectiveMarks(q); if (m === null) { problems.push(`Question ${q.number} has no mark.`); continue; } total += m;
      if (m < 0 || m > q.maxMarks + 1e-9) problems.push(`Question ${q.number}: ${m} is outside 0 to ${q.maxMarks}.`);
      const crit = q.ai?.criterionResults ?? []; if (!q.override && crit.length && q.ai?.awardedMarks !== null && Math.abs(crit.reduce((a, c) => a + c.awardedMarks, 0) - (q.ai?.awardedMarks ?? 0)) > 1e-6) problems.push(`Question ${q.number}: the criteria do not add up to the mark.`);
    }
    if (total > sv.scheme.totalMarks + 1e-9) problems.push(`The total ${total} is above the paper's ${sv.scheme.totalMarks}.`);
    const percent = sv.scheme.totalMarks ? Math.round((1000 * total) / sv.scheme.totalMarks) / 10 : 0; const ledger = (e.pages ?? []).filter((p) => p.submissionId === sub.id);
    const quality = qualityOf({ sub, result: res, scheme: sv.scheme, ledger, markedPaper: !!e.artifacts.find((a) => a.status === 'ready')?.candidatePdfs?.[sub.id] });
    return { registrationNumber: sub.candidateId, valid: problems.length === 0, problems, total: Math.round(total * 100) / 100, maxTotal: sv.scheme.totalMarks, percent, passMark: e.passPercent, passed: percent >= e.passPercent, questions: res.questions.map((q) => { const a = assessmentState(q); return { question: q.number, marks: effectiveMarks(q), maxMarks: q.maxMarks, state: a.state, decidedBy: a.by, why: a.why.slice(0, 2) }; }), quality: { overall: quality.overall, measures: quality.measures.map((m) => ({ measure: m.label, score: m.score, reasons: m.reasons })), note: quality.note } };
  }

  const HISTORY_TYPES = new Set(['marked', 'remarked', 'override', 'confirm', 'release', 'merge', 'unmerge', 'reorder', 'layout', 'transcription_correction', 'exam_update', 'scheme_confirmed', 'scheme_version', 'archive', 'restore', 'export']);
  const eventLine = (e: ExamRecord, userId: string, a: AuditEvent) => ({ at: a.at, by: a.actor === userId ? 'the lecturer' : a.actor === 'makdive-ai' ? 'Makdive AI' : a.actor === 'ai-app' ? 'the AI app' : 'another user', type: a.type, script: a.candidateId ?? (a.submissionId ? idOf(e, a.submissionId) : null), question: a.questionId ?? null, before: a.before ?? null, after: a.after ?? null, reason: a.reason ?? null });
  async function approvalHistory(userId: string, examId: string, ref?: string, limit = 100) {
    const e = await load(userId, examId); const sub = ref ? findSub(e, ref) : undefined; if (ref && !sub) throw new ExamInputError('UNKNOWN_CANDIDATE', `No script "${ref}".`, 404);
    return { events: e.audit.filter((a) => HISTORY_TYPES.has(a.type) && (!sub || a.submissionId === sub.id)).slice(-Math.max(1, Math.min(300, limit))).reverse().map((a) => eventLine(e, userId, a)) };
  }
  async function auditReport(userId: string, examId: string, limit = 150) {
    const e = await load(userId, examId); const counts: Record<string, number> = {}; for (const a of e.audit) counts[a.type] = (counts[a.type] ?? 0) + 1;
    return { examId: e.id, title: e.title, events: e.audit.length, firstEventAt: e.audit[0]?.at ?? null, lastEventAt: e.audit[e.audit.length - 1]?.at ?? null, countsByType: counts, whoActed: [...new Set(e.audit.map((a) => (a.actor === userId ? 'the lecturer' : a.actor)))], recent: e.audit.slice(-Math.max(1, Math.min(300, limit))).reverse().map((a) => eventLine(e, userId, a)), merges: (e.merges ?? []).map((m) => ({ id: m.id, at: m.at, primary: idOf(e, m.primaryId), scripts: m.removed.length + 1, undone: !!m.undoneAt })), note: e.audit.length >= 5000 ? 'The trail keeps the latest 5000 events.' : undefined };
  }

  async function processingErrors(userId: string, examId: string) {
    const e = await load(userId, examId); const art = e.artifacts.find((a) => a.status === 'ready'); const p = await processing(userId, examId);
    return { failedScripts: e.submissions.filter((s) => s.state === 'failed').map((s) => ({ registrationNumber: s.candidateId, code: s.error?.code ?? null, message: s.error?.message ?? 'Processing failed.' })), workflowError: e.workflow?.error ?? null, runErrors: e.runs.filter((r) => r.error).slice(-5).map((r) => ({ at: r.finishedAt ?? r.createdAt, error: r.error })), markedPaperProblems: art?.problems ?? [], pageProblems: p.scripts.filter((s) => s.check.issues.some((i) => i.severity === 'error')).map((s) => ({ registrationNumber: s.candidateId, issues: s.check.issues.filter((i) => i.severity === 'error').slice(0, 4).map((i) => i.detail) })), canResume: p.canResume };
  }

  /** Are files, marks, totals and the marked papers consistent with each other? (The student record is checked by the tool, which can see the records.) */
  async function recordIntegrity(userId: string, examId: string) {
    const e = await load(userId, examId); const { list } = summaries(e); const art = e.artifacts.find((a) => a.status === 'ready'); const problems: Array<{ script: string; problem: string }> = [];
    for (const s of e.submissions) {
      if (!s.fromChat) { try { await deps.fileStore.read(s.fileId, userId); } catch { problems.push({ script: s.candidateId, problem: 'The stored scan could not be read. It may have expired or been removed.' }); } }
      for (const src of s.sources ?? []) { try { await deps.fileStore.read(src.fileId, userId); } catch { problems.push({ script: s.candidateId, problem: `The original file "${src.fileName}" that was merged in can no longer be read.` }); } }
      const res = e.results[s.id]; if (!res) continue; const sum = list.find((x) => x.submissionId === s.id);
      if (sum && Math.abs(sum.total - res.questions.reduce((a, q) => a + (effectiveMarks(q) ?? 0), 0)) > 1e-6) problems.push({ script: s.candidateId, problem: 'The total does not equal the sum of the question marks.' });
      if (res.questions.some((q) => { const m = effectiveMarks(q); return m !== null && (m < 0 || m > q.maxMarks + 1e-9); })) problems.push({ script: s.candidateId, problem: 'A question mark is outside its limits.' });
      if (art && !art.candidatePdfs[s.id] && !s.fromChat) problems.push({ script: s.candidateId, problem: 'Marked but the marked paper has not been drawn.' });
      if (art && art.candidatePdfs[s.id] && art.candidatePdfStamps[s.id] && art.candidatePdfStamps[s.id] !== pdfStamp(res, (e.preferences ?? DEFAULT_PREFERENCES).corrections, readKey(s))) problems.push({ script: s.candidateId, problem: 'The marked paper is older than the latest marks and needs redrawing.' });
      if (isReleased(res) && res.questions.some((q) => effectiveMarks(q) === null)) problems.push({ script: s.candidateId, problem: 'Released with a question that has no mark.' });
      if ((e.pages ?? []).filter((p) => p.submissionId === s.id).length && (e.pages ?? []).filter((p) => p.submissionId === s.id).length !== s.pages) problems.push({ script: s.candidateId, problem: 'The page check does not cover every page.' });
    }
    const ids = new Set(e.submissions.map((s) => s.candidateId.toLowerCase())); if (ids.size !== e.submissions.length) problems.push({ script: '(exam)', problem: 'Two scripts share the same identity.' });
    return { scriptsChecked: e.submissions.length, consistent: problems.length === 0, problems };
  }

  async function commonMistakesOf(userId: string, examId: string, limit?: number) {
    const e = await load(userId, examId); const sv = confirmedScheme(e); if (!sv?.scheme) throw new ExamInputError('NO_SCHEME', 'There is no confirmed marking scheme.', 409);
    const results = Object.values(e.results).filter((r) => r.questions.length); if (!results.length) throw new ExamInputError('NOTHING_MARKED', 'No script has been marked yet.', 409);
    return { examId: e.id, title: e.title, scriptsMarked: results.length, questions: commonMistakes(sv.scheme, results, limit), note: 'Counts and registration numbers only, taken from the reasons the marker gave for each lost mark. Reasons are grouped by wording, so similar ones may appear separately.' };
  }
  async function consistencyOf(userId: string, examId: string, opt: { minSimilarity?: number; minGapPercent?: number; limit?: number }) {
    const e = await load(userId, examId); const sv = confirmedScheme(e); if (!sv?.scheme) throw new ExamInputError('NO_SCHEME', 'There is no confirmed marking scheme.', 409);
    const results = Object.values(e.results).filter((r) => r.questions.length); if (results.length < 2) throw new ExamInputError('NOT_ENOUGH', 'At least two marked scripts are needed to compare.', 409);
    return { examId: e.id, title: e.title, scriptsCompared: results.length, ...consistency(sv.scheme, results, opt) };
  }

  async function cancelMarking(userId: string, examId: string) { await stopMarking(userId, examId); return { stopped: true, note: 'Marks already saved are kept. Use makdive_resume_processing to carry on.' }; }


  /**
   * Re-enhances one scanned page from its untouched original, when the AI app cannot read it well (for example to lift faint pencil). A different MODE keeps the page's
   * shape exactly, so marks and positions stay valid. Different corners or rotation move things, so they are allowed only before the script has marks.
   */
  async function reEnhancePage(userId: string, examId: string, ref: string, page: number, o: { mode?: EnhanceMode; rotate?: number; corners?: Corners }) {
    const exam = await load(userId, examId); assertActive(exam); const sub = findSub(exam, ref); if (!sub) throw new ExamInputError('UNKNOWN_CANDIDATE', `No script "${ref}".`, 404);
    if (!sub.scan) throw new ExamInputError('NOT_SCANNED', 'This script was not scanned from a photo (it is a PDF or typed work), so there is nothing to enhance. Ask for a clearer photo if it is hard to read.', 409);
    if (sub.scan.pages.some((p) => p.originalPage)) throw new ExamInputError('PDF_SCAN', 'This script came as a PDF of photos, which cannot be enhanced page by page. Ask for the photos themselves or a clearer scan.', 409);
    const sp = sub.scan.pages.find((p) => p.n === page); if (!sp) throw new ExamInputError('UNKNOWN_PAGE', `This script has ${sub.scan.pages.length} scanned page(s).`, 404);
    const res = exam.results[sub.id]; if (isReleased(res)) throw new ExamInputError('RELEASED', 'Results are released, so the page cannot change.', 409);
    const moves = o.rotate !== undefined || !!o.corners; if (moves && res?.questions.length) throw new ExamInputError('WOULD_MOVE_MARKS', 'Rotating or re-cropping would move the writing away from where the marks are drawn. Change the enhancement mode instead, or mark this script again after re-cropping it (ask the lecturer).', 409);
    const original = (await deps.fileStore.read(sp.originalFileId, userId)).data; const mode = (o.mode ?? (sp.mode as EnhanceMode));
    const r = await processPage(original, { mode, ...(o.rotate !== undefined ? { rotate: (((o.rotate % 360) + 360) % 360) as 0 | 90 | 180 | 270 } : {}), ...(o.corners ? { corners: o.corners } : sp.photoState === 'manual' && sp.corners ? { corners: sp.corners as Corners } : {}) });
    if (res?.questions.length && (Math.abs(r.width - sp.width) > 2 || Math.abs(r.height - sp.height) > 2)) throw new ExamInputError('WOULD_MOVE_MARKS', 'That setting changes the size of the page, which would move the marks. Nothing was changed.', 409);
    // Rebuild the script's file from every page's enhanced copy, with this page replaced.
    const pageIds: string[] = []; const images: Buffer[] = [];
    for (const p of sub.scan.pages) { if (p.n === page) { const id = (await deps.fileStore.put({ userId, name: `page-${p.n}-enhanced.jpg`, mime: 'image/jpeg', kind: 'image', data: r.enhanced, ttlMs: RETENTION_MS })).id; pageIds.push(id); images.push(r.enhanced); } else { pageIds.push(p.enhancedFileId); images.push((await deps.fileStore.read(p.enhancedFileId, userId)).data); } }
    const single = images.length === 1; const data = single ? images[0] : await imagesToPdf(images, { correct: false });
    const stored = await deps.fileStore.put({ userId, name: sub.fileName, mime: single ? 'image/jpeg' : 'application/pdf', kind: single ? 'image' : 'pdf', data, ttlMs: RETENTION_MS });
    await ensureLedger(userId, examId).catch(() => undefined);
    await mutate(userId, examId, (e) => {
      const x = e.submissions.find((y) => y.id === sub.id); if (!x?.scan) return; const q = x.scan.pages.find((y) => y.n === page)!;
      x.fileId = stored.id; x.mime = single ? 'image/jpeg' : 'application/pdf'; x.sha256 = sha256(data); x.scan.pages.forEach((y, i) => { y.enhancedFileId = pageIds[i]; });
      Object.assign(q, { mode: r.mode, photoState: r.state, width: r.width, height: r.height, issues: r.quality.issues.map((i) => i.code), corners: r.cornersFrac ?? q.corners, at: now() }); if (o.rotate !== undefined) q.rotation = r.rotation;
      // Different pixels: the next reading starts from this page. With no marks yet the old reading is dropped; with marks the positions stay valid (same shape).
      if (!e.results[x.id]?.questions.length) { delete x.documentId; delete x.reading; delete x.ledgered; e.pages = (e.pages ?? []).filter((p) => p.submissionId !== x.id); }
      e.resultRevision++; audit(e, { actor: userId, type: 'enhance', submissionId: x.id, candidateId: x.candidateId, after: { page, mode: r.mode, state: r.state } } as never);
    });
    pageCache.delete(`${sub.fileId}:${page}`);
    return { jpeg: await sharp(r.enhanced).resize({ width: 2200, height: 2200, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer(), registrationNumber: sub.candidateId, page, mode: r.mode, photoState: r.state, applied: r.applied, issues: r.quality.issues.map((i) => ({ code: i.code, severity: i.severity, message: i.message })), shapeChanged: false, readingReset: !res?.questions.length };
  }

  // ── Reading supplied by the AI app, with positions from Makdive ────────────────────────────────────────────────────────────────────────────────
  /** The page as the AI app sees it (upright), with every row of writing outlined and numbered. Makdive found the rows from the ink, so their boxes are exact. */
  async function pageLines(userId: string, examId: string, ref: string, page: number) {
    const exam = await load(userId, examId); const sub = findSub(exam, ref); if (!sub) throw new ExamInputError('UNKNOWN_CANDIDATE', `No script "${ref}".`, 404);
    if (page < 1 || page > sub.pages) throw new ExamInputError('UNKNOWN_PAGE', `This script has ${sub.pages} page(s); page ${page} does not exist.`, 404);
    const jpg = await pageImage(userId, examId, ref, page); const d = await detectInkLines(jpg); const labelled = await numberedPage(jpg, d);
    const doc = sub.documentId ? await deps.documents.get(userId, sub.documentId).catch(() => null) : null; const mine = doc?.result.pipelineVersion === AI_READING;
    const already = mine ? doc!.result.pages.find((p) => p.page === page)?.elements.filter((e) => !e.needsReview || e.text).length ?? 0 : 0;
    const r4 = (n: number) => Math.round(n * 10000) / 10000;
    return { jpeg: labelled, registrationNumber: sub.candidateId, page, totalPages: sub.pages, pageId: `${sub.id.slice(0, 8)}-p${page}`, lines: d.lines.map((l) => ({ id: l.id, box: { x0: r4(l.box.x0), y0: r4(l.box.y0), x1: r4(l.box.x1), y1: r4(l.box.y1) } })), notes: d.notes,
      alreadyRead: already, readerNow: sub.reading ? { state: sub.reading.state, ...(sub.reading.message ? { why: sub.reading.message } : {}) } : null };
  }

  async function submitPageReading(userId: string, examId: string, ref: string, page: number, input: { lines: Array<{ id: string; text: string; latex?: string; question?: string; crossedOut?: boolean; unclear?: boolean }>; pageNote?: string }) {
    const exam = await load(userId, examId); assertActive(exam); const sub = findSub(exam, ref); if (!sub) throw new ExamInputError('UNKNOWN_CANDIDATE', `No script "${ref}".`, 404);
    if (sub.fromChat) throw new ExamInputError('NOT_A_SCAN', 'This script was marked from text in the chat; there is no page image to read.', 409);
    if (page < 1 || page > sub.pages) throw new ExamInputError('UNKNOWN_PAGE', `This script has ${sub.pages} page(s); page ${page} does not exist.`, 404);
    const existing = sub.documentId ? await deps.documents.get(userId, sub.documentId).catch(() => null) : null;
    if (existing && existing.result.pipelineVersion !== AI_READING && existing.result.pages.some((p) => p.source === 'recognition' && p.elements.length)) throw new ExamInputError('ALREADY_READ', 'Makdive has already read this script with its own reader, so its positions are in place. Use makdive_detect_regions and makdive_annotate_script instead.', 409);
    const scheme = confirmedScheme(exam)?.scheme; const valid = new Map((scheme?.questions ?? []).map((q) => [questionKey(q.number), q.number]));
    const jpg = await pageImage(userId, examId, ref, page); const d = await detectInkLines(jpg); const byId = new Map(d.lines.map((l) => [l.id, l]));
    const seen = new Set<string>(); const problems: string[] = [];
    for (const l of input.lines) {
      if (!byId.has(l.id)) problems.push(`${l.id} is not a row on page ${page}. The rows are ${d.lines[0]?.id ?? 'none'} to ${d.lines[d.lines.length - 1]?.id ?? 'none'} (makdive_get_page_lines).`); else if (seen.has(l.id)) problems.push(`${l.id} is given twice.`); seen.add(l.id);
      if (l.question && scheme && !valid.has(questionKey(l.question))) problems.push(`${l.id}: question "${l.question}" is not in the marking scheme (${[...valid.values()].join(', ')}).`);
      if (!l.text.trim() && !l.unclear) problems.push(`${l.id}: give the text, or set unclear: true if you cannot read it.`);
    }
    if (problems.length) throw new ExamInputError('BAD_READING', problems.slice(0, 8).join(' '), 422);
    const W = d.width || 1000, H = d.height || 1000; const given = new Map(input.lines.map((l) => [l.id, l]));
    const elements = d.lines.map((l) => {
      const g = given.get(l.id); const unread = !g; const unclear = unread || !!g.unclear; const why = unread ? 'This row of writing was not transcribed by the AI app.' : g!.unclear ? 'The AI app could not read this row with confidence.' : null;
      return { id: `p${page}-${l.id}`, type: (g?.latex ? 'equation' : 'paragraph') as 'equation' | 'paragraph', text: unread ? '' : g!.text.trim().slice(0, 800), latex: g?.latex?.slice(0, 800) ?? null, table: null, region: { x0: Math.round(l.box.x0 * 1000), y0: Math.round(l.box.y0 * 1000), x1: Math.round(l.box.x1 * 1000), y1: Math.round(l.box.y1 * 1000) },
        legibility: (unclear ? 'unclear' : 'clear') as 'clear' | 'unclear', uncertainSpans: [], crossedOut: !!g?.crossedOut, handwritten: true, language: 'en', ...(g?.question ? { assignedQuestion: g.question.slice(0, 20) } : {}),
        checks: { region: 'ok' as const }, signals: unclear ? [{ source: 'model_legibility' as const, severity: 'high' as const, detail: why! }] : [], uncertainty: (unclear ? 'high' : 'low') as 'high' | 'low', flags: why ? [why] : [], needsReview: unclear };
    });
    const mk = (n: number) => ({ page: n, source: 'recognition' as const, width: 1000, height: 1000, deskewDegrees: 0, transforms: ['Page as displayed. Words supplied by the AI app; positions detected from the ink by Makdive.'], quality: { width: W, height: H, estimatedDpi: null, contrast: 1, sharpness: 1, warnings: [] }, elements: [] as typeof elements, readingOrder: [] as string[], languages: ['en'], notes: ['Not read yet.'], needsReview: true });
    const prev = existing && existing.result.pipelineVersion === AI_READING ? existing.result : null;
    const pages = Array.from({ length: sub.pages }, (_, i) => prev?.pages.find((p) => p.page === i + 1) ?? mk(i + 1));
    const idx = page - 1; pages[idx] = { ...mk(page), width: 1000, height: Math.round((1000 * H) / W), elements: elements as never, readingOrder: elements.map((e) => e.id), notes: [input.pageNote?.slice(0, 300) ?? 'Read by the AI app.'], needsReview: elements.some((e) => e.needsReview) } as never;
    const result = { pipelineVersion: AI_READING, file: { name: sub.fileName, sha256: sub.sha256, format: (sub.mime === 'application/pdf' ? 'pdf' : 'image') as 'pdf' | 'image', totalPages: sub.pages }, pages, needsReview: pages.some((p) => p.needsReview), model: 'ai-app', usage: { input: 0, output: 0 }, limitations: ['Words were transcribed by the AI app from the page image. Makdive did not read them itself; it found where the writing is from the ink.'] };
    await ensureLedger(userId, examId);
    const rec = await deps.documents.saveReading(userId, { ...(existing && prev ? { id: existing.id } : {}), sourceFileId: sub.fileId, result: result as never });
    await mutate(userId, examId, (e) => {
      const s = e.submissions.find((x) => x.id === sub.id); if (!s) return; s.documentId = rec.id; s.reading = { state: 'read', at: now(), code: 'AI_APP', message: 'Words transcribed by the AI app; positions detected by Makdive from the ink.' };
      const p = (e.pages ?? []).find((x) => x.submissionId === sub.id && x.n === page); if (p) Object.assign(p, pageFacts(pages[idx] as never), { read: true, readAt: now(), questions: [...new Set(elements.map((x) => x.assignedQuestion).filter(Boolean) as string[])].slice(0, 12) });
      e.resultRevision++; audit(e, { actor: userId, type: 'reading', submissionId: s.id, candidateId: s.candidateId, after: { page, rows: elements.length, untranscribed: elements.filter((x) => !x.text && x.needsReview).length, unclear: elements.filter((x) => x.needsReview).length } } as never);
    });
    const after = await load(userId, examId); const sub2 = findSub(after, ref)!; const readPages = (after.pages ?? []).filter((p) => p.submissionId === sub2.id && p.read).length;
    const questions = [...new Set(elements.map((x) => x.assignedQuestion).filter(Boolean) as string[])];
    return { registrationNumber: sub.candidateId, page, rowsFound: d.lines.length, rowsTranscribed: input.lines.length, rowsNeedingReview: elements.filter((x) => x.needsReview).length, questionsOnThisPage: questions, pagesRead: `${readPages} of ${sub.pages}`,
      next: readPages < sub.pages ? `Read the remaining pages (makdive_get_page_lines, then makdive_submit_page_reading for each).` : 'Every page is read. Call makdive_finish_marking: the marks will now be drawn beside the answers.' };
  }


  /**
   * The AI app marks from the numbered page pictures and cites rows ("p2-L5") as its evidence. Makdive builds the reading from those citations, so positions come from the
   * ink and the marks can be drawn beside the answers without a separate reading step. Text is what the AI app quoted; rows it never cited stay "not transcribed" and
   * protected. Citations from an earlier marking are kept when a later one adds to them.
   */
  async function readFromRows(userId: string, examId: string, ref: string, cites: Array<{ id: string; quote?: string; question?: string }>) {
    const rowOf = (id: string) => /^p(\d+)-L(\d+)$/.exec(id); const byPage = new Map<number, Map<string, { text: string; question?: string }>>();
    const exam0 = await load(userId, examId); const sub0 = findSub(exam0, ref); if (!sub0) return { pages: 0 };
    const prev = sub0.documentId ? await deps.documents.get(userId, sub0.documentId).catch(() => null) : null;
    if (prev && prev.result.pipelineVersion !== AI_READING) return { pages: 0 }; // Makdive has its own reading: its ids are used as they are
    for (const pg of prev?.result.pages ?? []) for (const el of pg.elements) { const m = rowOf(el.id); if (m && el.text) (byPage.get(pg.page) ?? byPage.set(pg.page, new Map()).get(pg.page)!).set(`L${m[2]}`, { text: el.text, ...((el as { assignedQuestion?: string }).assignedQuestion ? { question: (el as { assignedQuestion?: string }).assignedQuestion } : {}) }); }
    let touched = 0;
    for (const c of cites) { const m = rowOf(c.id); if (!m) continue; const page = Number(m[1]); (byPage.get(page) ?? byPage.set(page, new Map()).get(page)!).set(`L${m[2]}`, { text: (c.quote ?? '').trim() || (byPage.get(page)?.get(`L${m[2]}`)?.text ?? ''), ...(c.question ? { question: c.question } : {}) }); touched++; }
    if (!touched) return { pages: 0 };
    for (const [page, rows] of byPage) await submitPageReading(userId, examId, ref, page, { lines: [...rows].map(([id, v]) => ({ id, text: v.text, ...(v.question ? { question: v.question } : {}), ...(v.text ? {} : { unclear: true }) })) });
    return { pages: byPage.size };
  }


  /** When ChatGPT is the examiner (this server has no AI of its own): who still needs marking, in groups sized to what one look at the pages can hold. */
  async function chatPlan(userId: string, examId: string) {
    const e = await load(userId, examId); const todo = e.submissions.filter((s) => !e.results[s.id]?.questions.some((q) => q.ai || q.override) && s.fileId);
    const avg = todo.length ? Math.max(1, todo.reduce((a, s) => a + s.pages, 0) / todo.length) : 1; const perGroup = Math.max(1, Math.min(10, Math.floor(20 / avg)));
    const batches: Array<Array<{ registrationNumber: string; pages: number }>> = []; for (let i = 0; i < todo.length; i += perGroup) batches.push(todo.slice(i, i + perGroup).map((s) => ({ registrationNumber: s.candidateId, pages: s.pages })));
    return { toMark: todo.length, alreadyMarked: e.submissions.length - todo.length, scriptsPerGroup: perGroup, groups: batches.length, nextGroup: batches[0] ?? [], allGroups: batches.slice(0, 30) };
  }

  // ── Visual marking: what an AI app needs to see where the writing is, and to place marks itself ─────────────────────────────────────────────────────
  const pageIdOf = (sub: Submission, page: number) => `${sub.id.slice(0, 8)}-${sub.sha256.slice(0, 8)}-p${page}`;
  const COORDINATES = 'All positions are fractions from 0 to 1 of the page image as served by makdive_get_script_page (upright, not deskewed or cropped). Origin (0,0) is the TOP-LEFT corner; x grows to the right and y grows DOWN. A box is {x0,y0,x1,y1}: top-left then bottom-right.';

  /** Where the writing is on one page, which question each piece belongs to, and where a mark can go without covering anything. */
  async function detectRegions(userId: string, examId: string, ref: string, page: number) {
    const exam = await load(userId, examId); const sub = findSub(exam, ref);
    if (!sub) throw new ExamInputError('UNKNOWN_CANDIDATE', `No script "${ref}".`, 404);
    if (sub.fromChat) throw new ExamInputError('NOT_STORED', 'This script was marked from photos in a chat and Makdive holds no scan of it, so it has no positions.', 409);
    if (!Number.isInteger(page) || page < 1 || page > sub.pages) throw new ExamInputError('UNKNOWN_PAGE', `This script has ${sub.pages} page(s).`, 404);
    const doc = await docFor(userId, examId, sub); if (!doc) throw new ExamInputError('NOT_READ', 'Makdive has not been able to read this script yet, so it has no positions.', 409);
    const geo = elementBoxes(doc.result).find((g) => g.page === page); const pg = doc.result.pages.find((x) => x.page === page);
    if (!geo || !pg) throw new ExamInputError('UNKNOWN_PAGE', 'That page was not read.', 404);
    const scheme = confirmedScheme(exam)?.scheme ?? null; const match = scheme ? matchAnswers(doc.result, doc.corrections, scheme) : null;
    const numberOf = new Map((scheme?.questions ?? []).map((q) => [q.id, q.number])); const assign = new Map((match?.elements ?? []).map((m) => [m.id, { q: m.questionIds.map((id) => numberOf.get(id) ?? id), how: m.how }]));
    const kindOf = (t: string) => (t === 'equation' ? 'equation' : t === 'table' ? 'table' : t === 'figure' ? 'diagram' : t === 'marginal_note' ? 'margin_note' : t === 'page_number' || t === 'header_footer' ? 'header_footer' : 'text');
    const usable = geo.elements.filter((e) => e.usable);
    const elements = usable.slice(0, 150).map((e) => ({ id: e.id, kind: kindOf(e.type), box: e.box, text: e.text.replace(/\s+/g, ' ').slice(0, 140), ...(e.latex ? { latex: e.latex.slice(0, 140) } : {}), questions: assign.get(e.id)?.q ?? [], matchedBy: assign.get(e.id)?.how ?? null, crossedOut: e.crossedOut, uncertainReading: e.uncertain, handwritten: e.handwritten }));
    const lines = usable.filter((e) => !e.crossedOut).flatMap((e) => { const parts = e.text.split(/\r?\n/).filter((t) => t.trim()); if (parts.length < 2) return []; const h = (e.box.y1 - e.box.y0) / parts.length; return parts.map((t, i) => ({ elementId: e.id, text: t.trim().slice(0, 100), box: { x0: e.box.x0, x1: e.box.x1, y0: e.box.y0 + i * h, y1: e.box.y0 + (i + 1) * h }, approximate: true })); }).slice(0, 150);
    const byQ = new Map<string, PageBox[]>(); for (const e of elements) for (const q of e.questions) byQ.set(q, [...(byQ.get(q) ?? []), e.box]);
    const questions = [...byQ.entries()].map(([number, bs]) => ({ question: number, box: { x0: Math.min(...bs.map((b) => b.x0)), y0: Math.min(...bs.map((b) => b.y0)), x1: Math.max(...bs.map((b) => b.x1)), y1: Math.max(...bs.map((b) => b.y1)) }, elementIds: elements.filter((e) => e.questions.includes(number)).map((e) => e.id) })).sort((a, b) => a.box.y0 - b.box.y0);
    const writing = usable.filter((e) => !e.crossedOut).map((e) => e.box);
    return { registrationNumber: sub.candidateId, scriptId: sub.id, page, totalPages: sub.pages, pageId: pageIdOf(sub, page), coordinateSystem: COORDINATES, reliable: geo.reliable && usable.length > 0, readingSource: pg.source, pageAspectHeightOverWidth: Math.round(geo.aspect * 1000) / 1000,
      elements, lines, questions, freeSpace: freeSpace(writing), notes: [...(geo.reliable ? [] : ['This page was not read with the handwriting recogniser, so there are no reliable positions.']), ...(usable.length < geo.elements.length ? [`${geo.elements.length - usable.length} item(s) had no reliable position and are left out.`] : []), 'Lines inside one element are split evenly by height, so their boxes are approximate.'] };
  }

  const COVERING = new Set(['tick', 'cross', 'mark', 'comment']); const OUTLINE = new Set(['circle', 'underline', 'highlight', 'box']); const COLOURS = new Set(['red', 'green', 'blue', 'black', 'orange']);
  interface AnnotationInput { page: number; pageId?: string; question?: string; type: 'tick' | 'cross' | 'circle' | 'underline' | 'highlight' | 'box' | 'mark' | 'comment'; x: number; y: number; width?: number; height?: number; colour?: string; comment?: string; confidence?: number; evidence?: string; criterion?: string }

  /**
   * The annotations an AI app asks for are CHECKED before anything is drawn: inside the page, a sensible size, confident enough, and (for ticks, crosses, marks and comments)
   * clear of every line of handwriting. A rejected one comes back with the reason and, where possible, a free place to try instead. Nothing is guessed or clamped silently.
   */
  function checkAnnotation(a: AnnotationInput, geo: { aspect: number; elements: Array<{ id: string; box: PageBox; usable: boolean; crossedOut: boolean }> }, taken: PageBox[]): { problems: string[]; effective: PageBox; suggestion?: { x: number; y: number; width: number; height: number } } {
    const problems: string[] = []; const text = (a.comment ?? '').trim();
    const w0 = a.type === 'tick' || a.type === 'cross' ? SYMBOL : COVERING.has(a.type) ? Math.max(text.length, 1) * NOTE_CHAR : a.width ?? 0;
    const h0 = a.type === 'tick' || a.type === 'cross' ? SYMBOL / geo.aspect : a.type === 'mark' || a.type === 'comment' ? 0.024 / geo.aspect : a.height ?? 0;
    const eff: PageBox = { x0: a.x, y0: a.y, x1: a.x + w0, y1: a.y + h0 };
    if (![a.x, a.y].every((n) => Number.isFinite(n))) problems.push('x and y must be numbers.');
    if (OUTLINE.has(a.type) && !((a.width ?? 0) > 0 && (a.height ?? 0) > 0)) problems.push(`A ${a.type} needs a width and a height.`);
    if (a.x < -0.001 || a.y < -0.001 || eff.x1 > 1.002 || eff.y1 > 1.002) problems.push(`It does not fit on the page (it would run to x=${eff.x1.toFixed(3)}, y=${eff.y1.toFixed(3)}; the page is 0 to 1 in both directions).`);
    if (OUTLINE.has(a.type) && ((a.width ?? 0) > 0.7 || (a.height ?? 0) > 0.25)) problems.push('That outline is too large to mark one piece of working. Mark the specific lines.');
    if ((a.type === 'mark' || a.type === 'comment') && !text) problems.push('Write the text in comment.');
    if ((a.type === 'mark' || a.type === 'comment') && text.length > 80) problems.push('Keep the text to 80 characters; put longer feedback in the question feedback.');
    if (a.colour && !COLOURS.has(a.colour)) problems.push('colour must be red, green, blue, black or orange.');
    const conf = a.confidence ?? 0.7; if (conf < 0.6) problems.push(`Confidence ${conf} is below 0.6. Put this in the question feedback instead of on the paper.`);
    const writing = geo.elements.filter((e) => e.usable && !e.crossedOut);
    if (COVERING.has(a.type)) {
      const covered = writing.filter((e) => overlapArea(e.box, eff) > 0.08 * boxArea(eff)); const clash = taken.some((t) => overlapArea(t, eff) > 0.05 * boxArea(eff));
      if (covered.length) problems.push(`It would cover handwriting (${covered.slice(0, 3).map((e) => e.id).join(', ')}).`);
      if (clash) problems.push('It overlaps another mark.');
      if (covered.length || clash) {
        const free = freeSpace(writing.map((e) => e.box));
        const wantW = eff.x1 - eff.x0, wantH = eff.y1 - eff.y0;
        for (const f of free) { if (f.box.x1 - f.box.x0 < wantW + 0.004) continue; const y = Math.min(Math.max(a.y, f.box.y0 + 0.002), f.box.y1 - wantH - 0.002); const x = f.where === 'between_lines' ? Math.min(Math.max(a.x, f.box.x0), f.box.x1 - wantW) : f.box.x0 + 0.004; const b = { x0: x, y0: y, x1: x + wantW, y1: y + wantH }; if (f.box.y1 - f.box.y0 >= wantH + 0.004 && !taken.some((t) => overlapArea(t, b) > 0) && !writing.some((e) => overlapArea(e.box, b) > 0)) { problems.push(`Try x=${x.toFixed(3)}, y=${y.toFixed(3)} (${f.where.replace('_', ' ')}).`); return { problems, effective: eff, suggestion: { x: x, y: y, width: wantW, height: wantH } }; } }
      }
    } else if (OUTLINE.has(a.type) && (a.width ?? 0) > 0) {
      const onWriting = writing.reduce((s, e) => s + overlapArea(e.box, { x0: a.x, y0: a.y, x1: a.x + (a.width ?? 0), y1: a.y + (a.height ?? 0) }), 0);
      if (a.type === 'underline' ? !writing.some((e) => Math.min(e.box.x1, a.x + (a.width ?? 0)) - Math.max(e.box.x0, a.x) > 0.5 * Math.min(a.width ?? 0, e.box.x1 - e.box.x0) && Math.abs(a.y + (a.height ?? 0) - e.box.y1) <= 0.02) : onWriting < 0.2 * boxArea({ x0: a.x, y0: a.y, x1: a.x + (a.width ?? 0), y1: a.y + (a.height ?? 0) })) problems.push(`A ${a.type} must sit on the working it marks, and it is not on any handwriting. Use makdive_detect_regions for the line's box${a.type === 'underline' ? ' (an underline is drawn along the bottom edge of its box)' : ''}.`);
    }
    return { problems: problems.filter((p) => !p.startsWith('Try ')).length === problems.length ? problems : problems, effective: eff };
  }

  /** Adds (and removes) the AI app's own annotations on one script. Checked first; editable and removable later; every change is on the audit trail. */
  async function placeAnnotations(userId: string, examId: string, ref: string, input: { annotations?: AnnotationInput[]; remove?: string[]; dryRun?: boolean }) {
    const exam = await load(userId, examId); assertActive(exam); const sub = findSub(exam, ref);
    if (!sub || !exam.results[sub.id]) throw new ExamInputError('UNKNOWN_CANDIDATE', `No marked script "${ref}". Save the marks first.`, 404);
    if (isReleased(exam.results[sub.id])) throw new ExamInputError('RELEASED', 'The results are released. Changing the paper would change what students see; ask the lecturer.', 409);
    const doc = sub.fromChat ? null : await docFor(userId, examId, sub); const geos = doc ? elementBoxes(doc.result) : [];
    const added: PenMark[] = []; const rejected: Array<{ index: number; problems: string[]; suggestion?: { x: number; y: number; width: number; height: number } }> = [];
    const existing = (exam.results[sub.id].pen ?? []); const takenByPage = new Map<number, PageBox[]>();
    const asBox = (m: PenMark): PageBox => ({ x0: Math.min(m.x0, m.x1), y0: Math.min(m.y0, m.y1), x1: m.kind === 'tick' || m.kind === 'cross' ? m.x0 + SYMBOL : m.kind === 'note' ? m.x0 + (m.text ?? '').length * NOTE_CHAR : Math.max(m.x0, m.x1), y1: Math.max(m.y0, m.y1) + (m.kind === 'note' ? 0.02 : 0) });
    for (const m of existing) if (m.kind === 'tick' || m.kind === 'cross' || m.kind === 'note') takenByPage.set(m.page, [...(takenByPage.get(m.page) ?? []), asBox(m)]);
    (input.annotations ?? []).forEach((a, index) => {
      const geo = geos.find((g) => g.page === a.page);
      const bad = (problems: string[]) => rejected.push({ index, problems });
      if (!doc || !geo) return bad([doc ? `Page ${a.page} does not exist or was not read.` : 'Makdive holds no reading of this script, so it cannot check where things are. Have it read first (makdive_detect_regions).']);
      if (!geo.reliable) return bad(['This page has no reliable positions (it was not read with the handwriting recogniser), so an annotation cannot be placed safely.']);
      if (a.pageId && a.pageId !== pageIdOf(sub, a.page)) return bad(['pageId does not match this script and page.']);
      if (a.evidence && !geo.elements.some((e) => e.id === a.evidence)) return bad([`evidence "${a.evidence}" is not an element on page ${a.page}.`]);
      const chk = checkAnnotation(a, geo, takenByPage.get(a.page) ?? []);
      if (chk.problems.some((p) => !p.startsWith('Try '))) { rejected.push({ index, problems: chk.problems, ...(chk.suggestion ? { suggestion: chk.suggestion } : {}) }); return; }
      const kind: PenKind = a.type === 'mark' || a.type === 'comment' ? 'note' : a.type;
      const text = kind === 'note' ? (a.comment ?? '').trim().replace(/\s+/g, ' ').slice(0, 80) : (a.comment ?? '').trim().slice(0, 80);
      const c = (v: number) => Math.min(1, Math.max(0, v));
      added.push({ id: randomUUID().slice(0, 8), page: a.page, kind, x0: c(a.x), y0: c(a.y), x1: c(a.x + (a.width ?? 0)), y1: c(a.y + (a.height ?? 0)), ...(text ? { text } : {}), by: 'ai-app', at: now(), ...(a.colour ? { colour: a.colour as PenColour } : {}), confidence: a.confidence ?? 0.7, ...(a.evidence ? { evidence: a.evidence } : {}), ...(a.question ? { question: a.question } : {}), ...(a.criterion ? { criterion: a.criterion } : {}), source: 'ai_app' });
      takenByPage.set(a.page, [...(takenByPage.get(a.page) ?? []), chk.effective]);
    });
    const removable = new Set(existing.filter((m) => m.source === 'ai_app').map((m) => m.id)); const removed = (input.remove ?? []).filter((id) => removable.has(id)); const notRemoved = (input.remove ?? []).filter((id) => !removable.has(id));
    if (input.dryRun || (!added.length && !removed.length)) return { dryRun: !!input.dryRun, added: [], wouldAdd: added.length, rejected, removed: [], notRemoved, note: notRemoved.length ? 'Only annotations made by the AI app can be removed here; the lecturer\'s own marks are theirs.' : undefined };
    await mutate(userId, examId, (e) => {
      const r = e.results[sub.id]; const list = (r.pen ?? []).filter((m) => !removed.includes(m.id));
      if (list.length + added.length > 300) throw new ExamInputError('TOO_MANY_MARKS', 'This script already has 300 pen marks.', 409);
      r.pen = [...list, ...added]; r.updatedAt = now(); e.resultRevision++;
      audit(e, { actor: userId, type: 'layout', submissionId: sub.id, candidateId: sub.candidateId, before: removed.length ? removed : null, after: added.map((m) => ({ id: m.id, kind: m.kind, page: m.page })), reason: `ai-app annotations: +${added.length} -${removed.length}` });
    });
    return { dryRun: false, added: added.map((m) => ({ id: m.id, page: m.page, type: m.kind, x: m.x0, y: m.y0, question: m.question ?? null })), rejected, removed, notRemoved, next: 'Call makdive_preview_annotated_page to look at the result, fix anything misplaced (remove it by id and add it again), then makdive_finish_marking.' };
  }

  /** The page as the marked paper will show it, with every mark drawn, plus a readability check of the marks on it. */
  async function previewAnnotatedPage(userId: string, examId: string, ref: string, page: number) {
    const exam = await load(userId, examId); const sub = findSub(exam, ref); const res = sub ? exam.results[sub.id] : undefined;
    if (!sub || !res) throw new ExamInputError('UNKNOWN_CANDIDATE', `No marked script "${ref}".`, 404);
    if (sub.fromChat) throw new ExamInputError('NOT_STORED', 'There is no scan of this script to draw on.', 409);
    if (!Number.isInteger(page) || page < 1 || page > sub.pages) throw new ExamInputError('UNKNOWN_PAGE', `This script has ${sub.pages} page(s).`, 404);
    const { list, scheme } = summaries(exam); const s = list.find((x) => x.submissionId === sub.id);
    const doc = await docFor(userId, examId, sub); if (!doc || !scheme || !s) throw new ExamInputError('NOT_READ', 'Makdive cannot draw this script yet: it has not been read or has no scheme.', 409);
    const original = (await deps.fileStore.read(sub.fileId, userId)).data;
    const known = new Set(doc.result.pages.flatMap((pg) => pg.elements.map((el) => el.id)));
    const stale = (q: QuestionResult) => !q.mappedElementIds.some((id) => known.has(id)) && !(q.ai?.evidenceElementIds ?? []).some((id) => known.has(id));
    let drawRes = res; if (res.questions.some(stale)) { const m = matchAnswers(doc.result, doc.corrections, scheme); drawRes = { ...res, questions: res.questions.map((q) => (stale(q) ? { ...q, mappedElementIds: m.questions[q.questionId]?.elementIds ?? [], ...(q.ai ? { ai: { ...q.ai, evidenceElementIds: [], criterionResults: q.ai.criterionResults.map((c) => ({ ...c, evidenceElementIds: undefined })) } } : {}) } : q)) }; }
    const out = await annotateScript({ notation: (exam.preferences ?? DEFAULT_PREFERENCES).notation, cleanup: exam.scanCleanup ?? 'standard', original, fileName: sub.fileName, doc: doc.result, result: drawRes, summary: s, scheme, summaryPage: 'auto', meta: { examTitle: exam.title, examId: exam.id, runId: res.runId, resultRevision: exam.resultRevision, generatedAt: now() }, maxPages: deps.maxPages, released: isReleased(res), corrections: (exam.preferences ?? DEFAULT_PREFERENCES).corrections });
    const r = await renderPdfPages(out.pdf, { pages: [page], maxPages: 1, maxSide: 1600 }); if (!r.pages[0]) throw new ExamInputError('UNKNOWN_PAGE', 'That page could not be drawn.', 404);
    const geo = elementBoxes(doc.result).find((g) => g.page === page); const writing = (geo?.elements ?? []).filter((e) => e.usable && !e.crossedOut);
    const pens = (res.pen ?? []).filter((m) => m.page === page).map((m) => { const box: PageBox = { x0: Math.min(m.x0, m.x1), y0: Math.min(m.y0, m.y1), x1: m.kind === 'tick' || m.kind === 'cross' ? m.x0 + SYMBOL : m.kind === 'note' ? m.x0 + (m.text ?? '').length * NOTE_CHAR : Math.max(m.x0, m.x1), y1: Math.max(m.y0, m.y1) + (m.kind === 'note' ? 0.02 : 0) }; const covering = m.kind === 'tick' || m.kind === 'cross' || m.kind === 'note'; const over = covering ? writing.filter((e) => overlapArea(e.box, box) > 0.08 * Math.max(1e-6, boxArea(box))).map((e) => e.id) : []; return { id: m.id, type: m.kind, by: m.by, box, ...(m.question ? { question: m.question } : {}), coversHandwriting: over, readable: box.x1 <= 1 && box.y1 <= 1 && (m.kind !== 'note' || (m.text ?? '').length <= 80) }; });
    return { jpeg: r.pages[0], registrationNumber: sub.candidateId, page, pageId: pageIdOf(sub, page), marksPlacedBesideAnswers: out.placed, questionsOnSummaryPageOnly: out.summaryOnly, annotationsOnThisPage: pens, problems: pens.filter((p) => p.coversHandwriting.length || !p.readable).map((p) => `${p.id}: ${p.coversHandwriting.length ? `covers handwriting (${p.coversHandwriting.join(', ')})` : 'runs off the page or is too long'}`) };
  }

  /**
   * Recognition of a candidate's script, shared by marking and scheme drafting so it is done once.
   * A script is ALWAYS read by the handwriting recogniser, never from a PDF text layer: phone scanner apps add a hidden OCR layer to scanned pages, and
   * reading that layer instead gives garbled handwriting and no positions, so no mark could be placed beside an answer (everything went to the summary page).
   */
  async function recognizeSubmission(userId: string, sub: Submission, signal?: AbortSignal, examId?: string) {
    let original: Buffer;
    try { original = (await deps.fileStore.read(sub.fileId, userId)).data; } catch { throw new JobError('SOURCE_UNAVAILABLE', 'The uploaded script is no longer available.'); }
    return deps.documents.recognizeCached(userId, { buffer: original, name: sub.fileName.replace(/\.[a-z0-9]+$/i, sub.typed ? '.pdf' : '$&'), sourceFileId: sub.fileId }, { crossCheck: true, forceRecognition: true }, { signal, ...(examId ? { onPage: (p, cached) => notePageRead(userId, examId, sub.id, p, cached) } : {}) });
  }

  /**
   * The reading of a script (positions of every answer), whenever it is needed. A reading can be missing for two honest reasons:
   * the paper came from an AI app and Makdive never read it, or the saved reading was cleared after its retention. The original
   * paper is kept, so Makdive reads it again instead of asking the lecturer to upload it a second time.
   */
  const reading = new Map<string, Promise<Awaited<ReturnType<typeof recognizeSubmission>>['record'] | null>>();
  /** Remembers whether a script could be read and why not, so "the pages were never read" always comes with the reason (never a silent failure). */
  async function noteReading(userId: string, examId: string, subId: string, r: { state: 'read' | 'failed' | 'unavailable'; code?: string; message?: string }) {
    await mutate(userId, examId, (e) => { const s = e.submissions.find((x) => x.id === subId); if (!s) return; const same = s.reading && s.reading.state === r.state && s.reading.code === r.code; if (same) return; s.reading = { state: r.state, at: now(), ...(r.code ? { code: r.code } : {}), ...(r.message ? { message: r.message } : {}) }; }).catch(() => undefined);
  }
  async function docFor(userId: string, examId: string, sub: Submission) {
    let have = sub.documentId ? await deps.documents.get(userId, sub.documentId).catch(() => null) : null;
    // An earlier reading taken from a PDF text layer has no positions (and garbled handwriting): read the script again with the handwriting recogniser.
    // Marks already given stay; only the reading, and so the place where marks can be drawn, is replaced.
    if (have && !sub.fromChat && deps.visionAvailable() && have.result.pages.some((p) => p.source === 'pdf_text_layer')) have = null;
    if (have || sub.fromChat) return have;
    if (!deps.visionAvailable()) { await noteReading(userId, examId, sub.id, { state: 'unavailable', code: 'NO_READER', message: 'This server has no handwriting reader configured (no Claude key), so Makdive cannot read the page images itself.' }); return have; }
    // One reading at a time per script: a request that arrives while it is being read waits for the same result.
    const k = `${userId}:${sub.id}`; const running = reading.get(k); if (running) return running;
    const p = readNow(userId, examId, sub).catch(async (err: unknown) => {
      const x = err as { code?: string; category?: string; message?: string };
      await noteReading(userId, examId, sub.id, { state: 'failed', code: String(x.code ?? x.category ?? 'READ_FAILED').slice(0, 40), message: String(x.message ?? 'The script could not be read.').replace(/\s+/g, ' ').slice(0, 200) });
      throw err;
    }).finally(() => reading.delete(k)); reading.set(k, p); return p;
  }
  async function readNow(userId: string, examId: string, sub: Submission) {
    await deps.beforeAi?.(userId);
    await ensureLedger(userId, examId);
    const { record, cached } = await recognizeSubmission(userId, sub, undefined, examId);
    if (!cached) await charge(userId, examId, null, { model: record.result.model ?? 'reading', input: record.result.usage.input, output: record.result.usage.output, what: 'read' });
    const test = testFromPaper(record.result);
    await mutate(userId, examId, (e) => {
      const x = e.submissions.find((y) => y.id === sub.id); if (!x) return; x.documentId = record.id; x.reading = { state: 'read', at: now() };
      // The page ledger must agree with what was read, whoever asked for the reading: a script whose pages were read is not reported as "never read".
      for (const pg of record.result.pages) { const p = (e.pages ?? []).find((y) => y.submissionId === sub.id && y.n === pg.page); if (p) Object.assign(p, pageFacts(pg), { read: true, readAt: p.readAt ?? now() }); }
      // The test the paper names is kept on the script and fills in an exam with no course or only a generic title (never a title the lecturer set).
      if (test.course || test.title) { x.testName = test; if (test.course && !e.course) e.course = test.course.slice(0, 100); if (test.title && isGenericTitle(e.title)) e.title = test.title.slice(0, 200); }
    });
    return record;
  }
  /** Reads one script's handwriting now (or returns the reading it already has). Null when Makdive cannot read it. */
  async function readScript(userId: string, examId: string, submissionId: string) {
    const exam = await load(userId, examId); const sub = exam.submissions.find((x) => x.id === submissionId);
    if (!sub || sub.fromChat) return null;
    return docFor(userId, examId, sub).catch(() => null);
  }

  /** Text of a teacher document: its own text when it has some, otherwise handwriting/scan recognition. */
  async function documentTextOf(userId: string, fileId: string, name: string, ctx?: JobContext): Promise<{ text: string; documentId?: string }> {
    const { data, meta } = await deps.fileStore.read(fileId, userId);
    const ex = await extractText({ name, mime: meta.mime, data }).catch(() => ({ kind: 'unsupported' as const, text: '' }));
    const txt = ex.kind === 'text' ? (ex.text ?? '').replace(/--\s*\d+\s+of\s+\d+\s*--/g, '').trim() : '';
    if (txt.length >= 40) return { text: txt };
    if (!deps.visionAvailable()) throw new JobError('VISION_MODEL_UNAVAILABLE', `"${name}" has no text layer and handwriting recognition needs a vision-capable model.`);
    const { record } = await deps.documents.recognizeCached(userId, { buffer: data, name, sourceFileId: fileId }, { crossCheck: true }, { signal: ctx?.signal });
    return { text: documentText(record.result, record.corrections), documentId: record.id };
  }

  async function runSchemeJob(job: FileJob<SchemeJobPayload>, ctx: JobContext) {
    const p = job.payload;
    await deps.beforeAi?.(job.ownerId);
    await ctx.progress(p.draft ? 'reading the questions' : 'reading the marking scheme', 10);
    await mutate(job.ownerId, p.examId, (e) => emit(e, { type: 'rubric_processing_started', jobId: job.id, message: p.draft ? 'Drafting a provisional marking scheme from the questions (no official scheme was given).' : `Reading the marking scheme (${p.schemeFileIds.map((f) => f.name).join(', ').slice(0, 120)}).`, data: { draft: !!p.draft } }));
    const texts: string[] = [];
    for (const f of p.schemeFileIds) texts.push((await documentTextOf(job.ownerId, f.fileId, f.name, ctx)).text);
    if (p.draft) {
      // A few scripts show the questions and how they are numbered; recognition is cached for marking later.
      const ex = await load(job.ownerId, p.examId);
      for (const sub of ex.submissions.slice(0, 3)) {
        try {
          await requireMarkableSubmission(job.ownerId, sub);
          const { record } = await recognizeSubmission(job.ownerId, sub, ctx.signal);
          await mutate(job.ownerId, p.examId, (e) => { const x = e.submissions.find((y) => y.id === sub.id); if (x) x.documentId = record.id; });
          texts.push(`--- Script ${sub.candidateId} ---\n${documentText(record.result, record.corrections)}`);
        } catch (err) { if (ctx.signal.aborted) throw err; }
      }
    }
    let qpText: string | undefined;
    if (p.questionPaper) {
      const r = await documentTextOf(job.ownerId, p.questionPaper.fileId, p.questionPaper.name, ctx);
      qpText = r.text;
      await mutate(job.ownerId, p.examId, (e) => { if (e.questionPaper) e.questionPaper.documentId = r.documentId; });
    }
    await ctx.progress('structuring the marking scheme', 50);
    const exam = await load(job.ownerId, p.examId);
    const agent = await deps.agent(job.ownerId);
    let extracted: Awaited<ReturnType<typeof extractScheme>>;
    try {
      if (p.draft && !qpText && !texts.join('').trim()) throw new JobError('NO_SOURCE', 'There is nothing to draft from: send the question paper or readable candidate scripts.');
      extracted = await extractScheme(agent.adapter, agent.model, texts.join('\n\n'), { questionPaperText: qpText, title: exam.title !== 'Examination' ? exam.title : undefined, signal: ctx.signal, fallbackModel: agent.fallbackModel, draft: p.draft });
    } catch (e) {
      if (e instanceof StructuredOutputError) throw new JobError('SCHEME_EXTRACTION_FAILED', p.draft ? 'A marking scheme could not be drafted. Send the question paper as text, or try again.' : 'The marking scheme could not be structured. Send it as text or JSON, or try again.');
      if (e instanceof JobError) throw e;
      throw mapProvider(e);
    }
    let sv: SchemeVersion | undefined;
    await mutate(job.ownerId, p.examId, (e) => {
      sv = addSchemeVersion(e, p.actor, {
        scheme: extracted.validation.scheme, errors: extracted.validation.errors, warnings: [...extracted.validation.warnings, ...extracted.ambiguities],
        source: { kind: 'document', fileIds: p.schemeFileIds.map((f) => f.fileId), note: p.draft ? 'Drafted by Makdive (no official scheme)' : p.schemeFileIds.map((f) => f.name).join(', ') }, autoConfirm: !p.draft,
      });
      if (sv.scheme && e.title === 'Examination') e.title = sv.scheme.title;
      const qs = sv.scheme?.questions.length ?? 0;
      if (sv.status === 'confirmed') emit(e, { type: 'rubric_ready', jobId: job.id, message: `Marking scheme v${sv.version} ready: ${qs} question${qs === 1 ? '' : 's'}, ${sv.scheme?.totalMarks ?? 0} marks.`, data: { schemeVersion: sv.version, questions: qs, totalMarks: sv.scheme?.totalMarks ?? 0 } });
      else emit(e, { type: 'clarification_required', jobId: job.id, message: sv.status === 'invalid'
        ? `The marking scheme needs fixing before marking: ${sv.errors.slice(0, 2).join('; ').slice(0, 200)}`
        : p.draft ? `Draft marking scheme v${sv.version} (${qs} questions) is provisional, not the official scheme. Check it and say "confirm the marking scheme".` : `Marking scheme v${sv.version} needs your confirmation before marking.`,
        data: { schemeVersion: sv.version, status: sv.status, draft: !!p.draft } });
    });
    let markJobId: string | null = null;
    if (sv!.status === 'confirmed' && p.autoMark) {
      const e = await load(job.ownerId, p.examId);
      if (e.submissions.some((s) => s.state === 'queued')) markJobId = (await startMarking(job.ownerId, p.examId)).jobId;
    }
    return { examId: p.examId, schemeVersion: sv!.version, status: sv!.status, errors: sv!.errors, warnings: sv!.warnings, markJobId };
  }

  // ── Submissions ─────────────────────────────────────────────────────────
  async function inspectFile(f: UploadFile): Promise<{ mime: string; pages: number }> {
    const head = f.buffer.subarray(0, 5).toString('latin1');
    if (head === '%PDF-') {
      try {
        const doc = await PDFDocument.load(f.buffer, { ignoreEncryption: true, updateMetadata: false });
        return { mime: 'application/pdf', pages: doc.getPageCount() };
      } catch {
        throw new ExamInputError('UNREADABLE', `${f.name} could not be opened as a PDF (it may be damaged).`);
      }
    }
    try {
      const m = await sharp(f.buffer, { limitInputPixels: 80_000_000 }).metadata();
      if (!m.format || !['jpeg', 'png', 'webp', 'tiff', 'gif', 'heif', 'avif'].includes(m.format)) throw new Error('format');
      return { mime: `image/${m.format}`, pages: m.format === 'tiff' ? m.pages ?? 1 : 1 };
    } catch {
      throw new ExamInputError('UNSUPPORTED_FORMAT', `${f.name} is not a script I can read. Send PDFs, photos (JPEG, PNG, WebP, HEIC, TIFF), Word or text documents, or a ZIP folder of them.`);
    }
  }

  /**
   * Registers candidate scripts. Identity comes from an explicit mapping/manifest, then a candidate id in
   * the file name, otherwise a new sequential id (reported back so the teacher can see the mapping).
   * Never reads identity from handwriting on the page.
   */
  async function addSubmissions(userId: string, examId: string, files: UploadFile[], mapping: CandidateMapping[] = [], opts: { wholeFile?: boolean; pagesPerStudent?: number; onSplit?: (fileName: string, students: number) => void; forMarking?: boolean } = {}) {
    const exam = await load(userId, examId); assertActive(exam);
    try { files = await expandArchives(files); } catch (e) { if (e instanceof InputError) throw new ExamInputError('UNREADABLE', e.message); throw e; }
    if (!files.length) throw new ExamInputError('NO_FILES', 'Attach at least one candidate script.');
    // One PDF with the whole class: cut into one script per student (every N pages when the teacher said so,
    // otherwise where the AI sees a new student start).
    const splitErrors: Array<{ fileName: string; code: string; reason: string }> = [];
    const mappedNames = new Set(mapping.map((m) => m.fileName.toLowerCase()));
    const expanded: UploadFile[] = [];
    const scans = new Set<UploadFile>();
    for (const f of files) {
      if (deps.disableScanGrading && await needsScanRecognition(f)) {
        if (opts.forMarking) splitErrors.push({ fileName: f.name, code: 'SCANNED_PAPER_GRADING_DISABLED', reason: SCANNED_PAPER_MESSAGE });
        else { scans.add(f); expanded.push(f); }
        continue;
      }
      let pages = 0;
      if (isPdf(f)) { try { pages = (await PDFDocument.load(f.buffer, { ignoreEncryption: true })).getPageCount(); } catch { pages = 0; } }
      const perStudent = opts.pagesPerStudent;
      // A long PDF is taken for a whole class (and cut into students) unless it is clearly one student's: the lecturer said so, gave it a
      // registration number, or it is no longer than a long script. This is a guess about the file, not a limit on its length.
      const oneStudent = opts.wholeFile || mappedNames.has(f.name.toLowerCase());
      if (!pages || oneStudent || (perStudent ? pages <= perStudent : pages <= CLASS_FILE_MIN_PAGES)) { expanded.push(f); continue; }
      try {
        const agent = perStudent ? null : await deps.agent(userId);
        const splitModel = process.env.EXAM_SPLIT_MODEL || agent?.model;
        const ai = agent && agent.supportsVision !== false && splitModel ? { adapter: agent.adapter, model: splitModel } : undefined;
        let used = { input: 0, output: 0 };
        const pieces = await splitClassPdf(f.buffer, f.name, { pagesPerStudent: perStudent, ai, onUsage: (u) => { used = { input: used.input + u.input, output: used.output + u.output }; } });
        if (splitModel && (used.input || used.output)) await charge(userId, examId, null, { model: splitModel, ...used, what: 'split' });
        opts.onSplit?.(f.name, pieces.length);
        for (const piece of pieces) expanded.push({ name: piece.name, buffer: piece.buffer, mime: 'application/pdf', boundary: { source: perStudent ? 'every_n' : 'ai', sourceFile: f.name.slice(0, 120), startPage: piece.firstPage, pages: piece.pages, writtenName: piece.writtenName } });
      } catch (e) {
        splitErrors.push({ fileName: f.name, code: 'SPLIT_FAILED', reason: `${f.name} has ${pages} pages and could not be split into students${e instanceof Error ? `: ${e.message}` : ''}. Say how many pages each student has, for example "4 pages per student".` });
      }
    }
    files = expanded;
    if (!files.length) return { accepted: [] as Submission[], rejected: splitErrors };
    if (exam.submissions.length + files.length > maxCandidates) throw new ExamInputError('TOO_MANY_CANDIDATES', `At most ${maxCandidates} candidates per examination.`, 413);
    const accepted: Submission[] = [];
    const rejected: Array<{ fileName: string; code: string; reason: string }> = [...splitErrors];
    const byFile = new Map(mapping.map((m) => [m.fileName.toLowerCase(), m]));
    const taken = new Set(exam.submissions.map((s) => s.candidateId.toLowerCase()));
    const hashes = new Map(exam.submissions.map((s) => [s.sha256, s.candidateId]));
    let seq = exam.submissions.length;
    // Explicit ids (mapping or file name) are reserved first so a newly assigned id never takes one of them.
    const explicit = new Map(files.map((f) => [f, byFile.get(f.name.toLowerCase())?.candidateId?.trim() || candidateIdFromFileName(f.name) || null]));
    const reserved = new Set([...explicit.values()].filter((x): x is string => !!x).map((x) => x.toLowerCase()));
    for (let f of files) {
      try {
        // Typed answers are printed to a PDF that is read like a scan; the teacher's file is kept as it is.
        let typedOriginal: UploadFile | null = null;
        if (isTyped(f) && !isPdf(f)) {
          typedOriginal = f;
          try { f = { name: f.name, buffer: await typedToPdf(f), mime: 'application/pdf' }; } catch (e) { throw new ExamInputError('UNREADABLE', e instanceof Error ? e.message : `${f.name} could not be read.`); }
        }
        const info = await inspectFile(f);
        if (exam.submissions.reduce((sum, sub) => sum + sub.pages, 0) + accepted.reduce((sum, sub) => sum + sub.pages, 0) + info.pages > (deps.maxBatchPages ?? Number.MAX_SAFE_INTEGER)) throw new ExamInputError('BATCH_PAGE_LIMIT', 'This batch has too many pages. Start another assessment.', 413);
        if (deps.maxPages && info.pages > deps.maxPages) throw new ExamInputError('TOO_MANY_PAGES', `${f.name} has ${info.pages} pages; the limit is ${deps.maxPages}.`, 413);
        const hash = sha256(f.scanOf?.original ?? (typedOriginal ?? f).buffer); // the file as sent, so two different photos that scan to the same clean page are not mistaken for one
        // A phone photo taken at an angle is straightened before anything reads it, so reading, marking and the drawn marks all share one flat page. The photo as sent is kept.
        let straightened: { original: Buffer; note: string } | null = null;
        if (!typedOriginal && !f.preProcessed && info.mime.startsWith('image/')) { const fx = await correctPerspective(f.buffer).catch(() => null); if (fx?.applied) { straightened = { original: f.buffer, note: fx.reason }; f = { ...f, buffer: fx.image, mime: 'image/jpeg' }; info.mime = 'image/jpeg'; } }
        if (hashes.has(hash)) throw new ExamInputError('DUPLICATE', `${f.name} is identical to the script of ${hashes.get(hash)}.`, 409);
        const m = byFile.get(f.name.toLowerCase());
        let candidateId = explicit.get(typedOriginal ?? f) ?? undefined;
        let identity: Submission['identity'] = m?.candidateId?.trim() ? 'manifest' : 'filename';
        if (!candidateId) {
          identity = 'assigned';
          do candidateId = `C${String(++seq).padStart(3, '0')}`; while (taken.has(candidateId.toLowerCase()) || reserved.has(candidateId.toLowerCase()));
        }
        if (!/^[\w.-]{1,40}$/.test(candidateId)) throw new ExamInputError('INVALID_CANDIDATE_ID', `Candidate id "${candidateId.slice(0, 40)}" may contain only letters, digits, dot, dash and underscore.`);
        if (taken.has(candidateId.toLowerCase())) throw new ExamInputError('DUPLICATE_CANDIDATE', `Candidate ${candidateId} already has a script in this examination; give ${f.name} a different candidate id.`, 409);
        const stored = await deps.fileStore.put({ userId, name: f.name.replace(/[^\w.\- ]/g, '_').slice(0, 120) || 'script.pdf', mime: info.mime, kind: info.mime === 'application/pdf' ? 'pdf' : 'image', data: f.buffer, ttlMs: RETENTION_MS });
        const sub: Submission = {
          id: randomUUID(), candidateId, candidateName: m?.candidateName?.slice(0, 120), identity, fileId: stored.id, fileName: f.name.slice(0, 200), mime: info.mime,
          sha256: hash, pages: info.pages, uploadedAt: now(), state: 'queued', stateAt: now(), ...(f.boundary ? { boundary: f.boundary } : {}),
          ...(deps.disableScanGrading ? { scanOnly: scans.has(f) } : {}),
          ...(straightened ? { perspective: { note: straightened.note, originalFileId: (await storeUpload(userId, { ...f, buffer: straightened.original, mime: 'image/jpeg' }, 'image')).id } } : {}),
          ...(f.scanOf ? await (async () => { const so = f.scanOf!; const originalFileId = (await storeUpload(userId, { name: f.name, buffer: so.original, mime: so.mime }, so.mime === 'application/pdf' ? 'pdf' : 'image')).id; const pgs = so.pages ?? [{ mode: so.mode, photoState: so.photoState, width: so.width, height: so.height, issues: so.issues, corners: so.corners }]; return { scan: { sessionId: 'attached', savedAt: now(), by: userId, pages: pgs.map((g, k) => ({ n: k + 1, originalFileId, ...(so.pages ? { originalPage: k + 1 } : {}), enhancedFileId: stored.id, mode: g.mode, rotation: 0, corners: g.corners ?? null, photoState: g.photoState, width: g.width, height: g.height, issues: g.issues, at: now() })) } }; })() : {}),
          ...(typedOriginal ? { typed: true, originalFileId: (await storeUpload(userId, typedOriginal, 'document')).id } : {}),
        };
        taken.add(candidateId.toLowerCase());
        hashes.set(hash, candidateId);
        accepted.push(sub);
      } catch (e) {
        if (e instanceof ExamInputError) rejected.push({ fileName: f.name, code: e.code, reason: e.message });
        else throw e;
      }
    }
    await mutate(userId, examId, (e) => {
      e.submissions.push(...accepted);
      for (const s of accepted) audit(e, { actor: userId, type: 'submission_added', submissionId: s.id, candidateId: s.candidateId, after: { fileName: s.fileName, identity: s.identity, sha256: s.sha256 } });
    });
    return { accepted, rejected };
  }

  // ── Page ledger ─────────────────────────────────────────────────────────────
  /**
   * Gives every page of every script a fingerprint and a place in the ledger. Done one script at a time and saved after each, so an interrupted
   * run carries on with the scripts that are still missing and never starts over.
   */
  async function ensureLedger(userId: string, examId: string): Promise<{ built: number; failed: number; remaining: number }> {
    const exam = await load(userId, examId); let built = 0, failed = 0;
    for (const sub of exam.submissions.filter((s) => !s.ledgered && !s.fromChat && s.fileId)) {
      try {
        const data = (await deps.fileStore.read(sub.fileId, userId)).data;
        const fps = await fingerprintFile(data, sub.mime, sub.pages);
        if (fps.length !== sub.pages) throw new Error('page count differs');
        await mutate(userId, examId, (e) => {
          const s = e.submissions.find((x) => x.id === sub.id); if (!s) return;
          const keep = (e.pages ?? []).filter((p) => p.submissionId !== sub.id);
          e.pages = [...keep, ...fps.map((f, i) => ({ submissionId: sub.id, n: i + 1, fp: f.fp, ink: f.ink, blank: f.ink < BLANK_INK, read: false }))];
          s.ledgered = true;
          // A script read before the ledger existed: copy what its reading already says.
          if (s.documentId) s.ledgered = true;
        });
        built++;
      } catch { failed++; }
    }
    const after = await load(userId, examId);
    return { built, failed, remaining: after.submissions.filter((s) => !s.ledgered && !s.fromChat && s.fileId).length };
  }

  /** One page of a script has just been read (or taken from an earlier reading): record it, at once, so progress is real. */
  async function notePageRead(userId: string, examId: string, subId: string, page: import('../documents/pipeline.js').ProcessedPage, cached: boolean) {
    await mutate(userId, examId, (e) => {
      const p = (e.pages ?? []).find((x) => x.submissionId === subId && x.n === page.page); if (!p) return;
      Object.assign(p, pageFacts(page), { read: true, readAt: now(), cached });
    }).catch(() => undefined);
  }

  /** After a whole script is read and its answers are matched: which questions each page carries, and every page marked as read. */
  async function noteScriptRead(userId: string, examId: string, subId: string, result: import('../documents/pipeline.js').DocumentResult, match: ReturnType<typeof matchAnswers>) {
    const byPage = new Map<number, Set<string>>();
    const numberOf = new Map<string, string>(); const sch = confirmedScheme(await load(userId, examId))?.scheme; for (const q of sch?.questions ?? []) numberOf.set(q.id, q.number);
    const pageOf = new Map<string, number>(); for (const pg of result.pages) for (const el of pg.elements) pageOf.set(el.id, pg.page);
    for (const el of match.elements) for (const qid of el.questionIds) { const pg = pageOf.get(el.id); if (pg) { if (!byPage.has(pg)) byPage.set(pg, new Set()); byPage.get(pg)!.add(numberOf.get(qid) ?? qid); } }
    await mutate(userId, examId, (e) => {
      for (const pg of result.pages) {
        const p = (e.pages ?? []).find((x) => x.submissionId === subId && x.n === pg.page); if (!p) continue;
        Object.assign(p, pageFacts(pg), { read: true, readAt: p.readAt ?? now(), questions: [...(byPage.get(pg.page) ?? [])].slice(0, 12) });
      }
    }).catch(() => undefined);
  }

  /** The real state of the whole examination, from the ledger and the scripts. Nothing here is estimated. */
  async function processing(userId: string, examId: string) {
    const exam = await load(userId, examId); const sv = confirmedScheme(exam);
    const pages = exam.pages ?? []; const bySub = new Map<string, typeof pages>(); const byFp = new Map<string, typeof pages>();
    for (const p of pages) { (bySub.get(p.submissionId) ?? bySub.set(p.submissionId, []).get(p.submissionId)!).push(p); (byFp.get(p.fp) ?? byFp.set(p.fp, []).get(p.fp)!).push(p); }
    const peerPages = exam.submissions.filter((s) => !s.fromChat).map((s) => s.pages);
    const done = (s: Submission) => s.state === 'completed' || s.state === 'completed_with_warnings';
    const working = (s: Submission) => ['validating', 'recognizing', 'matching_questions', 'marking', 'verifying', 'generating_artifacts'].includes(s.state);
    const scripts = exam.submissions.map((sub) => {
      const mine = bySub.get(sub.id) ?? [];
      const check: ScriptCheck = sub.fromChat ? { status: 'complete', pages: { total: 0, ledgered: 0, read: 0, blank: 0, flagged: 0 }, issues: [], questions: { required: 0, answered: 0, missing: [] } }
        : analyzeScript({ sub, pages: mine, othersByFp: byFp, peerPages, scheme: sv?.scheme?.questions.map((q) => ({ number: q.number })), result: exam.results[sub.id] ?? null });
      const res = exam.results[sub.id]; const sum = res && sv?.scheme ? summarizeCandidate(res, sub, sv.scheme, exam.passPercent) : null;
      const quality = res && sv?.scheme ? qualityOf({ sub, result: res, scheme: sv.scheme, ledger: mine, markedPaper: !!exam.artifacts.find((a) => a.status === 'ready')?.candidatePdfs?.[sub.id] }) : null;
      const phase = sub.state === 'failed' ? 'failed' : done(sub) ? 'done' : working(sub) ? 'working' : 'waiting';
      return { submissionId: sub.id, candidateId: sub.candidateId, candidateName: sub.candidateName ?? null, pages: sub.pages, readPages: mine.filter((p) => p.read).length, phase,
        error: sub.state === 'failed' ? (sub.error?.message ?? 'Processing failed.') : null, boundary: sub.boundary?.source ?? 'file',
        check: { status: check.status, issues: check.issues.filter((i) => i.severity !== 'info' || check.issues.length <= 6).slice(0, 12), questions: check.questions, pages: check.pages },
        total: sum ? sum.total : null, maxTotal: sum ? sum.maxTotal : null, quality,
        states: res ? (() => { const st = res.questions.map((q) => ({ n: q.number, ...assessmentState(q) })); return { verified: st.filter((x) => x.state === 'verified').length, review: st.filter((x) => x.state === 'review').length, unable: st.filter((x) => x.state === 'unable').length, unableQuestions: st.filter((x) => x.state === 'unable').map((x) => x.n), reviewQuestions: st.filter((x) => x.state === 'review').map((x) => x.n) }; })() : null };
    });
    const real = scripts.filter((s) => s.pages > 0);
    const totalPages = exam.submissions.filter((s) => !s.fromChat).reduce((a, s) => a + s.pages, 0);
    const pagesRead = pages.filter((p) => p.read).length;
    const run = [...exam.runs].reverse()[0]; const active = !!run && !['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(run.state);
    const pending = scripts.filter((s) => s.check.status === 'pending' && s.phase !== 'done').length;
    const counts = {
      students: exam.submissions.length, pages: totalPages, pagesRead, pagesPending: Math.max(0, totalPages - pagesRead), pagesInLedger: pages.length,
      pagesFlagged: new Set(scripts.flatMap((s) => s.check.issues.filter((i) => i.page && i.severity !== 'info').map((i) => `${s.submissionId}:${i.page}`))).size,
      scriptsComplete: scripts.filter((s) => s.phase === 'done' && s.check.status === 'complete').length,
      scriptsNeedReview: scripts.filter((s) => s.phase === 'done' && (s.check.status === 'needs_review' || s.check.status === 'incomplete')).length,
      scriptsWorking: scripts.filter((s) => s.phase === 'working').length, scriptsWaiting: scripts.filter((s) => s.phase === 'waiting').length, errors: scripts.filter((s) => s.phase === 'failed').length,
    };
    const resumable = real.filter((s) => s.phase === 'failed' || s.phase === 'waiting' || (s.phase === 'working' && !active));
    return { exam: { examId: exam.id, title: exam.title, course: exam.course ?? null, archived: !!exam.archivedAt, schemeConfirmed: !!sv?.scheme },
      counts, ledgerPending: exam.submissions.filter((s) => !s.ledgered && !s.fromChat && s.fileId).length, scriptsPendingCheck: pending,
      run: run ? { active, state: run.state, startedAt: run.createdAt, done: runProgress(exam, run.id).done, total: runProgress(exam, run.id).total } : null,
      canResume: !active && !exam.archivedAt && !!sv?.scheme && resumable.length > 0, resumeCount: resumable.length, scripts };
  }

  /** Carries on where processing stopped: scripts that failed, never started or were cut off. Finished scripts and pages already read are left alone. */
  async function resumeProcessing(userId: string, examId: string) {
    await ensureLedger(userId, examId);
    const exam = await load(userId, examId);
    if (exam.runs.some((r) => !['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(r.state))) throw new ExamInputError('RUN_IN_PROGRESS', 'Processing is already running. It keeps going if you close this page.', 409);
    const ids = exam.submissions.filter((s) => !s.fromChat && s.via !== 'ai_app' && !(s.state === 'completed' || s.state === 'completed_with_warnings')).map((s) => s.id);
    if (!ids.length) throw new ExamInputError('NOTHING_TO_RESUME', 'Every script is already processed.', 409);
    await startMarking(userId, examId, { submissionIds: ids });
    return { resumed: ids.length };
  }

  // ── Marking runs ────────────────────────────────────────────────────────
  async function startMarking(userId: string, examId: string, opts: { submissionIds?: string[]; remarkAll?: boolean; overnight?: boolean } = {}) {
    await deps.beforeAi?.(userId);
    const exam = await load(userId, examId); assertActive(exam);
    // The exam's preference applies unless this request says otherwise (marking straight after the scheme is read).
    const overnight = (opts.overnight ?? exam.preferences?.overnight ?? false) && !!deps.overnightQueue;
    if (opts.overnight && !deps.overnightQueue) throw new ExamInputError('OVERNIGHT_UNAVAILABLE', 'Overnight marking is not available right now. Mark now instead.', 503);
    const sv = confirmedScheme(exam);
    if (!sv?.scheme) {
      const latest = latestScheme(exam);
      throw new ExamInputError(latest ? 'SCHEME_NOT_CONFIRMED' : 'NO_SCHEME', latest ? 'Confirm the marking scheme before marking starts.' : 'Upload the official marking scheme first.', 409, latest?.errors);
    }
    if (!deps.visionAvailable()) throw new ExamInputError('VISION_MODEL_UNAVAILABLE', 'Handwriting recognition needs a vision-capable model (set AI_AGENT_PROVIDER=anthropic).', 503);
    await requirePremium(userId);
    const requestedIds = (opts.submissionIds?.length ? opts.submissionIds : exam.submissions.filter((s) => opts.remarkAll || s.state === 'queued' || s.state === 'failed' || !exam.results[s.id] || exam.results[s.id].schemeVersion !== sv.version).map((s) => s.id))
      .filter((id) => exam.submissions.some((s) => s.id === id && !s.fromChat));
    const ids = deps.disableScanGrading ? requestedIds.filter(id => !exam.submissions.find(s => s.id === id)?.scanOnly) : requestedIds;
    if (requestedIds.length && !ids.length) throw new ExamInputError('SCANNED_PAPER_GRADING_DISABLED', SCANNED_PAPER_MESSAGE, 422);
    if (!ids.length) throw new ExamInputError('NOTHING_TO_MARK', 'Every script is already marked with the current scheme. Ask to re-mark if you want a fresh run.', 409);
    const active = exam.runs.find((r) => !['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(r.state));
    if (active) throw new ExamInputError('RUN_IN_PROGRESS', 'A marking run is already in progress for this examination.', 409);
    const run: MarkingRun = { id: randomUUID(), schemeVersion: sv.version, submissionIds: ids, state: 'queued', createdAt: now(), createdBy: userId, jobIds: [], ...(overnight ? { mode: 'overnight' as const } : {}) };
    // Save the run before its job is queued: the queue may start the job at once.
    await mutate(userId, examId, (e) => {
      e.runs.push(run);
      for (const s of e.submissions) if (ids.includes(s.id)) { s.state = 'queued'; s.stateAt = now(); delete s.error; }
    });
    const { job } = await queueFor(run).submit<MarkJobPayload>({ type: 'exam.mark', ownerId: userId, payload: { examId, runId: run.id, segment: 0 }, idempotencyKey: `${run.id}:0`, maxAttempts: 3 });
    await mutate(userId, examId, (e) => {
      const r = e.runs.find((x) => x.id === run.id);
      if (r && !r.jobIds.includes(job.id)) r.jobIds.push(job.id);
      const pref = e.preferences ?? DEFAULT_PREFERENCES;
      emit(e, { type: 'job_created', runId: run.id, jobId: job.id, progress: { done: 0, total: ids.length }, message: `Marking ${ids.length} script${ids.length === 1 ? '' : 's'} against marking scheme v${sv.version} (${pref.credit === 'strict' ? 'strict' : 'partial-credit'} marking)${run.mode === 'overnight' ? ' overnight at half price: results are ready by tomorrow morning, usually much sooner' : ''}.`, data: { schemeVersion: sv.version, candidates: ids.length, credit: pref.credit, overnight: run.mode === 'overnight' } });
    });
    return { runId: run.id, jobId: job.id, candidates: ids.length, schemeVersion: sv.version };
  }

  /** A run that was cancelled or stopped must not change anything: its work may still be finishing in the background. */
  const runLive = (e: ExamRecord, runId: string) => { const r = e.runs.find((x) => x.id === runId); return !!r && r.state !== 'cancelled' && !(r.state === 'failed' && r.error === STOPPED); };

  async function setState(userId: string, examId: string, runId: string, submissionId: string, state: CandidateState, error?: { code: string; message: string }, ...events: Array<Omit<ExamEvent, 'v' | 'seq' | 'at'>>) {
    await mutate(userId, examId, (e) => {
      if (!runLive(e, runId)) return;
      const s = e.submissions.find((x) => x.id === submissionId);
      if (s) { s.state = state; s.stateAt = now(); if (error) s.error = error; else delete s.error; if (state !== 'marking') delete s.activity; }
      for (const ev of events) emit(e, ev);
    });
  }

  /** Emails the lecturer once per event. It never blocks or fails marking: a problem is logged and the marks are untouched. */
  async function announce(userId: string, examId: string, key: string, build: (e: ExamRecord) => LecturerEvent | null) {
    if (!deps.notify) return;
    let claimed = false;
    try {
      const e0 = await load(userId, examId); if (e0.notifications?.email === false || e0.notifications?.sent?.[key]) return;
      const ev = build(e0); if (!ev) return;
      await mutate(userId, examId, (e) => { const n = (e.notifications ??= { email: true, sent: {} }); if (n.sent[key]) return; n.sent[key] = now(); claimed = true; const keys = Object.keys(n.sent); for (const k of keys.slice(0, Math.max(0, keys.length - 60))) delete n.sent[k]; });
      if (!claimed) return;
      await deps.notify(userId, ev);
    } catch (err) {
      if (claimed) await mutate(userId, examId, (e) => { if (e.notifications) delete e.notifications.sent[key]; }).catch(() => undefined);
      console.warn('[notify] lecturer email not sent:', err instanceof Error ? err.message : err);
    }
  }
  async function setNotifications(userId: string, examId: string, email: boolean) {
    await load(userId, examId); const u = await mutate(userId, examId, (e) => { const n = (e.notifications ??= { email: true, sent: {} }); n.email = email; });
    return { email: u.notifications?.email ?? true };
  }

  /** Scripts of a run that are finished, for progress counts. */
  const runProgress = (e: ExamRecord, runId: string) => {
    const r = e.runs.find((x) => x.id === runId);
    const ids = r?.submissionIds ?? [];
    return { done: e.submissions.filter((s) => ids.includes(s.id) && ['completed', 'completed_with_warnings', 'failed'].includes(s.state)).length, total: ids.length };
  };

  function mapProvider(e: unknown): unknown {
    const cat = (e as { category?: string })?.category;
    if (cat === 'CONTENT_REFUSED') return new JobError('CONTENT_REFUSED', 'The AI model declined to process this script.');
    if (cat) return new JobError(`AI_${cat}`, 'The AI service could not process the script. Try again later.', ['PROVIDER_BUSY', 'RATE_LIMITED', 'PROVIDER_TIMEOUT', 'NETWORK_ERROR'].includes(cat));
    return e;
  }

  async function questionPaperText(userId: string, e: ExamRecord): Promise<string | undefined> {
    if (!e.questionPaper?.documentId) return undefined;
    const t = await deps.documents.text(userId, e.questionPaper.documentId);
    return t ?? undefined;
  }

  async function requireMarkableSubmission(userId: string, sub: Submission) {
    if (!deps.disableScanGrading || sub.typed || sub.scanOnly === false) return;
    if (sub.scanOnly) throw new JobError('SCANNED_PAPER_GRADING_DISABLED', SCANNED_PAPER_MESSAGE);
    const { data } = await deps.fileStore.read(sub.fileId, userId);
    if (await needsScanRecognition({ buffer: data, name: sub.fileName, mime: sub.mime })) {
      throw new JobError('SCANNED_PAPER_GRADING_DISABLED', SCANNED_PAPER_MESSAGE);
    }
  }

  /** Recognise → match → mark → verify one candidate. Safe to re-run: results are keyed by submission. */
  async function processCandidate(userId: string, examId: string, runId: string, submissionId: string, signal: AbortSignal) {
    let exam = await load(userId, examId);
    const run = exam.runs.find((r) => r.id === runId)!;
    const scheme = schemeOf(exam, run.schemeVersion)!;
    const sub = exam.submissions.find((s) => s.id === submissionId)!;
    const existing = exam.results[sub.id];
    if (existing?.runId === runId && existing.questions.every((q) => q.ai)) {
      // Already marked by this run in an earlier attempt: make sure the script is shown as finished.
      await mutate(userId, examId, (e) => {
        const s = e.submissions.find((x) => x.id === sub.id);
        if (!runLive(e, runId) || !s || ['completed', 'completed_with_warnings', 'failed'].includes(s.state)) return;
        s.state = existing.questions.some((q) => openFlags(q).length) ? 'completed_with_warnings' : 'completed';
        s.stateAt = now();
      });
      return;
    }

    await requireMarkableSubmission(userId, sub);
    await deps.beforeAi?.(userId);
    const ref = { runId, submissionId: sub.id, candidateId: sub.candidateId };
    await setState(userId, examId, runId, sub.id, 'validating');
    await setState(userId, examId, runId, sub.id, 'recognizing', undefined, { ...ref, type: 'page_processing_started', message: `Reading ${sub.candidateId}'s script (${sub.pages} page${sub.pages === 1 ? '' : 's'}).`, data: { pages: sub.pages } });
    const agent = await deps.agent(userId);
    await ensureLedger(userId, examId); // every page has its place in the ledger before the first one is read
    const { record, cached, key } = await recognizeSubmission(userId, sub, signal, examId);
    // Reading the handwriting is AI work too: charged with this script's marking, as one action (a reading reused
    // from earlier is free).
    const readUsage = cached ? [] : [{ model: record.result.model ?? agent.model, input: record.result.usage.input, output: record.result.usage.output }];
    const pages = record.result.pages;
    const elements = pages.flatMap((pg) => pg.elements);
    const unclear = pages.flatMap((pg) => pg.elements.filter((el) => el.uncertainty !== 'low').map(() => pg.page));
    const veryUnclear = elements.filter((el) => el.uncertainty === 'high').length;
    const tiled = pages.filter((pg) => pg.tiling);
    // The name and number written on the paper replace a made-up id (STUDENT1, C001) and a file-name label.
    const written = identityFromPaper(record.result); const test = testFromPaper(record.result);
    let identified = '';
    await mutate(userId, examId, (e) => {
      if (!runLive(e, runId)) return;
      // The test the paper names: kept on the script, and used to fill in an examination that has no course or only a generic title. A title or course
      // the lecturer already set is never overwritten.
      if (test.course || test.title) {
        const sx = e.submissions.find((x) => x.id === sub.id); if (sx) sx.testName = test;
        if (test.course && !e.course) e.course = test.course.slice(0, 100);
        if (test.title && isGenericTitle(e.title)) e.title = test.title.slice(0, 200);
      }
      const s = e.submissions.find((x) => x.id === sub.id)!; s.documentId = record.id; s.recognitionCached = cached; s.recognitionKey = key;
      const placeholder = isPlaceholderId(s.candidateId, s.identity);
      const stem = s.fileName.replace(/\.[a-z0-9]+$/i, '').slice(0, 60);
      if (written.name && (!s.candidateName || s.candidateName === stem || placeholder)) { s.candidateName = written.name.slice(0, 120); identified = written.name; }
      if (written.id && placeholder && written.id.toLowerCase() !== s.candidateId.toLowerCase() && !e.submissions.some((x) => x.id !== s.id && x.candidateId.toLowerCase() === written.id!.toLowerCase())) {
        const before = s.candidateId;
        s.candidateId = written.id;
        s.identity = 'paper';
        if (e.results[s.id]) e.results[s.id].candidateId = written.id;
        audit(e, { actor: 'makdive-ai', type: 'submission_added', submissionId: s.id, candidateId: written.id, before: { candidateId: before }, after: { candidateId: written.id, identity: 'paper' } });
        identified = `${written.id}${s.candidateName ? ` (${s.candidateName})` : ''}`;
      } else if (identified && placeholder) s.identity = 'paper';
      sub.candidateId = s.candidateId; sub.candidateName = s.candidateName; ref.candidateId = s.candidateId;
      emit(e, { ...ref, type: 'document_inspected', message: `${sub.candidateId}: ${pages.length} page${pages.length === 1 ? '' : 's'} read${cached ? ' (reused an earlier reading)' : ''}, ${elements.length} passages${unclear.length ? `, ${unclear.length} unclear` : ', handwriting readable'}.${identified ? ` Name on the paper: ${identified}.` : ''}`, data: { pages: pages.length, passages: elements.length, unclear: unclear.length, cached } });
      if (tiled.length) {
        const t = tiled.reduce((a, pg) => ({ tiles: a.tiles + pg.tiling!.tiles, replaced: a.replaced + pg.tiling!.replaced, agreed: a.agreed + pg.tiling!.agreed, added: a.added + pg.tiling!.added }), { tiles: 0, replaced: 0, agreed: 0, added: 0 });
        emit(e, { ...ref, type: 'handwriting_recovery_completed', message: `${sub.candidateId}: small handwriting re-read close up on ${tiled.length} page${tiled.length === 1 ? '' : 's'}: ${t.replaced} reading${t.replaced === 1 ? '' : 's'} improved, ${t.added} passage${t.added === 1 ? '' : 's'} found, ${t.agreed} confirmed.`, data: t });
      }
      if (unclear.length) emit(e, { ...ref, type: 'uncertainty_detected', page: unclear[0], message: `${sub.candidateId}: ${unclear.length} passage${unclear.length === 1 ? '' : 's'} not fully clear on page${new Set(unclear).size === 1 ? '' : 's'} ${[...new Set(unclear)].join(', ')}. ${unclear.length === 1 ? 'It is' : 'They are'} marked on the most likely reading and flagged for you to check, not treated as mistakes.`, data: { unclear: unclear.length, veryUnclear } });
    });

    await setState(userId, examId, runId, sub.id, 'matching_questions');
    const match = matchAnswers(record.result, record.corrections, scheme);
    await noteScriptRead(userId, examId, sub.id, record.result, match);
    const found = scheme.questions.filter((q) => (match.questions[q.id]?.elementIds.length ?? 0) > 0);
    const missing = scheme.questions.filter((q) => !found.includes(q)).map((q) => q.number);

    await setState(userId, examId, runId, sub.id, 'marking', undefined, { ...ref, type: 'marking_started', progress: runProgress(await load(userId, examId), runId), message: `Marking ${sub.candidateId}.` }, { ...ref, type: 'question_detected', message: `${sub.candidateId}: answers found for ${found.length} of ${scheme.questions.length} questions${missing.length ? ` (not found: ${missing.slice(0, 8).join(', ')})` : ''}. Marking now.`, data: { found: found.length, questions: scheme.questions.length, missing: missing.join(', ').slice(0, 120) || null } });
    exam = await load(userId, examId);
    let marked: Awaited<ReturnType<typeof markCandidate>>;
    try {
      const pref = exam.preferences ?? DEFAULT_PREFERENCES;
      marked = await markCandidate(agent.adapter, agent.model, { scheme, questionIds: scheme.questions.map((q) => q.id), match, questionPaperText: await questionPaperText(userId, exam), runId, schemeVersion: run.schemeVersion, signal, fallbackModel: agent.fallbackModel,
        preferences: { credit: pref.credit, feedback: pref.feedback, instructions: pref.instructions, verification: pref.verification, learned: pref.learn === false || !deps.corrections ? undefined : correctionLines(await deps.corrections.list(userId, 400).catch(() => []), exam) },
        imagesForQuestions: deps.visualEvidence && agent.supportsVision !== false ? ids => markingImages(userId, examId, sub.id, match, ids) : undefined,
        checkpoints: existing?.runId === runId ? Object.fromEntries(existing.questions.filter(q => q.ai).map(q => [q.questionId, q.ai!])) : undefined,
        onStartQuestion: async questionId => {
          await mutate(userId, examId, e => {
            if (!runLive(e, runId)) return;
            const s = e.submissions.find(x => x.id === sub.id)!;
            s.activity = { questionId, at: now() };
            const number = scheme.questions.find((q) => q.id === questionId)?.number ?? questionId;
            emit(e, { ...ref, type: 'question_marking_started', questionId, message: `${sub.candidateId}: marking question ${number}.`, data: { questions: number } });
          });
        },
        onQuestion: async (questionId, ai) => {
          await mutate(userId, examId, (e) => {
            if (!runLive(e, runId)) return;
            const previous = e.results[sub.id];
            const questions: QuestionResult[] = scheme.questions.map((q) => {
              const old = previous?.questions.find((x) => x.questionId === q.id);
              return { questionId: q.id, number: q.number, maxMarks: q.maxMarks,
                ai: q.id === questionId ? ai : previous?.runId === runId ? old?.ai ?? null : null,
                override: old?.override ?? null, confirmed: null,
                mappedElementIds: match.questions[q.id]?.elementIds ?? [], mappingFlags: match.questions[q.id]?.flags ?? [], history: old?.history ?? [] };
            });
            e.resultRevision++;
            e.results[sub.id] = { submissionId: sub.id, candidateId: sub.candidateId, runId, schemeVersion: run.schemeVersion,
              questions, updatedAt: now(), usage: previous?.runId === runId ? previous.usage : { input: 0, output: 0 }, ...(previous?.pen ? { pen: previous.pen } : {}) };
          });
        },
      });
    } catch (e) {
      throw mapProvider(e);
    }

    if (signal.aborted) throw signal.reason;
    await setState(userId, examId, runId, sub.id, 'verifying');
    let chargeLater: Parameters<typeof charge>[3] | null = null;
    await mutate(userId, examId, (e) => {
      // Marks finished after the run was cancelled are dropped: the next run marks this script again.
      if (!runLive(e, runId)) return;
      const prev = e.results[sub.id];
      e.resultRevision++;
      const questions: QuestionResult[] = scheme.questions.map((q) => {
        const old = prev?.questions.find((x) => x.questionId === q.id);
        const ai = marked.marks[q.id];
        const history = [...(old?.history ?? []), { revision: e.resultRevision, at: now(), actor: 'makdive-ai', kind: 'ai_mark' as const, before: old ? effectiveMarks(old) : null, after: ai.awardedMarks, reason: `Marking run ${runId.slice(0, 8)} (scheme v${run.schemeVersion})` }];
        // An examiner override survives re-marking; the new AI proposal is kept alongside it.
        return { questionId: q.id, number: q.number, maxMarks: q.maxMarks, ai, override: old?.override ?? null, confirmed: null, mappedElementIds: match.questions[q.id]?.elementIds ?? [], mappingFlags: match.questions[q.id]?.flags ?? [], history };
      });
      // The teacher's own pen marks survive re-marking (they are drawn on the page, not tied to the AI's marks).
      e.results[sub.id] = { submissionId: sub.id, candidateId: sub.candidateId, runId, schemeVersion: run.schemeVersion, questions, updatedAt: now(), usage: marked.usage, ...(prev?.pen ? { pen: prev.pen } : {}) };
      chargeLater = { model: agent.model, input: marked.usage.input, output: marked.usage.output, what: 'mark', batch: run.mode === 'overnight', extra: readUsage, second: marked.secondUsage };
      audit(e, { actor: 'makdive-ai', type: 'marked', submissionId: sub.id, candidateId: sub.candidateId, after: { total: questions.reduce((a, q) => a + (effectiveMarks(q) ?? 0), 0) } });
      const s = e.submissions.find((x) => x.id === sub.id)!;
      s.state = questions.some((q) => openFlags(q).length) ? 'completed_with_warnings' : 'completed';
      s.stateAt = now();
      delete s.error;
      for (const q of questions) {
        const m = effectiveMarks(q);
        const why = q.ai?.lostMarks && m !== null && m < q.maxMarks ? ` ${q.ai.lostMarks}` : '';
        emit(e, { ...ref, questionId: q.questionId, type: 'question_marked', message: `${sub.candidateId} · Q${q.number}: ${m === null ? 'no mark (needs a teacher)' : `${m}/${q.maxMarks}`}.${why}`.slice(0, 220), data: { number: q.number, marks: m, maxMarks: q.maxMarks, confidence: q.ai?.confidence?.level ?? null } });
        const serious = openFlags(q).filter((f) => f.severity === 'high');
        if (serious.length) emit(e, { ...ref, questionId: q.questionId, type: 'teacher_review_required', message: `${sub.candidateId} · Q${q.number} needs your review: ${serious[0].detail}`.slice(0, 220), data: { number: q.number, flags: serious.length } });
      }
      const total = questions.reduce((a, q) => a + (effectiveMarks(q) ?? 0), 0);
      const max = questions.reduce((a, q) => a + q.maxMarks, 0);
      emit(e, { ...ref, type: 'script_marked', message: `${sub.candidateId} marked: ${total}/${max} (provisional until you confirm).`, data: { total, maxTotal: max, provisional: true } });
    });
    if (chargeLater) await charge(userId, examId, runId, chargeLater);
  }

  /**
   * Charges one piece of AI work (never breaks marking) and adds its credits to the run, so the teacher sees
   * what a class cost: reading the handwriting, marking, second markings.
   */
  async function charge(userId: string, examId: string, runId: string | null, u: { model: string; input: number; output: number; what: 'mark' | 'remark' | 'read' | 'split'; batch?: boolean; extra?: Array<{ model: string; input: number; output: number }>; second?: { input: number; output: number } }) {
    const { second, ...usage } = u;
    try { deps.onUsage?.(userId, usage); } catch { /* metering never breaks marking */ }
    if (!runId || !deps.creditsFor) return;
    const credits = deps.creditsFor(u.model, u.input, u.output, u.batch, u.what, u.extra);
    // Split for the breakdown: the reading (extra) is priced on its own; second markings are part of the marking.
    const own = deps.creditsFor(u.model, u.input, u.output, u.batch, u.what);
    const read = credits - own;
    const secondCredits = second && (second.input || second.output) ? Math.min(own, deps.creditsFor(u.model, second.input, second.output, u.batch, 'remark')) : 0;
    await mutate(userId, examId, (e) => {
      const r = e.runs.find((x) => x.id === runId);
      if (!r) return;
      r.credits = (r.credits ?? 0) + credits;
      const by = (r.creditsBy ??= {});
      if (read > 0) by.read = (by.read ?? 0) + read;
      if (secondCredits > 0) by.second = (by.second ?? 0) + secondCredits;
      const key = u.what === 'read' ? 'read' : u.what;
      by[key] = (by[key] ?? 0) + own - secondCredits;
    }).catch(() => undefined);
  }

  /** "reading 120, marking 220, second marking 40" for the end-of-run message. */
  function breakdown(r: MarkingRun): string {
    const b = r.creditsBy;
    if (!b) return '';
    const parts = ([['read', 'reading the handwriting'], ['mark', 'marking'], ['second', 'second marking'], ['split', 'splitting the class PDF'], ['remark', 're-marking']] as const)
      .filter(([k]) => (b[k] ?? 0) > 0).map(([k, label]) => `${label} ${b[k]!.toLocaleString('en-US')}`);
    return parts.length > 1 ? ` (${parts.join(', ')})` : '';
  }

  /** " 42 pages in 6 min, 380 credits." for a live run; overnight runs wait for the batch, so only pages and credits. */
  function timing(subs: Submission[], r: MarkingRun): string {
    const pages = subs.filter((s) => s.state !== 'failed').reduce((a, s) => a + s.pages, 0);
    if (!pages || !r.startedAt || !r.finishedAt) return '';
    if (r.mode === 'overnight') return r.credits ? ` ${pages} page${pages === 1 ? '' : 's'}, ${r.credits.toLocaleString('en-US')} credits${breakdown(r)}, half price overnight.` : '';
    const sec = Math.max(1, Math.round((Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 1000));
    return ` ${pages} page${pages === 1 ? '' : 's'} in ${sec < 90 ? `${sec} s` : `${Math.round(sec / 60)} min`}${r.credits ? `, ${r.credits.toLocaleString('en-US')} credits${breakdown(r)}` : ''}.`;
  }

  async function runMarkJob(job: FileJob<MarkJobPayload>, ctx: JobContext) {
    const { examId, runId, segment } = job.payload;
    const userId = job.ownerId;
    const started = Date.now();
    const own = (await load(userId, examId)).runs.find((x) => x.id === runId);
    if (!own) throw new JobError('RUN_NOT_FOUND', 'The marking run is not saved yet.', true);
    if (own.state === 'cancelled') return { examId, runId, state: 'cancelled' };
    const overnight = own.mode === 'overnight';
    // Model calls made by this job (and everything it awaits) are sent as half-price batches.
    if (overnight && !isOvernight()) return runOvernight(() => runMarkJob(job, ctx));
    const segmentBudget = overnight ? OVERNIGHT_BUDGET_MS : budget;
    await mutate(userId, examId, (e) => { const r = e.runs.find((x) => x.id === runId); if (r && r.state === 'queued') { r.state = 'recognizing'; r.startedAt = now(); } });
    const pending = async () => {
      const e = await load(userId, examId);
      const r = e.runs.find((x) => x.id === runId)!;
      return r.submissionIds.filter((id) => { const s = e.submissions.find((x) => x.id === id); return s && !['completed', 'completed_with_warnings', 'failed'].includes(s.state); });
    };
    let queue = await pending();
    const total = (await load(userId, examId)).runs.find((x) => x.id === runId)!.submissionIds.length;
    let continued = false;
    // Scripts marked at the same time. When the provider says it is busy, one fewer runs from then on (never
    // below one), so a big class slows down a little instead of failing scripts.
    let allowed = Math.min(overnight ? OVERNIGHT_CONCURRENCY : concurrency, queue.length || 1);
    const worker = async (slot: number) => {
      while (queue.length && !ctx.signal.aborted) {
        if (slot >= allowed) return;
        if (Date.now() - started > segmentBudget) { continued = true; return; }
        const id = queue.shift()!;
        for (let attempt = 1; ; attempt++) {
          try {
            await processCandidate(userId, examId, runId, id, ctx.signal);
            break;
          } catch (err) {
            const je = err instanceof JobError ? err : err instanceof ExamInputError ? new JobError(err.code, err.message) : null;
            if (ctx.signal.aborted) throw err;
            if (je?.retryable && /BUSY|RATE|OVERLOAD|429/i.test(je.code) && allowed > 1) allowed--;
            if (je?.retryable && attempt < 3) { await sleep((deps.retryDelayMs ?? 4000) * attempt * (0.75 + Math.random() * 0.5), ctx.signal); continue; }
            // One candidate's failure never stops the batch.
            const failed = (await load(userId, examId)).submissions.find((s) => s.id === id);
            const msg = je?.message ?? 'The script could not be processed.';
            await setState(userId, examId, runId, id, 'failed', { code: je?.code ?? 'PROCESSING_FAILED', message: msg }, { runId, submissionId: id, candidateId: failed?.candidateId, type: 'teacher_review_required', message: `${failed?.candidateId ?? 'A script'} could not be marked: ${msg} The other scripts continue.`, data: { code: je?.code ?? 'PROCESSING_FAILED' } });
            break;
          }
        }
        const done = total - (await pending()).length;
        await ctx.progress(`marked ${done} of ${total} scripts`, Math.round((90 * done) / Math.max(1, total)));
      }
    };
    await Promise.all(Array.from({ length: allowed }, (_, slot) => worker(slot)));
    if (ctx.signal.aborted) throw new JobError('CANCELLED', 'Marking was interrupted.', true);
    if (!runLive(await load(userId, examId), runId)) return { examId, runId, state: 'cancelled' };
    queue = await pending();
    if (queue.length && !continued) {
      // Every script of this segment was worked on; one still unfinished would otherwise be handed to
      // continuation jobs forever. Report it instead.
      for (const id of queue) {
        const sub = (await load(userId, examId)).submissions.find((s) => s.id === id);
        await setState(userId, examId, runId, id, 'failed', { code: 'PROCESSING_FAILED', message: 'The script did not finish processing. Ask to re-mark it.' }, { runId, submissionId: id, candidateId: sub?.candidateId, type: 'teacher_review_required', message: `${sub?.candidateId ?? 'A script'} did not finish processing. Ask to re-mark it.` });
      }
      queue = await pending();
    }
    if (queue.length || continued) {
      const next = await queueFor(own).submit<MarkJobPayload>({ type: 'exam.mark', ownerId: userId, payload: { examId, runId, segment: segment + 1 }, idempotencyKey: `${runId}:${segment + 1}`, maxAttempts: 3 });
      await mutate(userId, examId, (e) => { const r = e.runs.find((x) => x.id === runId); if (r && !r.jobIds.includes(next.job.id)) r.jobIds.push(next.job.id); });
      return { examId, runId, continuedIn: next.job.id };
    }
    await mutate(userId, examId, (e) => {
      if (!runLive(e, runId)) return;
      const r = e.runs.find((x) => x.id === runId)!; r.state = 'generating_artifacts';
      emit(e, { runId, jobId: job.id, type: 'pdf_generation_started', progress: runProgress(e, runId), message: 'Drawing red-pen marks on each script and building the report and workbook.' });
    });
    await ctx.progress('generating annotated papers, report and workbook', 92);
    let artifactError: string | null = null;
    let set: ArtifactSet | null = null;
    try { set = await generateArtifacts(userId, examId); } catch (err) { artifactError = err instanceof Error ? err.message : 'Artifact generation failed.'; }
    if (ctx.signal.aborted) throw ctx.signal.reason;
    const e = await mutate(userId, examId, (x) => {
      if (!runLive(x, runId)) return;
      const r = x.runs.find((y) => y.id === runId)!;
      const subs = x.submissions.filter((s) => r.submissionIds.includes(s.id));
      r.state = subs.every((s) => s.state === 'failed') ? 'failed' : subs.some((s) => s.state !== 'completed') || artifactError ? 'completed_with_warnings' : 'completed';
      r.finishedAt = now();
      if (artifactError) r.error = artifactError;
      const pdfs = set ? Object.keys(set.candidatePdfs).length : 0;
      if (set) emit(x, { runId, jobId: job.id, type: 'pdf_generation_completed', message: `${pdfs} marked PDF${pdfs === 1 ? '' : 's'} generated and checked${set.problems.length ? `; ${set.problems.length} note${set.problems.length === 1 ? '' : 's'} for you` : ''}.`, data: { pdfs, verified: set.verified ?? pdfs, problems: set.problems.length } });
      const failedN = subs.filter((s) => s.state === 'failed').length;
      const review = subs.filter((s) => s.state === 'completed_with_warnings').length;
      if (r.state === 'failed') emit(x, { runId, jobId: job.id, type: 'job_failed', progress: runProgress(x, runId), message: `Marking failed for every script${artifactError ? ` (${artifactError.slice(0, 120)})` : ''}. Nothing was lost: re-send or ask to re-mark.`, data: { failed: failedN } });
      else emit(x, { runId, jobId: job.id, type: 'job_completed', progress: runProgress(x, runId), message: `Marking finished: ${subs.length - failedN} of ${subs.length} scripts marked${review ? `, ${review} with items to review` : ''}${failedN ? `, ${failedN} could not be marked` : ''}.${timing(subs, r)} Marks stay provisional until you confirm them.`, data: { state: r.state, credits: r.credits ?? null, pages: subs.filter((s) => s.state !== 'failed').reduce((a, s) => a + s.pages, 0), seconds: r.startedAt ? Math.round((Date.parse(r.finishedAt!) - Date.parse(r.startedAt)) / 1000) : null, marked: subs.length - failedN, review, failed: failedN, artifactError: artifactError ? artifactError.slice(0, 160) : null } });
    });
    const r = e.runs.find((y) => y.id === runId)!;
    void Promise.resolve(deps.afterExport?.(userId, examId)).catch((err: unknown) => console.warn('[records] filing marked papers failed:', err instanceof Error ? err.message : err));
    void announce(userId, examId, `marking_finished:${runId}`, (x) => { const subs = x.submissions.filter((s) => r.submissionIds.includes(s.id)); return { type: 'marking_finished', examId, title: x.title, scripts: subs.length, marked: subs.filter((s) => s.state !== 'failed').length, failed: subs.filter((s) => s.state === 'failed').length, needAttention: subs.filter((s) => s.state === 'completed_with_warnings').length, papersReady: !!set && Object.keys(set.candidatePdfs).length > 0 }; });
    return { examId, runId, state: r.state, artifactError };
  }

  // ── Results, edits and corrections ──────────────────────────────────────
  function summaries(e: ExamRecord) {
    const { summaries: list, scheme, failed } = currentSummaries(e);
    return { list, scheme, failed, stats: scheme ? classStatistics(list, scheme, e.passPercent, failed.length) : null };
  }

  // ── Accuracy laboratory: human marks kept apart from the results, compared with the AI's own marks ──────────────────────────────────────────────────
  async function recordHumanMarks(userId: string, examId: string, rows: Array<{ registrationNumber: string; marks: Array<{ question: string; marks: number }> }>, opts: { replace?: boolean } = {}) {
    const exam = await load(userId, examId); assertActive(exam); const scheme = confirmedScheme(exam)?.scheme;
    if (!scheme) throw new ExamInputError('NO_SCHEME', 'The examination needs a confirmed marking scheme before human marks can be compared.', 409);
    const humans: Record<string, Record<string, number>> = opts.replace ? {} : JSON.parse(JSON.stringify(exam.lab?.humanMarks ?? {}));
    const unmatched: string[] = []; const invalid: string[] = []; const ignored = new Set<string>(); let recorded = 0; const scripts = new Set<string>();
    for (const row of rows) {
      const sub = findSub(exam, row.registrationNumber); if (!sub) { unmatched.push(row.registrationNumber); continue; }
      const k = sub.candidateId.toLowerCase().replace(/[^a-z0-9]/g, '');
      for (const m of row.marks) {
        const sq = findQuestion(scheme, m.question); if (!sq) { ignored.add(m.question); continue; }
        if (!Number.isFinite(m.marks) || m.marks < 0 || m.marks > sq.maxMarks) { invalid.push(`${sub.candidateId} question ${sq.number}: ${m.marks} is outside 0 to ${sq.maxMarks}`); continue; }
        (humans[k] ??= {})[sq.number] = m.marks; recorded++; scripts.add(sub.candidateId);
      }
    }
    await mutate(userId, examId, (e) => { e.lab = { humanMarks: humans, importedAt: now(), by: userId }; });
    return { recorded, scripts: scripts.size, unmatched: [...new Set(unmatched)].slice(0, 30), ignoredQuestions: [...ignored], invalid: invalid.slice(0, 20) };
  }
  async function accuracy(userId: string, examId: string) { return accuracyReport(await load(userId, examId)); }
  async function accuracyAcrossExams(userId: string) { return accuracyByCourse(await deps.store.list(userId, 200)); }

  /** For the lecturer or the AI app: where each question's marks landed on the last marked paper, and why any are only on the summary page. */
  async function explainAnnotations(userId: string, examId: string, ref?: string) {
    const exam = await load(userId, examId); const art = exam.artifacts.find((a) => a.status === 'ready');
    const subs = ref ? [findSub(exam, ref)].filter((s): s is Submission => !!s) : exam.submissions.filter((s) => exam.results[s.id]);
    if (ref && !subs.length) throw new ExamInputError('UNKNOWN_CANDIDATE', `No script "${ref}".`, 404);
    return { markedPapersReady: !!art, current: !!art && art.resultRevision === exam.resultRevision, scripts: subs.map((s) => { const p = art?.placement?.[s.id]; const sources = s.documentId ? 'read by Makdive' : 'not read by Makdive yet'; return { registrationNumber: s.candidateId, reading: s.fromChat ? 'marked from photos in a chat (no scan stored)' : sources, marksBesideAnswers: p?.placed ?? null, onSummaryPageOnly: p?.summaryOnly ?? [], why: [...new Set((p?.reasons ?? []).map((x) => x.reason))], annotationsByAiApp: (exam.results[s.id]?.pen ?? []).filter((m) => m.source === 'ai_app').length }; }), problems: art?.problems ?? [] };
  }

  /** How many decisions are remembered for this lecturer, and deleting them all. */
  async function correctionMemory(userId: string) { return { remembered: deps.corrections ? (await deps.corrections.list(userId, 5000)).length : 0 }; }
  async function forgetCorrections(userId: string) { let n = 0; if (deps.corrections) for (const c of await deps.corrections.list(userId, 5000)) { if (await deps.corrections.delete(c.id, userId)) n++; } return { deleted: n }; }

  async function overrideMark(userId: string, examId: string, ref: { submission: string; question: string }, input: { marks: number; reason: string }) {
    const exam = await load(userId, examId);
    const sub = findSub(exam, ref.submission);
    const res = sub ? exam.results[sub.id] : undefined;
    if (!sub || !res) throw new ExamInputError('UNKNOWN_CANDIDATE', `No marked script for "${ref.submission}".`, 404);
    const scheme = schemeOf(exam, res.schemeVersion)!;
    const sq = findQuestion(scheme, ref.question);
    const q = sq && res.questions.find((x) => x.questionId === sq.id);
    if (!sq || !q) throw new ExamInputError('UNKNOWN_QUESTION', `No question "${ref.question}" in the marking scheme.`, 404);
    const step = scheme.allowHalfMarks ? Number.isInteger(input.marks * 2) : Number.isInteger(input.marks);
    if (!Number.isFinite(input.marks) || input.marks < 0 || input.marks > sq.maxMarks) throw new ExamInputError('MARK_OUT_OF_RANGE', `Question ${sq.number} is worth ${sq.maxMarks} marks; ${input.marks} is not possible.`, 422);
    if (!step) throw new ExamInputError('MARK_STEP', `The scheme allows ${scheme.allowHalfMarks ? 'half' : 'whole'} marks only.`, 422);
    const conflict = q.ai && !q.ai.answerFound && input.marks > 0 ? 'The marker found no answer for this question; the override keeps your mark and records this note.'
      : sq.workingRequired && q.ai?.criterionResults.length && input.marks >= sq.maxMarks && q.ai.criterionResults.some((c) => sq.criteria.find((x) => x.id === c.criterionId)?.kind === 'method' && c.awardedMarks === 0) ? 'The scheme requires working and the marker found none; full marks is an examiner decision recorded as an override.' : null;
    const before = effectiveMarks(q);
    const updated = await mutate(userId, examId, (e) => {
      const rq = e.results[sub.id].questions.find((x) => x.questionId === sq.id)!;
      e.resultRevision++;
      rq.override = { marks: input.marks, reason: input.reason.slice(0, 1000) || 'Examiner decision', by: userId, at: now(), rubricConflict: conflict };
      rq.confirmed = null;
      rq.history.push({ revision: e.resultRevision, at: now(), actor: userId, kind: 'override', before, after: input.marks, reason: rq.override.reason });
      e.results[sub.id].updatedAt = now();
      audit(e, { actor: userId, type: 'override', submissionId: sub.id, candidateId: sub.candidateId, questionId: sq.id, before, after: input.marks, reason: rq.override.reason });
    });
    // Remember the decision (no student, no answer): it helps with similar questions later. Best effort; never blocks the change.
    const pref = updated.preferences ?? DEFAULT_PREFERENCES;
    if (deps.corrections && pref.learn !== false && before !== input.marks) await deps.corrections.put(randomUUID(), userId, { examId, course: exam.course ?? null, question: sq.number, questionText: sq.text ?? '', maxMarks: sq.maxMarks, before, after: input.marks, reason: input.reason.slice(0, 300) } as never).catch(() => undefined);
    return { exam: updated, candidateId: sub.candidateId, question: sq.number, before, after: input.marks, rubricConflict: conflict };
  }

  async function confirmResults(userId: string, examId: string, ref: { submission: string; question?: string }) {
    const exam = await load(userId, examId);
    const sub = findSub(exam, ref.submission);
    if (!sub || !exam.results[sub.id]) throw new ExamInputError('UNKNOWN_CANDIDATE', `No marked script for "${ref.submission}".`, 404);
    const scheme = schemeOf(exam, exam.results[sub.id].schemeVersion)!;
    const sq = ref.question ? findQuestion(scheme, ref.question) : null;
    if (ref.question && !sq) throw new ExamInputError('UNKNOWN_QUESTION', `No question "${ref.question}".`, 404);
    const unmarked = exam.results[sub.id].questions.filter((q) => (!sq || q.questionId === sq.id) && effectiveMarks(q) === null);
    if (unmarked.length) throw new ExamInputError('UNMARKED', `Question(s) ${unmarked.map((q) => q.number).join(', ')} have no mark yet; set a mark before confirming.`, 409);
    return mutate(userId, examId, (e) => {
      e.resultRevision++;
      for (const q of e.results[sub.id].questions) {
        if (sq && q.questionId !== sq.id) continue;
        q.confirmed = { by: userId, at: now() };
        q.history.push({ revision: e.resultRevision, at: now(), actor: userId, kind: 'confirm', before: effectiveMarks(q), after: effectiveMarks(q), reason: 'Confirmed by user' });
      }
      e.results[sub.id].updatedAt = now();
      audit(e, { actor: userId, type: 'confirm', submissionId: sub.id, candidateId: sub.candidateId, questionId: sq?.id });
    });
  }

  /**
   * Records a transcription correction on the candidate's document (original reading kept), then queues
   * re-marking of only the questions whose evidence or matched answer uses that element.
   */
  async function correctTranscription(userId: string, examId: string, ref: { submission: string }, input: { elementId?: string; page?: number; from?: string; to: string; remark?: boolean }) {
    const exam = await load(userId, examId);
    const sub = findSub(exam, ref.submission);
    if (!sub) throw new ExamInputError('UNKNOWN_CANDIDATE', `No script for "${ref.submission}".`, 404);
    const doc = await docFor(userId, examId, sub).catch(() => null);
    if (!doc) throw new ExamInputError('DOCUMENT_UNAVAILABLE', 'Makdive could not read this script again just now. The original paper is safely stored: try again in a moment.', 503);
    const els = doc.result.pages.flatMap((p) => p.elements.map((e) => ({ page: p.page, el: e, text: finalText(e, doc.corrections) })));
    let target = input.elementId ? els.find((x) => x.el.id === input.elementId) : undefined;
    if (!target && input.from) {
      const hits = els.filter((x) => (!input.page || x.page === input.page) && x.text.includes(input.from!));
      if (hits.length > 1) throw new ExamInputError('AMBIGUOUS_CORRECTION', `"${input.from}" appears in ${hits.length} places${input.page ? ` on page ${input.page}` : ''}. Say which page or element (${hits.slice(0, 5).map((h) => `${h.el.id} on page ${h.page}`).join(', ')}).`, 409, hits.map((h) => ({ elementId: h.el.id, page: h.page, text: h.text.slice(0, 200) })));
      target = hits[0];
    }
    if (!target) throw new ExamInputError('UNKNOWN_ELEMENT', input.from ? `"${input.from}" was not found in ${sub.candidateId}'s script${input.page ? ` on page ${input.page}` : ''}.` : 'Say which text to correct.', 404);
    const newText = input.from && !input.elementId ? target.text.split(input.from).join(input.to) : input.to;
    await deps.documents.correct(userId, sub.documentId, { elementId: target.el.id, text: newText });
    const res = exam.results[sub.id];
    const affected = res ? res.questions.filter((q) => q.ai?.evidenceElementIds.includes(target!.el.id) || q.mappedElementIds.includes(target!.el.id)).map((q) => q.questionId) : [];
    await mutate(userId, examId, (e) => {
      e.resultRevision++;
      const result = e.results[sub.id];
      if (result) {
        result.updatedAt = now(); result.released = null;
        for (const q of result.questions.filter(q => affected.includes(q.questionId))) {
          q.confirmed = null;
          if (q.ai && !q.ai.reviewFlags.some(f => f.code === 'transcription_affects_mark'))
            q.ai.reviewFlags.push({ code: 'transcription_affects_mark', severity: 'high', detail: 'The reading was corrected. Re-mark or review this question before release.' });
        }
      }
      audit(e, { actor: userId, type: 'transcription_correction', submissionId: sub.id, candidateId: sub.candidateId, before: target!.text.slice(0, 500), after: newText.slice(0, 500), reason: `element ${target!.el.id} on page ${target!.page}` });
    });
    let jobId: string | null = null;
    // The correction is the teacher's own data and is always saved; re-marking with the AI needs the plan.
    const premium = deps.entitlement ? await deps.entitlement(userId) : { allowed: true as const, message: undefined };
    if (input.remark !== false && affected.length && premium.allowed) {
      const { job } = await deps.queue.submit<RemarkJobPayload>({ type: 'exam.remark', ownerId: userId, payload: { examId, submissionId: sub.id, questionIds: affected, reason: `Transcription corrected: "${target.text.slice(0, 80)}" → "${newText.slice(0, 80)}"`, actor: userId } });
      jobId = job.id;
    }
    return { candidateId: sub.candidateId, elementId: target.el.id, page: target.page, before: target.text, after: newText, affectedQuestionIds: affected, jobId, ...(input.remark !== false && affected.length && !premium.allowed ? { remarkSkipped: premium.message ?? 'Re-marking needs an upgraded plan.' } : {}) };
  }

  async function remarkQuestions(userId: string, examId: string, submissionId: string, questionIds: string[], reason: string, actor: string, signal?: AbortSignal) {
    const exam = await load(userId, examId);
    const sub = exam.submissions.find((s) => s.id === submissionId);
    const res = exam.results[submissionId];
    if (!sub || !res) throw new JobError('NOT_MARKED', 'This script has not been marked yet.');
    await requireMarkableSubmission(userId, sub);
    const doc = await docFor(userId, examId, sub).catch(() => null);
    if (!doc) throw new JobError('DOCUMENT_UNAVAILABLE', 'Makdive could not read this script again just now. The original paper is safely stored.');
    const scheme = schemeOf(exam, res.schemeVersion)!;
    const match = matchAnswers(doc.result, doc.corrections, scheme);
    const agent = await deps.agent(userId);
    let marked: Awaited<ReturnType<typeof markCandidate>>;
    await deps.beforeAi?.(userId);
    try {
      marked = await markCandidate(agent.adapter, agent.model, { imagesForQuestions: deps.visualEvidence && agent.supportsVision !== false ? ids => markingImages(userId, examId, sub.id, match, ids) : undefined, scheme, questionIds, match, questionPaperText: await questionPaperText(userId, exam), runId: res.runId, schemeVersion: res.schemeVersion, signal, fallbackModel: agent.fallbackModel });
    } catch (e) { throw mapProvider(e); }
    const correctedIds = new Set(doc.corrections.map((c) => c.elementId));
    await mutate(userId, examId, (e) => {
      e.resultRevision++;
      const r = e.results[submissionId];
      for (const qid of questionIds) {
        const q = r.questions.find((x) => x.questionId === qid);
        const ai = marked.marks[qid];
        if (!q || !ai) continue;
        ai.basedOnCorrection = ai.evidenceElementIds.some((id) => correctedIds.has(id)) || (match.questions[qid]?.elementIds ?? []).some((id) => correctedIds.has(id));
        const before = effectiveMarks(q);
        q.ai = ai;
        q.confirmed = null;
        q.mappedElementIds = match.questions[qid]?.elementIds ?? [];
        q.mappingFlags = match.questions[qid]?.flags ?? [];
        q.history.push({ revision: e.resultRevision, at: now(), actor: 'makdive-ai', kind: 'ai_remark', before, after: effectiveMarks(q), reason });
        audit(e, { actor, type: 'remarked', submissionId, candidateId: sub.candidateId, questionId: qid, before, after: effectiveMarks(q), reason });
      }
      r.updatedAt = now();
      r.usage = { input: r.usage.input + marked.usage.input, output: r.usage.output + marked.usage.output };
      try { deps.onUsage?.(userId, { model: agent.model, input: marked.usage.input, output: marked.usage.output, what: 'remark' }); } catch { /* metering never breaks marking */ }
    });
  }

  /** Queues re-marking of some questions for one candidate (e.g. after the teacher asks for it in chat). */
  async function requestRemark(userId: string, examId: string, submissionRef: string, questionIds: string[] | null, reason: string) {
    const exam = await load(userId, examId);
    await requirePremium(userId);
    const sub = findSub(exam, submissionRef);
    const res = sub ? exam.results[sub.id] : undefined;
    if (!sub || !res) throw new ExamInputError('UNKNOWN_CANDIDATE', `No marked script for "${submissionRef}".`, 404);
    const ids = questionIds?.length ? questionIds : res.questions.map((q) => q.questionId);
    const { job } = await deps.queue.submit<RemarkJobPayload>({ type: 'exam.remark', ownerId: userId, payload: { examId, submissionId: sub.id, questionIds: ids, reason, actor: userId } });
    return job;
  }

  async function runRemarkJob(job: FileJob<RemarkJobPayload>, ctx: JobContext) {
    const p = job.payload;
    await ctx.progress('re-marking the affected questions', 20);
    await remarkQuestions(job.ownerId, p.examId, p.submissionId, p.questionIds, p.reason, p.actor, ctx.signal);
    await ctx.progress('regenerating the report and workbook', 70);
    const set = await generateArtifacts(job.ownerId, p.examId);
    return { examId: p.examId, artifactId: set.id };
  }

  // ── Artifacts ───────────────────────────────────────────────────────────
  function candidateReport(e: ExamRecord, s: CandidateSummary) {
    const r = e.results[s.submissionId];
    return {
      candidateId: s.candidateId, candidateName: s.candidateName, script: s.fileName, examId: e.id, resultRevision: e.resultRevision, markingRunId: r.runId, schemeVersion: r.schemeVersion,
      total: s.total, maxTotal: s.maxTotal, percent: s.percent, complete: s.complete, status: s.status, released: isReleased(r) ? r.released : null,
      questions: r.questions.map((q) => ({
        questionId: q.questionId, number: q.number, maxMarks: q.maxMarks, awardedMarks: effectiveMarks(q), status: s.questions.find((x) => x.questionId === q.questionId)?.status,
        source: q.override ? 'examiner_override' : q.ai?.basedOnCorrection ? 'ai_after_correction' : q.ai ? 'ai' : 'none',
        aiProposedMarks: q.ai?.awardedMarks ?? null, override: q.override, confirmed: q.confirmed,
        criterionResults: q.ai?.criterionResults ?? [], feedback: q.ai?.feedback ?? '', lostMarks: q.ai?.lostMarks ?? '',
        answerAsRead: q.ai?.answerAsRead ?? null, correction: q.ai?.correction ?? null, confidence: q.ai?.confidence ?? null,
        evidenceElementIds: q.ai?.evidenceElementIds ?? [], evidenceQuotes: q.ai?.evidenceQuotes ?? [], openReviewFlags: openFlags(q), history: q.history,
      })),
    };
  }

  async function generateArtifacts(userId: string, examId: string): Promise<ArtifactSet> {
    const exam = await load(userId, examId);
    const { list, scheme, stats } = summaries(exam);
    if (!scheme || !stats) throw new ExamInputError('NOTHING_TO_EXPORT', 'No marked scripts to export yet.', 409);
    const generatedAt = now();
    const runId = exam.runs[exam.runs.length - 1]?.id ?? 'none';
    const schemeVersion = Object.values(exam.results)[0]?.schemeVersion ?? confirmedScheme(exam)?.version ?? 0;
    const prev = exam.artifacts.find((a) => a.status === 'ready');
    const set: ArtifactSet = { id: randomUUID(), resultRevision: exam.resultRevision, createdAt: generatedAt, status: 'generating', renderVersion: RENDER_VERSION, candidatePdfs: {}, candidatePdfStamps: {}, problems: [] };
    const files: BundleFile[] = [];
    const pdfPaths: Record<string, string> = {};
    const usedNames = new Set<string>();
    for (const s of list) {
      const sub = exam.submissions.find((x) => x.id === s.submissionId)!;
      const res = exam.results[s.submissionId];
      // A name read from the paper names the file (Uwase_Aline_marked.pdf) instead of a made-up id.
      let name = `${sub.identity === 'paper' && sub.candidateName ? safeName(sub.candidateName) : safeName(s.candidateId)}_marked.pdf`;
      while (usedNames.has(name)) name = name.replace(/_marked\.pdf$/, '_x_marked.pdf');
      usedNames.add(name);
      let pdf: Buffer | null = null;
      // Reuse an unchanged candidate PDF from the previous export.
      if (prev?.candidatePdfs[s.submissionId] && prev.candidatePdfStamps?.[s.submissionId] === pdfStamp(res, (exam.preferences ?? DEFAULT_PREFERENCES).corrections, readKey(sub))) {
        try { pdf = (await deps.fileStore.read(prev.candidatePdfs[s.submissionId], userId)).data; set.candidatePdfs[s.submissionId] = prev.candidatePdfs[s.submissionId]; if (prev.placement?.[s.submissionId]) (set.placement ??= {})[s.submissionId] = prev.placement[s.submissionId]; set.verified = (set.verified ?? 0) + 1; } catch { pdf = null; }
      }
      if (!pdf && !sub.fromChat) {
        try {
          // Papers from an AI app were never read by Makdive: read them now so pen marks land beside the answers. When that is not possible
          // the marks go on a summary page after the untouched scan, and the lecturer is told.
          let doc = await docFor(userId, examId, sub).catch(() => null); let notReadWhy = '';
          if (!doc) {
            const pagesOf = Array.from({ length: Math.max(1, sub.pages) }, (_, i) => ({ page: i + 1, source: 'recognition' as const, width: 1000, height: 1400, deskewDegrees: 0, transforms: [], quality: { score: 1, issues: [] } as any, elements: [], readingOrder: [], languages: [], notes: [], needsReview: false }));
            doc = { result: { pipelineVersion: 'none', file: { name: sub.fileName, sha256: sub.sha256, format: sub.mime === 'application/pdf' ? 'pdf' : 'image', totalPages: sub.pages }, pages: pagesOf, needsReview: false, model: null, usage: { input: 0, output: 0 }, limitations: ['not read by Makdive'] } } as any;
            notReadWhy = (await load(userId, examId).catch(() => null))?.submissions.find((x) => x.id === sub.id)?.reading?.message ?? 'Makdive has not read this handwriting yet.';
            set.problems.push(`${s.candidateId}: the marks are on the summary page after the scan and not beside the answers. Why: ${notReadWhy}`);
          }
          const original = (await deps.fileStore.read(sub.fileId, userId)).data;
          // The marks were given without knowing where each answer sits on the page (an AI app marked from the pictures). Now that the paper is
          // read, tie every question to the writing Makdive matched to it, so its marks are drawn beside that answer. A question with no
          // confident match stays on the summary page: nothing is placed by guessing.
          let drawRes = res;
          // Marks whose cited writing is not in this reading (the script was read again, or the AI cited ids from another reading) are tied to the
          // writing Makdive matched to the question now. The marks themselves are never changed.
          const known = new Set(doc.result.pages.flatMap((pg) => pg.elements.map((el) => el.id)));
          const stale = (q: QuestionResult) => !q.mappedElementIds.some((id) => known.has(id)) && !(q.ai?.evidenceElementIds ?? []).some((id) => known.has(id));
          if (res.questions.some(stale)) {
            const m = matchAnswers(doc.result, doc.corrections, scheme);
            if (res.questions.some((q) => stale(q) && (m.questions[q.questionId]?.elementIds.length ?? 0) > 0)) {
              drawRes = { ...res, questions: res.questions.map((q) => (stale(q) ? { ...q, mappedElementIds: m.questions[q.questionId]?.elementIds ?? [], ...(q.ai ? { ai: { ...q.ai, evidenceElementIds: [], criterionResults: q.ai.criterionResults.map((c) => ({ ...c, evidenceElementIds: undefined })) } } : {}) } : q)) };
              await mutate(userId, examId, (e) => { const r = e.results[sub.id]; if (r) r.questions = r.questions.map((q) => (q.mappedElementIds.length ? q : { ...q, mappedElementIds: m.questions[q.questionId]?.elementIds ?? [] })); }).catch(() => undefined);
            }
          }
          const draw = () => annotateScript({ notation: (exam.preferences ?? DEFAULT_PREFERENCES).notation, cleanup: exam.scanCleanup ?? 'standard', original, fileName: sub.fileName, doc: doc.result, result: drawRes, summary: s, scheme, summaryPage: 'always', meta: { examTitle: exam.title, examId: exam.id, runId: res.runId, resultRevision: exam.resultRevision, generatedAt }, maxPages: deps.maxPages, released: isReleased(res), corrections: (exam.preferences ?? DEFAULT_PREFERENCES).corrections });
          // Reopen, render and match the PDF to the stored marks before anyone can download it; one redraw on failure.
          let out = await draw();
          const expect = { candidateId: s.candidateId, revision: exam.resultRevision, sourcePages: out.sourcePages, total: s.total, maxTotal: s.maxTotal, placedMarks: out.placed };
          let check = await verifyMarkedPdf(out.pdf, expect);
          if (!check.ok) { out = await draw(); check = await verifyMarkedPdf(out.pdf, { ...expect, sourcePages: out.sourcePages, placedMarks: out.placed }); }
          if (!check.ok) throw new Error(`it failed its final check: ${check.problems.slice(0, 2).join('; ')}`);
          set.verified = (set.verified ?? 0) + 1;
          pdf = out.pdf;
          const reasons = out.summaryOnly.length ? explainUnplaced(doc, drawRes, out.summaryOnly, (doc.result as { pipelineVersion?: string }).pipelineVersion === 'none' ? notReadWhy : undefined) : [];
          (set.placement ??= {})[s.submissionId] = { placed: out.placed, summaryOnly: out.summaryOnly, reasons, arrows: out.arrows, labelled: out.labelled };
          if (out.summaryOnly.length) set.problems.push(`${s.candidateId}: marks for ${out.summaryOnly.join(', ')} are on the summary page only. ${[...new Set(reasons.map((r) => r.reason))].join(' ')}`);
          set.candidatePdfs[s.submissionId] = (await deps.fileStore.put({ userId, name, mime: 'application/pdf', kind: 'pdf', data: pdf, ttlMs: RETENTION_MS })).id;
        } catch (err) {
          set.problems.push(`${s.candidateId}: the marked PDF could not be generated (${err instanceof Error ? err.message.slice(0, 120) : 'error'}).`);
        }
      }
      set.candidatePdfStamps[s.submissionId] = pdfStamp(res, (exam.preferences ?? DEFAULT_PREFERENCES).corrections, readKey(sub));
      if (pdf) { files.push({ path: `candidates/${name}`, data: pdf, kind: 'candidate_pdf' }); pdfPaths[s.submissionId] = `candidates/${name}`; }
      // The student's own marking report, built from the same stored marks and filed beside the marked paper.
      try {
        const stamp = pdfStamp(res, (exam.preferences ?? DEFAULT_PREFERENCES).corrections, readKey(sub)); let rid = prev?.candidateReports?.[s.submissionId]; let rbuf: Buffer | null = null;
        if (rid && prev?.candidateReportStamps?.[s.submissionId] === stamp) { try { rbuf = (await deps.fileStore.read(rid, userId)).data; } catch { rid = undefined; } } else rid = undefined;
        if (!rid || !rbuf) {
          const approved = res.questions.length > 0 && res.questions.every((q) => !!q.confirmed || !!q.override);
          rbuf = await buildStudentReport({ examTitle: exam.title, course: exam.course ?? null, candidateId: s.candidateId, candidateName: sub.candidateName ?? null, idLabel: exam.idLabel, generatedAt, result: res, scheme, summary: s, grade: gradeFor(s.percent, exam.passPercent), passPercent: exam.passPercent, status: isReleased(res) ? 'released' : approved ? 'approved' : 'proposal' });
          rid = (await deps.fileStore.put({ userId, name: name.replace(/_marked\.pdf$/, '_report.pdf'), mime: 'application/pdf', kind: 'pdf', data: rbuf, ttlMs: RETENTION_MS })).id;
        }
        (set.candidateReports ??= {})[s.submissionId] = rid; (set.candidateReportStamps ??= {})[s.submissionId] = stamp;
        files.push({ path: `candidates/${name.replace(/_marked\.pdf$/, '_report.pdf')}`, data: rbuf, kind: 'candidate_report_pdf' });
      } catch (err) { set.problems.push(`${s.candidateId}: the marking report could not be generated (${err instanceof Error ? err.message.slice(0, 100) : 'error'}).`); }
      files.push({ path: `reports/${safeName(s.candidateId)}_marking.json`, data: Buffer.from(JSON.stringify(candidateReport(exam, s), null, 2)), kind: 'candidate_report' });
    }
    const pdfFiles = files.filter((f) => f.kind === 'candidate_pdf');
    if (pdfFiles.length) {
      try {
        const combined = await PDFDocument.create();
        for (const f of pdfFiles) {
          const source = await PDFDocument.load(f.data);
          for (const page of await combined.copyPages(source, source.getPageIndices())) combined.addPage(page);
        }
        set.classPdfFileId = (await deps.fileStore.put({ userId, name: 'class-marked-papers.pdf', mime: 'application/pdf', kind: 'pdf', data: Buffer.from(await combined.save()), ttlMs: RETENTION_MS })).id;
      } catch {
        set.problems.push('The combined class PDF could not be created. Download the individual marked PDFs or the class ZIP instead.');
      }
    }
    const meta = { runId, schemeVersion, generatedAt };
    const workbook = await buildWorkbook(exam, scheme, list, stats, meta);
    const data = buildReportData(exam, scheme, list, stats, pdfPaths, meta);
    const html = renderExamReport(data);
    const check = validateExamReport(html, deps.forbiddenStrings);
    if (!check.valid) throw new ExamInputError('ARTIFACT_INVALID', `The results report failed validation: ${check.problems.join('; ')}`, 500);
    const summary = { examId: exam.id, title: exam.title, resultRevision: exam.resultRevision, markingRunId: runId, schemeVersion, generatedAt, passPercent: exam.passPercent, statistics: stats, candidates: list, failed: data.failed, statusNote: 'Marks are AI-proposed unless marked user_confirmed; examiner overrides are recorded separately.' };
    files.push({ path: 'index.html', data: Buffer.from(html), kind: 'report' }, { path: 'results.xlsx', data: workbook, kind: 'workbook' }, { path: 'summary.json', data: Buffer.from(JSON.stringify(summary, null, 2)), kind: 'summary' });
    const { zip } = await buildBundle(files, { examId: exam.id, title: exam.title, resultRevision: exam.resultRevision, runId, schemeVersion, generatedAt, candidates: list.map((s) => ({ candidateId: s.candidateId, submissionId: s.submissionId, sourceSha256: exam.submissions.find((x) => x.id === s.submissionId)!.sha256, pdf: pdfPaths[s.submissionId] ?? null, report: `reports/${safeName(s.candidateId)}_marking.json` })) });
    const stem = safeName(exam.title).slice(0, 40) || 'examination';
    set.workbookFileId = (await deps.fileStore.put({ userId, name: `${stem}-results-r${exam.resultRevision}.xlsx`, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'spreadsheet', data: workbook, ttlMs: RETENTION_MS })).id;
    set.summaryFileId = (await deps.fileStore.put({ userId, name: `${stem}-summary-r${exam.resultRevision}.json`, mime: 'application/json', kind: 'text', data: Buffer.from(JSON.stringify(summary, null, 2)), ttlMs: RETENTION_MS })).id;
    set.htmlFileId = (await deps.fileStore.put({ userId, name: `${stem}-report-r${exam.resultRevision}.html`, mime: 'text/html; charset=utf-8', kind: 'document', data: Buffer.from(html), ttlMs: RETENTION_MS })).id;
    set.bundleBytes = zip.length;
    try {
      set.bundleFileId = (await deps.fileStore.put({ userId, name: `${stem}-marking-package-r${exam.resultRevision}.zip`, mime: 'application/zip', kind: 'archive', data: zip, ttlMs: RETENTION_MS })).id;
    } catch (err) {
      set.problems.push(`The complete package (${Math.round(zip.length / 1048576)} MB) is larger than the file store allows; download the workbook, report and papers separately or raise FILE_STORE_MAX_BYTES.`);
    }
    set.status = 'ready';
    await mutate(userId, examId, (e) => {
      // Newest first by the marks they show, not by who finished drawing last: a slow export of older marks must never be taken for the latest.
      e.artifacts.unshift(set);
      e.artifacts = e.artifacts.map((x, i) => ({ x, i })).sort((p, q) => q.x.resultRevision - p.x.resultRevision || (q.x.renderVersion ?? 0) - (p.x.renderVersion ?? 0) || p.i - q.i).map((y) => y.x).slice(0, 10);
      audit(e, { actor: userId, type: 'export', after: { artifactId: set.id, resultRevision: set.resultRevision } });
    });
    return set;
  }

  async function requestExport(userId: string, examId: string) {
    const exam = await load(userId, examId);
    if (!Object.keys(exam.results).length) throw new ExamInputError('NOTHING_TO_EXPORT', 'No marked scripts to export yet.', 409);
    await requirePremium(userId);
    const latest = exam.artifacts.find((a) => a.status === 'ready');
    if (latest && latest.resultRevision === exam.resultRevision && (latest.renderVersion ?? 0) === RENDER_VERSION) return { job: null, artifact: latest, fresh: true };
    const { job } = await deps.queue.submit<ExportJobPayload>({ type: 'exam.export', ownerId: userId, payload: { examId, revision: exam.resultRevision }, idempotencyKey: `${examId}:export:${exam.resultRevision}:r${RENDER_VERSION}:${latest?.id.slice(0, 8) ?? 'none'}` });
    return { job, artifact: latest ?? null, fresh: false };
  }

  async function runExportJob(job: FileJob<ExportJobPayload>, ctx: JobContext) {
    await ctx.progress('generating annotated papers, report and workbook', 10);
    const set = await generateArtifacts(job.ownerId, job.payload.examId);
    void Promise.resolve(deps.afterExport?.(job.ownerId, job.payload.examId)).catch((err: unknown) => console.warn('[records] filing marked papers failed:', err instanceof Error ? err.message : err));
    void announce(job.ownerId, job.payload.examId, 'papers_ready', (x) => ({ type: 'papers_ready', examId: x.id, title: x.title, papers: Object.keys(set.candidatePdfs).length }));
    return { examId: job.payload.examId, artifactId: set.id, resultRevision: set.resultRevision };
  }

  deps.queue.register<MarkJobPayload, unknown>('exam.mark', runMarkJob);
  deps.overnightQueue?.register<MarkJobPayload, unknown>('exam.mark', runMarkJob);
  deps.queue.register<RemarkJobPayload, unknown>('exam.remark', runRemarkJob);
  deps.queue.register<ExportJobPayload, unknown>('exam.export', runExportJob);
  deps.queue.register<SchemeJobPayload, unknown>('exam.scheme', runSchemeJob);

  function artifactRefs(set: ArtifactSet) {
    const ttl = 60 * 60 * 1000;
    const url = (id?: string) => (id ? deps.fileStore.signedUrl(id, ttl) : null);
    return { id: set.id, resultRevision: set.resultRevision, createdAt: set.createdAt, status: set.status, problems: set.problems, classPdfUrl: url(set.classPdfFileId), candidatePdfs: Object.entries(set.candidatePdfs).map(([submissionId, id]) => ({ submissionId, name: `${submissionId}.pdf`, url: url(id) })), bundleUrl: url(set.bundleFileId), workbookUrl: url(set.workbookFileId), reportUrl: url(set.htmlFileId), summaryUrl: url(set.summaryFileId) };
  }

  async function artifacts(userId: string, examId: string) {
    const exam = await load(userId, examId);
    return exam.artifacts.map((a) => ({ ...artifactRefs(a), stale: a.resultRevision !== exam.resultRevision }));
  }

  async function candidateView(userId: string, examId: string, ref: string) {
    const exam = await load(userId, examId);
    const sub = findSub(exam, ref);
    if (!sub) throw new ExamInputError('UNKNOWN_CANDIDATE', `No candidate "${ref}" in this examination.`, 404);
    const res = exam.results[sub.id];
    const scheme = res ? schemeOf(exam, res.schemeVersion) : null;
    const summary = res && scheme ? summarizeCandidate(res, sub, scheme, exam.passPercent) : null;
    const set = exam.artifacts.find((a) => a.status === 'ready' && a.candidatePdfs[sub.id]);
    return {
      submission: { id: sub.id, candidateId: sub.candidateId, candidateName: sub.candidateName ?? null, fileName: sub.fileName, pages: sub.pages, state: sub.state, error: sub.error ?? null, identity: sub.identity },
      summary, result: res ? candidateReport(exam, summary!) : null,
      markedPdf: set ? { fileId: set.candidatePdfs[sub.id], url: deps.fileStore.signedUrl(set.candidatePdfs[sub.id], 60 * 60 * 1000), resultRevision: set.resultRevision, stale: !res || set.candidatePdfStamps[sub.id] !== pdfStamp(res, (exam.preferences ?? DEFAULT_PREFERENCES).corrections, readKey(sub)) } : null,
    };
  }


  // ── Teacher review: layout adjustments and release ──────────────────────
  const ARCHIVE_RETENTION_MS = Number(process.env.ARCHIVE_RETENTION_DAYS ?? 5 * 365) * 24 * 60 * 60 * 1000;
  const assertActive = (e: ExamRecord) => { if (e.archivedAt) throw new ExamInputError('ARCHIVED', 'This examination is archived and read-only. Restore it from the Archive to change it.', 409); };

  /**
   * Puts an examination in the archive: the students' records (original papers, marked copies, marks) are saved first into their long-term
   * storage, then the exam is hidden from the active lists, made read-only and kept for years instead of thirty days. Restoring undoes it.
   */
  // ── Merging scripts into one student's script ──────────────────────────────────────────────────────────────────────────────────
  const FINISHED_RUN = ['completed', 'completed_with_warnings', 'failed', 'cancelled'];
  const isPlaceholderSub = (s: Submission) => isPlaceholderId(s.candidateId, s.identity);
  const refIds = (exam: ExamRecord, refs: string[]) => refs.map((r) => findSub(exam, r)?.id ?? `?${r}`);
  const mergeBlockers = (exam: ExamRecord, ids: string[]) => {
    const out: string[] = [];
    if (exam.archivedAt) out.push('This examination is archived and read-only. Restore it from the Archive first.');
    for (const r of exam.runs.filter((x) => !FINISHED_RUN.includes(x.state))) if (ids.some((id) => r.submissionIds.includes(id))) { out.push('A marking run that includes these scripts is still going. Wait for it to finish, or stop it.'); break; }
    return out;
  };

  /** What a merge would do, without doing it: the scripts, their pages, the suggested order, duplicate pages, and anything that stops it. */
  async function previewMerge(userId: string, examId: string, refs: string[]) {
    const exam = await load(userId, examId); const ids = refIds(exam, refs); const known = ids.filter((i) => !i.startsWith('?'));
    const plan = planMerge(exam, known.length === ids.length ? ids : known, isReleased, isPlaceholderSub);
    if (known.length !== ids.length) plan.blockers.unshift(`Not found: ${ids.filter((i) => i.startsWith('?')).map((i) => i.slice(1)).join(', ')}.`);
    plan.blockers.push(...mergeBlockers(exam, known));
    return plan;
  }

  async function mergeScripts(userId: string, examId: string, input: { primary: string; scripts: string[]; order?: PageRef[]; exclude?: Array<PageRef & { reason?: string }>; identity?: string; acknowledgeDifferentStudents?: boolean; allowSingle?: boolean }) {
    const exam = await load(userId, examId); assertActive(exam);
    const primaryId = findSub(exam, input.primary)?.id; const ids = refIds(exam, input.scripts);
    if (ids.some((i) => i.startsWith('?'))) throw new ExamInputError('UNKNOWN_CANDIDATE', 'One of the selected scripts was not found.', 404);
    if (!primaryId || !ids.includes(primaryId)) throw new ExamInputError('BAD_PRIMARY', 'The primary script must be one of the selected scripts.');
    const plan = planMerge(exam, ids, isReleased, isPlaceholderSub, { allowSingle: !!input.allowSingle }); const blockers = [...plan.blockers, ...mergeBlockers(exam, ids)];
    if (blockers.length) throw new ExamInputError('MERGE_BLOCKED', blockers.join(' '), 409, blockers);
    const subs = ids.map((id) => exam.submissions.find((s) => s.id === id)!);
    // Every page of every selected script is either in the final order or explicitly left out (with a reason). None can vanish unnoticed.
    const all = plan.order; const key = (r: PageRef) => `${r.submissionId}:${r.page}`;
    const excluded = input.order ? (input.exclude ?? []) : plan.duplicates.map((d) => ({ ...d.duplicate, reason: 'the same sheet scanned twice' }));
    const order = input.order ?? plan.order.filter((r) => !excluded.some((x) => key(x) === key(r)));
    const want = new Set(all.map(key)); const got = [...order, ...excluded].map(key);
    if (new Set(got).size !== got.length) throw new ExamInputError('BAD_PAGE_ORDER', 'A page appears twice in the final order.');
    if (got.length !== want.size || got.some((k) => !want.has(k))) throw new ExamInputError('BAD_PAGE_ORDER', 'Every page of the selected scripts must be in the final order or left out on purpose. Some pages are missing or do not exist.');
    if (!order.length) throw new ExamInputError('BAD_PAGE_ORDER', 'The merged script would have no pages.');
    // Different students are never merged by accident.
    const real = new Set(subs.filter((s) => !isPlaceholderSub(s)).map((s) => s.candidateId.toLowerCase()));
    if (real.size > 1 && !input.acknowledgeDifferentStudents) throw new ExamInputError('DIFFERENT_STUDENTS', `These scripts carry different student identities (${[...real].join(', ')}). Confirm that they are the same student to merge them.`, 409);
    // The identity of the merged script: corrected by the lecturer, otherwise the primary's; a name found on another piece fills a missing name.
    const primary = subs.find((s) => s.id === primaryId)!; const idt = input.identity?.trim() ? resolveIdentity(input.identity) : null;
    if (input.identity?.trim() && !idt) throw new ExamInputError('BAD_IDENTITY', 'Could not read that as a registration number or a name.');
    const finalId = idt?.candidateId ?? primary.candidateId; const finalName = idt?.candidateName ?? primary.candidateName ?? subs.find((s) => s.candidateName)?.candidateName;
    if (exam.submissions.some((s) => !ids.includes(s.id) && s.candidateId.toLowerCase() === finalId.toLowerCase())) throw new ExamInputError('DUPLICATE_IDENTITY', `Another script (not selected) already has the identity ${finalId}. Select it too, or correct the identity.`, 409);
    // Build the combined file from the untouched originals. Nothing is recompressed; nothing is deleted.
    const files = await Promise.all(subs.map(async (s) => ({ submissionId: s.id, data: (await deps.fileStore.read(s.fileId, userId)).data, mime: s.mime })));
    let built: { pdf: Buffer; pages: number };
    try { built = await buildMergedPdf(files, order); } catch (e) { throw new ExamInputError('MERGE_FAILED', `The pages could not be combined${e instanceof Error ? `: ${e.message}` : ''}. Nothing was changed.`, 422); }
    if (deps.maxPages && built.pages > deps.maxPages) throw new ExamInputError('TOO_MANY_PAGES', `The merged script would have ${built.pages} pages; the limit is ${deps.maxPages}.`, 413);
    const stored = await deps.fileStore.put({ userId, name: `${finalId}-merged.pdf`, mime: 'application/pdf', kind: 'pdf', data: built.pdf, ttlMs: RETENTION_MS });
    const mergeId = randomUUID(); const merged: number[][] = subs.map((s) => order.flatMap((r, i) => (r.submissionId === s.id ? [i + 1] : [])));
    await mutate(userId, examId, (e) => {
      // Re-check inside the save: nothing may have changed since the plan was made.
      const cur = ids.map((id) => e.submissions.find((s) => s.id === id));
      if (cur.some((s) => !s)) throw new ExamInputError('CHANGED', 'A selected script changed while merging. Nothing was changed; try again.', 409);
      if (cur.some((s) => isReleased(e.results[s!.id]))) throw new ExamInputError('MERGE_BLOCKED', 'Results were released while merging. Nothing was changed.', 409);
      if (mergeBlockers(e, ids).length) throw new ExamInputError('MERGE_BLOCKED', mergeBlockers(e, ids)[0], 409);
      const snap = <T,>(x: T): T => JSON.parse(JSON.stringify(x));
      const results: Record<string, CandidateResult> = {}; for (const id of ids) if (e.results[id]) results[id] = snap(e.results[id]);
      const rec: MergeRecord = { id: mergeId, at: now(), by: userId, primaryId: primaryId, mergedFileId: stored.id, order: order.map((r) => ({ ...r })), excluded: excluded.map((x) => ({ submissionId: x.submissionId, page: x.page, reason: x.reason ?? 'left out' })),
        before: snap(e.submissions.find((s) => s.id === primaryId)!), removed: snap(ids.filter((id) => id !== primaryId).map((id) => e.submissions.find((s) => s.id === id)!)), results, ledger: snap((e.pages ?? []).filter((p) => ids.includes(p.submissionId))) };
      const p = e.submissions.find((s) => s.id === primaryId)!;
      // Every original file stays listed, even when a script that was already merged is merged again: its sources are carried over with their new page numbers.
      const where = (subId: string, page: number) => order.findIndex((r) => r.submissionId === subId && r.page === page) + 1;
      const sources = cur.flatMap((s, i) => (s!.sources?.length
        ? s!.sources.map((o) => ({ ...o, mergedPages: o.mergedPages.map((j) => where(s!.id, j)).filter((n) => n > 0) }))
        : [{ submissionId: s!.id, candidateId: s!.candidateId, ...(s!.candidateName ? { candidateName: s!.candidateName } : {}), fileId: s!.fileId, ...(s!.originalFileId ? { originalFileId: s!.originalFileId } : {}), fileName: s!.fileName, mime: s!.mime, sha256: s!.sha256, pages: s!.pages, uploadedAt: s!.uploadedAt, mergedPages: merged[i] }]));
      const via = cur.some((s) => s!.via === 'ai_app') ? 'ai_app' as const : p.via;
      p.candidateId = finalId; if (finalName) p.candidateName = finalName; if (finalId !== rec.before.candidateId) p.identity = 'manifest';
      p.fileId = stored.id; p.fileName = `${finalId}-merged.pdf`; p.mime = 'application/pdf'; p.sha256 = sha256(built.pdf); p.pages = built.pages; p.state = 'queued'; p.stateAt = now();
      for (const k of ['documentId', 'recognitionCached', 'recognitionKey', 'activity', 'error', 'typed', 'scanOnly', 'originalFileId', 'boundary', 'ledgered', 'fromChat'] as const) delete (p as Partial<Submission>)[k];
      if (via) p.via = via; else delete p.via;
      p.sources = sources; p.mergeId = mergeId;
      // Scanned pages keep their untouched originals through a merge: each merged page points at the scan record of the page it came from.
      const scanPages = order.map((r, i) => { const src = cur.find((s) => s!.id === r.submissionId); const pg = src?.scan?.pages.find((q) => q.n === r.page); return pg ? { ...pg, n: i + 1 } : null; });
      if (scanPages.length && scanPages.every(Boolean)) p.scan = { sessionId: 'attached', savedAt: now(), by: userId, pages: scanPages as NonNullable<typeof p.scan>['pages'] }; else delete p.scan;
      e.submissions = e.submissions.filter((s) => s.id === primaryId || !ids.includes(s.id));
      for (const id of ids) delete e.results[id];
      e.pages = (e.pages ?? []).filter((x) => !ids.includes(x.submissionId));
      // The old marked copies belonged to the old scripts; the merged script gets a new one when it is marked.
      for (const set of e.artifacts) for (const id of ids) { delete set.candidatePdfs?.[id]; delete set.candidatePdfStamps?.[id]; }
      (e.merges ??= []).push(rec); e.resultRevision++;
      audit(e, { type: 'merge', actor: userId, submissionId: primaryId, candidateId: finalId, before: { scripts: rec.before ? [rec.before.candidateId, ...rec.removed.map((s) => s.candidateId)] : [] }, after: { pages: built.pages, mergeId, excluded: rec.excluded.length } });
    });
    return { mergeId, candidateId: finalId, candidateName: finalName ?? null, pages: built.pages, merged: subs.length, excluded: excluded.length, state: 'queued', note: 'The merged script will be read and marked as one. Undo is available until results are released.' };
  }

  async function undoMerge(userId: string, examId: string, mergeId: string) {
    const exam = await load(userId, examId); assertActive(exam);
    const rec = (exam.merges ?? []).find((m) => m.id === mergeId); if (!rec) throw new ExamInputError('UNKNOWN_MERGE', 'No such merge.', 404);
    if (rec.undoneAt) throw new ExamInputError('ALREADY_UNDONE', 'This merge was already undone.', 409);
    const cur = exam.submissions.find((s) => s.id === rec.primaryId);
    if (!cur || cur.mergeId !== rec.id) throw new ExamInputError('CANNOT_UNDO', 'This script was changed after the merge (for example merged again). Undo the later merge first.', 409);
    if (isReleased(exam.results[cur.id])) throw new ExamInputError('CANNOT_UNDO', 'The merged script has released results, so the merge cannot be undone.', 409);
    if (['validating', 'recognizing', 'matching_questions', 'marking', 'verifying', 'generating_artifacts'].includes(cur.state) || mergeBlockers(exam, [cur.id]).length) throw new ExamInputError('CANNOT_UNDO', 'The merged script is being read or marked. Wait for it to finish, then undo.', 409);
    const back = [rec.before, ...rec.removed];
    for (const b of back) if (b.id !== cur.id && exam.submissions.some((s) => s.candidateId.toLowerCase() === b.candidateId.toLowerCase())) throw new ExamInputError('CANNOT_UNDO', `Another script now has the identity ${b.candidateId}. Change one of them first.`, 409);
    await mutate(userId, examId, (e) => {
      const snap = <T,>(x: T): T => JSON.parse(JSON.stringify(x)); const r = e.merges!.find((m) => m.id === mergeId)!;
      const idx = e.submissions.findIndex((s) => s.id === r.primaryId); if (r.discardedResult === undefined && e.results[r.primaryId]) r.discardedResult = snap(e.results[r.primaryId]);
      e.submissions[idx] = snap(r.before); for (const s of r.removed) e.submissions.push(snap(s));
      for (const b of back) delete e.results[b.id]; for (const [id, res] of Object.entries(r.results)) e.results[id] = snap(res);
      e.pages = [...(e.pages ?? []).filter((x) => !back.some((b) => b.id === x.submissionId)), ...snap(r.ledger)];
      for (const set of e.artifacts) for (const b of back) { delete set.candidatePdfs?.[b.id]; delete set.candidatePdfStamps?.[b.id]; }
      r.undoneAt = now(); r.undoneBy = userId; e.resultRevision++;
      audit(e, { type: 'unmerge', actor: userId, submissionId: r.primaryId, candidateId: r.before.candidateId, after: { restored: back.map((b) => b.candidateId), mergeId } });
    });
    return { mergeId, restored: back.map((b) => ({ candidateId: b.candidateId, pages: b.pages })) };
  }

  async function listMerges(userId: string, examId: string) {
    const e = await load(userId, examId);
    return (e.merges ?? []).map((m) => { const p = e.submissions.find((s) => s.id === m.primaryId); return { mergeId: m.id, at: m.at, primary: p?.candidateId ?? m.before.candidateId, scripts: [m.before, ...m.removed].map((s) => ({ candidateId: s.candidateId, pages: s.pages })), pages: m.order.length, excluded: m.excluded.length, undone: !!m.undoneAt, canUndo: !m.undoneAt && p?.mergeId === m.id && !isReleased(e.results[m.primaryId]) }; });
  }

  // ── The one-command workflow ───────────────────────────────────────────────────────────────────────────────────────────────────
  const workflowsRunning = new Set<string>();
  const activeRun = (e: ExamRecord) => e.runs.some((r) => !FINISHED_RUN.includes(r.state));
  const wfLabel = (e: ExamRecord, id: string) => e.submissions.find((s) => s.id === id)?.candidateId ?? id;

  /**
   * Combines the pages of one student that were saved as separate scripts. Two kinds of proof merge them automatically:
   *  1. the printed page numbers ("Page 1 of 3" plus the missing 2 and 3), and
   *  2. the AI reads the scripts and recognises the continuation, AND the question numbers in the writing run on without a gap, in code.
   * Anything weaker is reported as a suggestion with the reasons, never done. Safe to run again.
   */
  async function autoGroup(userId: string, examId: string) {
    const exam = await load(userId, examId); assertActive(exam);
    const proposals = proposeGroups(exam, isPlaceholderSub, (id) => isReleased(exam.results[id]));
    const merged: Array<{ candidateId: string; pages: number; reason: string }> = []; const failed: Array<{ primary: string; members: string[]; error: string }> = [];
    const doMerge = async (primary: string, members: string[], reason: string) => {
      try { const r = await mergeScripts(userId, examId, { primary, scripts: [primary, ...members] }); merged.push({ candidateId: r.candidateId, pages: r.pages, reason }); return true; }
      catch (e) { failed.push({ primary: wfLabel(exam, primary), members: members.map((m) => wfLabel(exam, m)), error: e instanceof Error ? e.message : 'failed' }); return false; }
    };
    for (const g of proposals.filter((x) => x.certainty === 'certain')) await doMerge(g.primary, g.members, g.reason);
    // The AI's reading of the remaining scripts.
    const weak = proposals.filter((x) => x.certainty === 'suggested'); const leftover: typeof weak = [];
    const ai = weak.length ? await aiGroups(userId, examId).catch(() => []) : [];
    const aiKey = (ids: string[]) => ids.join('|');
    const aiFor = new Map(ai.map((g) => [aiKey([g.primaryId, ...g.memberIds]), g] as const));
    for (const g of weak) {
      const hit = ai.find((a) => a.primaryId === g.primary && a.memberIds.every((m) => g.members.includes(m)));
      if (hit && hit.auto && (await load(userId, examId)).submissions.some((s) => s.id === g.primary)) { if (await doMerge(hit.primaryId, hit.memberIds, hit.reason)) continue; }
      leftover.push(hit ? { ...g, reason: `${hit.reason}` } : g);
    }
    void aiFor;
    const fresh = await load(userId, examId);
    const suggested = leftover.filter((g) => fresh.submissions.some((s) => s.id === g.primary)).map((g) => ({ primary: wfLabel(fresh, g.primary), primaryId: g.primary, members: g.members.map((m) => wfLabel(fresh, m)), memberIds: g.members, reason: g.reason }));
    return { merged, suggested, failed };
  }

  /** Asks the AI which unlabelled scripts carry on an earlier one; each answer is then checked against the question numbers in the writing. */
  async function aiGroups(userId: string, examId: string): Promise<Array<{ primaryId: string; memberIds: string[]; confidence: number; auto: boolean; reason: string }>> {
    const exam = await load(userId, examId); const agent = await deps.agent(userId); if (agent.supportsVision === false && !agent.model) return [];
    const cand = exam.submissions.filter((s) => !s.fromChat && s.fileId && !isReleased(exam.results[s.id]) && s.documentId).slice(0, 40);
    if (cand.length < 2 || !cand.some(isPlaceholderSub)) return [];
    const digests: ScriptDigest[] = [];
    for (const s of cand) {
      const doc = await deps.documents.get(userId, s.documentId!).catch(() => null); if (!doc) continue;
      const lines = doc.result.pages.flatMap((p) => p.elements.map((e) => e.text).filter((t): t is string => !!t && t.trim().length > 0));
      digests.push({ id: s.id, label: s.candidateId, pages: s.pages, placeholder: isPlaceholderSub(s), labels: labelsIn(lines), head: lines.slice(0, 4).join(' / ').slice(0, 320), tail: lines.slice(-3).join(' / ').slice(-240) });
    }
    if (digests.length < 2) return [];
    const byLabel = new Map(digests.map((d) => [d.label.toLowerCase(), d]));
    const prompt = digests.map((d) => `SCRIPT ${d.label}${d.placeholder ? ' (no name or number found on it)' : ' (has its own identity)'}: ${d.pages} page(s); question numbers seen: ${d.labels.join(', ') || 'none'}\n  starts: ${d.head || '(nothing readable)'}\n  ends: ${d.tail || '(nothing readable)'}`).join('\n\n');
    const res = await generateStructured<{ groups: Array<{ scripts: string[]; confidence: number; evidence: string }> }>(agent.adapter, { model: agent.model, system: AI_GROUP_SYSTEM, schema: AI_GROUP_SCHEMA as never, prompt, maxTokens: 1500 });
    await charge(userId, examId, null, { model: agent.model, input: res.usage.input, output: res.usage.output, what: 'read' }).catch(() => undefined);
    const out: Array<{ primaryId: string; memberIds: string[]; confidence: number; auto: boolean; reason: string }> = [];
    const taken = new Set<string>();
    for (const g of res.data.groups) {
      const ds = g.scripts.map((l) => byLabel.get(String(l).toLowerCase())); if (ds.some((d) => !d) || new Set(g.scripts).size !== g.scripts.length) continue;
      const list = ds as ScriptDigest[]; if (list.some((d) => taken.has(d.id))) continue;
      const [primary, ...members] = list; const check = continuityOk(primary, members); const real = list.filter((d) => !d.placeholder);
      // Two different identities are never one student, whatever the AI says.
      if (real.length > 1) continue;
      const confident = g.confidence >= 0.85;
      for (const d of list) taken.add(d.id);
      out.push({ primaryId: primary.id, memberIds: members.map((m) => m.id), confidence: g.confidence, auto: confident && check.ok && !members.some((m) => !m.placeholder), reason: `${g.evidence.trim().slice(0, 300)} (AI confidence ${Math.round(g.confidence * 100)}%; ${check.ok ? 'checked: ' : 'not confirmed: '}${check.why})` });
    }
    return out;
  }

  /** What is done, what is in progress and what needs the lecturer, from the stored data. Registration numbers (or the identity on the paper) only. */
  async function workflowReport(userId: string, examId: string) {
    const exam = await load(userId, examId); const sv = confirmedScheme(exam); const p = await processing(userId, examId);
    const latest = exam.artifacts.find((a) => a.status === 'ready'); const exceptions: WorkflowException[] = [];
    if (!sv?.scheme) exceptions.push({ candidateId: null, type: 'no_scheme', detail: 'There is no confirmed marking scheme yet.', action: 'Give or confirm the marking scheme; marking starts by itself after that.' });
    const running = activeRun(exam);
    for (const sc of p.scripts) {
      const sub = exam.submissions.find((s) => s.id === sc.submissionId)!;
      if (sc.phase === 'failed') exceptions.push({ candidateId: sc.candidateId, type: 'failed', detail: sc.error ?? 'Processing failed.', action: 'Resume processing; if it fails again the paper may be unreadable or damaged.' });
      else if (sc.phase === 'waiting' && !exam.results[sc.submissionId] && !running && !!sv?.scheme && !sub.fromChat && sub.via !== 'ai_app') exceptions.push({ candidateId: sc.candidateId, type: 'not_marked', detail: 'Not marked yet.', action: 'Mark all students again, or resume processing.' });
      const said = sub.testName?.course; const mine = courseCodeOf(exam.course) ?? courseCodeOf(exam.title);
      if (said && mine && said !== mine) exceptions.push({ candidateId: sc.candidateId, type: 'different_test', detail: `This paper says ${said}${sub.testName?.title ? ` (${sub.testName.title})` : ''}, but this examination is ${mine}. It may belong to another examination.`, action: 'Check the paper. If it is in the wrong examination, upload it to the right one.' });
      if (!sub.fromChat && isPlaceholderSub(sub)) exceptions.push({ candidateId: sc.candidateId, type: 'unidentified', detail: 'No registration number or name could be read on this paper, so it has a made-up label.', action: 'Tell Makdive who this is (or merge it into the student it belongs to).' });
      if (sc.states?.unable) exceptions.push({ candidateId: sc.candidateId, type: 'unable_to_assess', detail: `Question${sc.states.unableQuestions.length === 1 ? '' : 's'} ${sc.states.unableQuestions.join(', ')} could not be assessed (unclear or too little evidence), so no marks were given.`, action: 'Read the answer on the scan and set the mark yourself.' });
      const bad = sc.check.issues.filter((i) => i.severity !== 'info'); if (sc.phase === 'done' && bad.length) { const miss = bad.find((i) => i.code === 'missing_page'); exceptions.push({ candidateId: sc.candidateId, type: miss ? 'missing_page' : 'needs_review', detail: bad.slice(0, 2).map((i) => i.detail).join(' '), action: miss ? 'Find the missing page and add it (or merge it in).' : 'Check the flagged pages or answers.' }); }
    }
    const g = await Promise.resolve(proposeGroups(exam, isPlaceholderSub, (id) => isReleased(exam.results[id]))).then((x) => x.filter((y) => y.certainty === 'suggested'));
    for (const s of g) exceptions.push({ candidateId: wfLabel(exam, s.primary), type: 'possible_continuation', detail: exam.workflow?.suggestions?.find((x) => x.primaryId === s.primary && s.members.some((m) => x.memberIds.includes(m)))?.reason ?? s.reason, action: 'Merge them if they are the same student (Merge Scripts), otherwise leave them.', members: s.members.map((m) => wfLabel(exam, m)) });
    const { summaries } = currentSummaries(exam);
    const students = summaries.map((s) => ({ candidateId: s.candidateId, pages: exam.submissions.find((x) => x.id === s.submissionId)?.pages ?? 0, total: s.total, maxTotal: s.maxTotal, percent: s.percent, passed: s.passed, complete: s.complete, markedPaper: !!latest?.candidatePdfs?.[s.submissionId], needsLook: s.openFlags > 0, states: p.scripts.find((x) => x.submissionId === s.submissionId)?.states ?? null, quality: p.scripts.find((x) => x.submissionId === s.submissionId)?.quality ? { overall: p.scripts.find((x) => x.submissionId === s.submissionId)!.quality!.overall, lowest: p.scripts.find((x) => x.submissionId === s.submissionId)!.quality!.lowest } : null }));
    const stages = stagesOf(exam, isPlaceholderSub, exceptions.length);
    const pendingWork = exam.submissions.some((s) => !s.fromChat && s.via !== 'ai_app' && !exam.results[s.id] && s.state !== 'failed') || running || stages.marking > 0;
    const busy = workflowsRunning.has(`${userId}:${examId}`);
    const exporting = stages.marksSaved > 0 && stages.annotated < stages.marksSaved && !!sv?.scheme && !exam.archivedAt;
    const done = !busy && !pendingWork && !exporting;
    return { exam: { examId: exam.id, title: exam.title, course: exam.course ?? null }, state: busy ? (exam.workflow?.state ?? 'reading') : done ? 'done' : pendingWork ? 'marking' : exporting ? 'drawing marked papers' : 'idle', done, engine: exam.workflow?.engine ?? null,
      stages, students, exceptions, merged: exam.workflow?.merged ?? [], startedAt: exam.workflow?.startedAt ?? null, error: exam.workflow?.error ?? null,
      agreement: (() => { let kept = 0, changed = 0, delta = 0; for (const r of Object.values(exam.results)) for (const q of r.questions) { if (q.override && q.ai && q.ai.awardedMarks !== null && q.override.marks !== q.ai.awardedMarks) { changed++; delta += Math.abs(q.override.marks - q.ai.awardedMarks); } else if (q.confirmed && !q.override) kept++; } const decided = kept + changed; return decided ? { decided, kept, changed, keptPercent: Math.round((100 * kept) / decided), meanChange: changed ? Math.round((delta / changed) * 100) / 100 : 0, note: 'Only the marks you have decided on. This is how often you agreed with the AI, not proof either was right.' } : null; })(),
      summary: { students: students.length, completed: students.filter((s) => s.complete).length, averagePercent: students.length ? Math.round((students.reduce((a, s) => a + s.percent, 0) / students.length) * 10) / 10 : null, passRate: (() => { const j = students.filter((s) => s.passed !== null); return j.length ? Math.round((100 * j.filter((s) => s.passed).length) / j.length) : null; })(), exceptions: exceptions.length } };
  }

  /**
   * "Mark all students": one call does the whole job in the background and is safe to call again. It makes the page ledger, reads every script, combines the
   * pages that the paper itself proves belong together, marks every unmarked script with the confirmed scheme, and the pipeline then draws the marked papers and
   * files everything in the student records. It never approves or releases anything, and it stops for the lecturer only on a real question.
   */
  async function markAll(userId: string, examId: string, opts: { engine?: 'makdive' | 'chat' } = {}) {
    const exam = await load(userId, examId); assertActive(exam); const key = `${userId}:${examId}`; const engine = opts.engine ?? 'makdive';
    if (!confirmedScheme(exam)?.scheme) return { started: false, reason: 'no_scheme', report: await workflowReport(userId, examId) };
    if (workflowsRunning.has(key)) return { started: false, alreadyRunning: true, report: await workflowReport(userId, examId) };
    workflowsRunning.add(key);
    const setWf = (fn: (w: NonNullable<ExamRecord['workflow']>) => void) => mutate(userId, examId, (e) => { if (e.workflow) fn(e.workflow); }).catch(() => undefined);
    await mutate(userId, examId, (e) => { e.workflow = { state: 'reading', engine, startedAt: now(), merged: [] }; });
    void (async () => {
      try {
        await ensureLedger(userId, examId);
        const readAll = async () => {
          const cur = await load(userId, examId); const todo = cur.submissions.filter((s) => !s.fromChat && s.fileId && !s.documentId).map((s) => s.id);
          for (let i = 0; i < todo.length; i += 3) await Promise.all(todo.slice(i, i + 3).map((id) => readScript(userId, examId, id).catch(() => null)));
        };
        await readAll();
        await setWf((w) => { w.state = 'grouping'; });
        const g = await autoGroup(userId, examId);
        await setWf((w) => { w.suggestions = g.suggested.map((x) => ({ primaryId: x.primaryId, memberIds: x.memberIds, reason: x.reason })); if (g.merged.length) w.merged = g.merged; });
        if (g.merged.length) await readAll();
        if (engine === 'makdive') {
          await setWf((w) => { w.state = 'marking'; });
          const cur = await load(userId, examId);
          const ids = cur.submissions.filter((s) => !s.fromChat && s.fileId && !cur.results[s.id] && !['validating', 'recognizing', 'matching_questions', 'marking', 'verifying', 'generating_artifacts'].includes(s.state)).map((s) => s.id);
          // Papers that came from a chat are marked by Makdive too when asked for: the lecturer said "mark all students".
          if (ids.length) await mutate(userId, examId, (e) => { for (const s of e.submissions) if (ids.includes(s.id) && s.via === 'ai_app') delete s.via; });
          if (ids.length && !activeRun(await load(userId, examId))) await startMarking(userId, examId, { submissionIds: ids });
        }
        await setWf((w) => { w.state = engine === 'makdive' ? 'marking' : 'done'; if (engine !== 'makdive') w.finishedAt = now(); });
      } catch (e) {
        await setWf((w) => { w.state = 'failed'; w.error = e instanceof Error ? e.message.slice(0, 300) : 'The workflow stopped.'; w.finishedAt = now(); });
      } finally { workflowsRunning.delete(key); }
    })();
    return { started: true, report: await workflowReport(userId, examId) };
  }

  async function archiveExam(userId: string, examId: string) {
    const exam = await load(userId, examId); if (exam.archivedAt) return archiveSummary(exam);
    if (exam.runs.some((r) => !['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(r.state))) throw new ExamInputError('MARKING_IN_PROGRESS', 'Marking is still running. Archive it when it finishes.', 409);
    await deps.beforeArchive?.(userId, examId);
    const done = await mutate(userId, examId, (e) => { e.archivedAt = now(); e.expiresAt = new Date(Date.now() + ARCHIVE_RETENTION_MS).toISOString(); audit(e, { type: 'archive', actor: userId }); });
    return archiveSummary(done);
  }
  async function restoreExam(userId: string, examId: string) {
    const exam = await load(userId, examId); if (!exam.archivedAt) return { examId, restored: false };
    await mutate(userId, examId, (e) => { delete e.archivedAt; e.expiresAt = new Date(Date.now() + RETENTION_MS).toISOString(); audit(e, { type: 'restore', actor: userId }); });
    return { examId, restored: true };
  }
  function archiveSummary(e: ExamRecord) {
    const { list } = summaries(e); const marked = list.filter((s) => s.complete); const avg = marked.length ? Math.round((marked.reduce((a, s) => a + s.percent, 0) / marked.length) * 10) / 10 : null;
    return { examId: e.id, title: e.title, course: e.course ?? null, archivedAt: e.archivedAt ?? null, keptUntil: e.archivedAt ? e.expiresAt : null, students: e.submissions.length, marked: marked.length,
      released: Object.values(e.results).filter((r) => isReleased(r)).length, averagePercent: avg, passRate: marked.length ? Math.round((100 * marked.filter((s) => s.passed).length) / marked.length) : null };
  }
  async function listArchived(userId: string) {
    const exams = (await deps.store.list(userId, 500)).filter((e) => e.archivedAt).sort((a, b) => String(b.archivedAt).localeCompare(String(a.archivedAt)));
    return exams.map(archiveSummary);
  }

  async function listExams(userId: string) {
    const exams = (await deps.store.list(userId, 50)).filter((e) => !e.archivedAt);
    return exams.map((e) => {
      const results = Object.values(e.results);
      return {
        examId: e.id, title: e.title, updatedAt: e.updatedAt, candidates: e.submissions.length, marked: results.length,
        released: results.filter((r) => isReleased(r)).length, externalAi: !!e.externalAi?.enabled,
        needsReview: results.filter((r) => !isReleased(r) && r.questions.some((q) => openFlags(q).length || (q.ai?.confidence?.level === 'low'))).length,
      };
    });
  }

  function reviewList(e: ExamRecord) {
    const { summaries: list } = currentSummaries(e);
    return list.map((s) => {
      const r = e.results[s.submissionId];
      return {
        submissionId: s.submissionId, candidateId: s.candidateId, candidateName: s.candidateName, total: s.total, maxTotal: s.maxTotal, percent: s.percent, status: s.status, complete: s.complete,
        openFlags: s.questions.reduce((a, q) => a + q.flags.length, 0),
        lowConfidence: r.questions.filter((q) => q.ai?.confidence?.level === 'low').length,
        released: isReleased(r), releasedAt: isReleased(r) ? r.released!.at : null, changedSinceRelease: !!r.released && !isReleased(r),
      };
    });
  }

  /** Everything the review screen needs for one candidate: pages, where each red item goes, and the saved record. */
  async function reviewCandidate(userId: string, examId: string, ref: string) {
    const exam = await load(userId, examId);
    const sub = findSub(exam, ref);
    const res = sub ? exam.results[sub.id] : undefined;
    if (!sub || !res) throw new ExamInputError('UNKNOWN_CANDIDATE', `No marked script for "${ref}".`, 404);
    if (sub.fromChat) throw new ExamInputError('MARKED_IN_CHAT', 'This script was marked in Claude or ChatGPT from photos taken there. Its marks and notes are in the results; no scanned pages are stored here.', 409);
    const scheme = schemeOf(exam, res.schemeVersion)!;
    const summary = summarizeCandidate(res, sub, scheme, exam.passPercent);
    const doc = await docFor(userId, examId, sub).catch(() => null);
    if (!doc) throw new ExamInputError('DOCUMENT_UNAVAILABLE', 'Makdive could not read this script again just now. The original paper is safely stored: try again in a moment.', 503);
    const layout = computeLayout(doc.result, res, summary);
    const view = await candidateView(userId, examId, sub.id);
    return {
      exam: { examId: exam.id, title: exam.title, resultRevision: exam.resultRevision, allowHalfMarks: scheme.allowHalfMarks },
      candidate: { submissionId: sub.id, candidateId: sub.candidateId, candidateName: sub.candidateName ?? null, fileName: sub.fileName },
      summary, layout, released: isReleased(res), releasedAt: isReleased(res) ? res.released!.at : null, changedSinceRelease: !!res.released && !isReleased(res),
      questions: view.result!.questions, markedPdf: view.markedPdf,
      evidence: doc.result.pages.flatMap(p => p.elements.map(el => ({
        id: el.id, page: p.page, text: finalText(el, doc.corrections), handwritten: el.handwritten,
        needsReview: el.needsReview && !doc.corrections.some(c => c.elementId === el.id),
        signals: doc.corrections.some(c => c.elementId === el.id) ? ['Reading corrected by the teacher.'] : el.signals.map(s => s.detail),
        questionIds: res.questions.filter(q => q.mappedElementIds.includes(el.id) || q.ai?.evidenceElementIds.includes(el.id)).map(q => q.questionId),
        cropUrl: `/api/exams/${exam.id}/submissions/${sub.id}/evidence/${encodeURIComponent(el.id)}`,
      }))),
      candidates: reviewList(exam),
    };
  }

  const pageCache = new Map<string, Buffer>();
  /** The candidate's page as displayed (JPEG), for the review screen. The original file is only read. */
  async function pageImage(userId: string, examId: string, ref: string, page: number): Promise<Buffer> {
    const exam = await load(userId, examId);
    const sub = findSub(exam, ref);
    if (!sub) throw new ExamInputError('UNKNOWN_CANDIDATE', `No candidate "${ref}".`, 404);
    const key = `${sub.fileId}:${page}`;
    const hit = pageCache.get(key);
    if (hit) return hit;
    const original = (await deps.fileStore.read(sub.fileId, userId)).data;
    const { pages } = await loadPages(original, sub.fileName, { maxPages: deps.maxPages ?? 50, pdfScale: 3 });
    const src = pages.find((p) => p.page === page);
    if (!src) throw new ExamInputError('UNKNOWN_PAGE', `Page ${page} does not exist.`, 404);
    const jpg = await sharp(src.image, { limitInputPixels: 80_000_000 }).rotate().flatten({ background: '#ffffff' }).resize({ width: 2200, withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer();
    pageCache.set(key, jpg);
    if (pageCache.size > 60) pageCache.delete(pageCache.keys().next().value!);
    return jpg;
  }

  /** A source close-up in original displayed-page coordinates, never an AI-generated reconstruction. */
  async function evidenceCrop(userId: string, examId: string, ref: string, elementId: string) {
    const exam = await load(userId, examId);
    const sub = findSub(exam, ref);
    const doc = sub?.documentId ? await deps.documents.get(userId, sub.documentId) : null;
    const page = doc?.result.pages.find(p => p.elements.some(e => e.id === elementId));
    const el = page?.elements.find(e => e.id === elementId);
    if (!sub || !page || !el) throw new ExamInputError('UNKNOWN_ELEMENT', 'No source region for this answer.', 404);
    const jpg = await pageImage(userId, examId, sub.id, page.page);
    const meta = await sharp(jpg).metadata();
    const points = [
      processedToViewed(el.region.x0, el.region.y0, page), processedToViewed(el.region.x1, el.region.y0, page),
      processedToViewed(el.region.x0, el.region.y1, page), processedToViewed(el.region.x1, el.region.y1, page),
    ];
    const width = meta.width!, height = meta.height!;
    const left = Math.max(0, Math.floor(Math.min(...points.map(p => p.fx)) * width) - 16);
    const top = Math.max(0, Math.floor(Math.min(...points.map(p => p.fy)) * height) - 16);
    const right = Math.min(width, Math.ceil(Math.max(...points.map(p => p.fx)) * width) + 16);
    const bottom = Math.min(height, Math.ceil(Math.max(...points.map(p => p.fy)) * height) + 16);
    if (right <= left || bottom <= top) throw new ExamInputError('INVALID_REGION', 'The answer location is uncertain. Review the full page.', 422);
    return sharp(jpg).extract({ left, top, width: right - left, height: bottom - top }).jpeg({ quality: 95 }).toBuffer();
  }

  async function markingImages(userId: string, examId: string, submissionId: string, match: ReturnType<typeof matchAnswers>, questionIds: string[]) {
    const ids = [...new Set(questionIds.flatMap(id => match.questions[id]?.elementIds ?? []))];
    const pages = [...new Set(match.elements.filter(e => ids.includes(e.id)).map(e => e.page))].slice(0, 2);
    const images: string[] = [];
    for (const page of pages) images.push(`data:image/jpeg;base64,${(await pageImage(userId, examId, submissionId, page)).toString('base64')}`);
    for (const id of ids.slice(0, 3)) {
      try { images.push(`data:image/jpeg;base64,${(await evidenceCrop(userId, examId, submissionId, id)).toString('base64')}`); }
      catch { /* An invalid crop is not evidence; full source pages remain available. */ }
    }
    return images;
  }

  /** Stop active runs and retain validated partial results. Retry starts a new run. */
  async function stopMarking(userId: string, examId: string) {
    const exam = await load(userId, examId);
    const active = exam.runs.filter(r => !['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(r.state));
    for (const run of active) for (const id of run.jobIds) await queueFor(run).cancel(id, userId);
    await mutate(userId, examId, e => {
      for (const run of e.runs.filter(r => active.some(a => a.id === r.id))) { run.state = 'failed'; run.error = STOPPED; run.finishedAt = now(); }
      for (const sub of e.submissions.filter(s => active.some(r => r.submissionIds.includes(s.id)))) {
        if (!['completed', 'completed_with_warnings'].includes(sub.state)) { sub.state = 'failed'; sub.stateAt = now(); sub.error = { code: 'STOPPED', message: 'Stopped. Saved marks are retained; retry to finish this paper.' }; }
      }
    });
    return { stopped: active.length };
  }

  /** Moves or hides one red item (or resets it to the automatic place). Any change makes the PDF a draft again. */
  async function setLayout(userId: string, examId: string, ref: string, itemId: string, input: { page?: number; fx?: number; fy?: number; hidden?: boolean; reset?: boolean }) {
    const exam = await load(userId, examId);
    const sub = findSub(exam, ref);
    const res = sub ? exam.results[sub.id] : undefined;
    if (!sub || !res) throw new ExamInputError('UNKNOWN_CANDIDATE', `No marked script for "${ref}".`, 404);
    const valid = itemId === 'total' || res.questions.some((q) => itemId === `${q.questionId}:mark` || itemId === `${q.questionId}:correction`
      || q.ai?.criterionResults.some(c => itemId === `${q.questionId}:criterion:${c.criterionId}` || itemId === `${q.questionId}:note:${c.criterionId}` || itemId.startsWith(`${q.questionId}:pen:${c.criterionId}:`)));
    if (!valid) throw new ExamInputError('UNKNOWN_ITEM', `No item "${itemId}" on this script.`, 404);
    if (!input.reset && !input.hidden && (input.page === undefined || input.fx === undefined || input.fy === undefined)) throw new ExamInputError('INVALID_REQUEST', 'Give page, fx and fy, or hidden, or reset.', 400);
    if (input.page !== undefined && (input.page < 1 || input.page > sub.pages)) throw new ExamInputError('UNKNOWN_PAGE', `Page ${input.page} does not exist.`, 404);
    return mutate(userId, examId, (e) => {
      const r = e.results[sub.id];
      const before = r.layout?.[itemId] ?? null;
      r.layout = { ...(r.layout ?? {}) };
      if (input.reset) delete r.layout[itemId];
      else {
        const prev = r.layout[itemId];
        const o: LayoutOverride = input.hidden
          ? { page: prev?.page ?? 1, fx: prev?.fx ?? 0, fy: prev?.fy ?? 0, hidden: true, by: userId, at: now() }
          : { page: input.page!, fx: Math.min(1, Math.max(0, input.fx!)), fy: Math.min(1, Math.max(0, input.fy!)), by: userId, at: now() };
        r.layout[itemId] = o;
      }
      r.updatedAt = now();
      e.resultRevision++;
      audit(e, { actor: userId, type: 'layout', submissionId: sub.id, candidateId: sub.candidateId, before, after: r.layout[itemId] ?? 'automatic', reason: itemId });
    });
  }

  /**
   * The teacher's own pen marks on a page: tick, cross, circle, box, highlight, underline or a short note. They are
   * kept through re-marking and drawn on the marked PDF; any change makes the PDF a draft again.
   */
  async function addPen(userId: string, examId: string, ref: string, input: { page: number; kind: PenKind; x0: number; y0: number; x1?: number; y1?: number; text?: string }) {
    const exam = await load(userId, examId);
    const sub = findSub(exam, ref);
    if (!sub || !exam.results[sub.id]) throw new ExamInputError('UNKNOWN_CANDIDATE', `No marked script for "${ref}".`, 404);
    if (input.page < 1 || input.page > sub.pages) throw new ExamInputError('UNKNOWN_PAGE', `Page ${input.page} does not exist.`, 404);
    const text = typeof input.text === 'string' ? input.text.trim().replace(/\s+/g, ' ').slice(0, 80) : '';
    if (input.kind === 'note' && !text) throw new ExamInputError('INVALID_REQUEST', 'Write the note text.', 400);
    const c = (v: number | undefined, d: number) => Math.min(1, Math.max(0, v ?? d));
    const mark: PenMark = { id: randomUUID().slice(0, 8), page: input.page, kind: input.kind, x0: c(input.x0, 0), y0: c(input.y0, 0), x1: c(input.x1, input.x0), y1: c(input.y1, input.y0), ...(text ? { text } : {}), by: userId, at: now() };
    return mutate(userId, examId, (e) => {
      const r = e.results[sub.id];
      if ((r.pen ?? []).length >= 300) throw new ExamInputError('TOO_MANY_MARKS', 'This script already has 300 pen marks.', 409);
      r.pen = [...(r.pen ?? []), mark];
      r.updatedAt = now();
      e.resultRevision++;
      audit(e, { actor: userId, type: 'layout', submissionId: sub.id, candidateId: sub.candidateId, before: null, after: mark, reason: `pen:${mark.id}` });
    });
  }

  async function removePen(userId: string, examId: string, ref: string, penId: string) {
    const exam = await load(userId, examId);
    const sub = findSub(exam, ref);
    if (!sub || !exam.results[sub.id]?.pen?.some((m) => m.id === penId)) throw new ExamInputError('UNKNOWN_ITEM', `No pen mark "${penId}" on this script.`, 404);
    return mutate(userId, examId, (e) => {
      const r = e.results[sub.id];
      const before = r.pen?.find((m) => m.id === penId) ?? null;
      r.pen = (r.pen ?? []).filter((m) => m.id !== penId);
      r.updatedAt = now();
      e.resultRevision++;
      audit(e, { actor: userId, type: 'layout', submissionId: sub.id, candidateId: sub.candidateId, before, after: 'removed', reason: `pen:${penId}` });
    });
  }

  /**
   * Releases marked PDFs. A candidate is released only when every question has a mark; releasing confirms the
   * marks as the teacher's. The release stays valid until marks or layout change.
   */
  async function release(userId: string, examId: string, refs: string[] | 'all') {
    const exam = await load(userId, examId); assertActive(exam);
    const subs = refs === 'all' ? exam.submissions.filter((s) => exam.results[s.id]) : refs.map((r) => findSub(exam, r)).filter((s): s is Submission => !!s);
    const released: string[] = [];
    const skipped: Array<{ candidateId: string; reason: string }> = [];
    for (const s of subs) {
      const r = exam.results[s.id];
      if (!r) { skipped.push({ candidateId: s.candidateId, reason: 'not marked yet' }); continue; }
      const unmarked = r.questions.filter((q) => effectiveMarks(q) === null).map((q) => q.number);
      if (unmarked.length) { skipped.push({ candidateId: s.candidateId, reason: `question ${unmarked.join(', ')} has no mark` }); continue; }
      if (isReleased(r)) { released.push(s.candidateId); continue; }
      released.push(s.candidateId);
    }
    const ids = new Set(subs.filter((s) => released.includes(s.candidateId)).map((s) => s.id));
    const updated = await mutate(userId, examId, (e) => {
      for (const id of ids) {
        const r = e.results[id];
        if (isReleased(r)) continue;
        e.resultRevision++;
        const at = now();
        for (const q of r.questions) if (!q.confirmed) { q.confirmed = { by: userId, at }; q.history.push({ revision: e.resultRevision, at, actor: userId, kind: 'confirm', before: effectiveMarks(q), after: effectiveMarks(q), reason: 'Confirmed on release' }); }
        r.updatedAt = at;
        r.released = { at, by: userId, resultUpdatedAt: at };
        const sub = e.submissions.find((x) => x.id === id)!;
        audit(e, { actor: userId, type: 'release', submissionId: id, candidateId: sub.candidateId });
      }
    });
    return { exam: updated, released, skipped };
  }

  function progress(e: ExamRecord) {
    const run = e.runs[e.runs.length - 1] ?? null;
    const subs = run ? e.submissions.filter((s) => run.submissionIds.includes(s.id)) : e.submissions;
    const counts: Partial<Record<CandidateState, number>> = {};
    for (const s of subs) counts[s.state] = (counts[s.state] ?? 0) + 1;
    const scheme = run ? schemeOf(e, run.schemeVersion) : confirmedScheme(e)?.scheme;
    const totalQuestions = subs.length * (scheme?.questions.length ?? 0);
    const savedQuestions = subs.reduce((n, s) => n + ((!run || e.results[s.id]?.runId === run.id) && e.results[s.id]?.schemeVersion === (run?.schemeVersion ?? confirmedScheme(e)?.version)
      ? e.results[s.id].questions.filter(q => q.ai).length : 0), 0);
    const finished = subs.filter(s => ['completed', 'completed_with_warnings'].includes(s.state)).length;
    const failed = subs.filter(s => s.state === 'failed').length;
    const active = subs.filter(s => !['queued', 'completed', 'completed_with_warnings', 'failed'].includes(s.state)).map(s => ({
      submissionId: s.id, name: s.candidateName || s.candidateId, stage: s.state,
      question: scheme?.questions.find(q => q.id === s.activity?.questionId)?.number ?? null,
      since: s.activity?.at ?? s.stateAt,
    }));
    const work = { totalQuestions, savedQuestions, finished, failed, total: subs.length, active,
      percent: totalQuestions ? Math.min(100, Math.floor(savedQuestions / totalQuestions * 100)) : 0 };
    return { work, run: run ? { id: run.id, state: run.state, schemeVersion: run.schemeVersion, startedAt: run.startedAt ?? null, finishedAt: run.finishedAt ?? null, error: run.error ?? null } : null, counts, candidates: subs.map((s) => ({ submissionId: s.id, candidateId: s.candidateId, state: s.state, stateAt: s.stateAt, error: s.error ?? null })) };
  }

  // ── Live events, cancellation and preferences ──────────────────────────
  /** Events after a sequence number (replay for a viewer that connects or reconnects). */
  async function eventsSince(userId: string, examId: string, after = 0) {
    const e = await load(userId, examId);
    const events = (e.events ?? []).filter((ev) => ev.seq > after);
    const first = e.events?.[0]?.seq ?? 1;
    // When older events were trimmed the viewer missed some: it should refresh the full state.
    return { events, lastSeq: e.eventSeq ?? 0, gap: after > 0 && after < first - 1 };
  }

  /** Stops the active run. Finished scripts keep their marks; unfinished ones go back to the queue. */
  async function cancelRun(userId: string, examId: string) {
    const exam = await load(userId, examId);
    const run = [...exam.runs].reverse().find((r) => !['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(r.state));
    if (!run) throw new ExamInputError('NO_ACTIVE_RUN', 'There is no marking in progress to cancel.', 409);
    for (const id of run.jobIds) await queueFor(run).cancel(id, userId).catch(() => null);
    const e = await mutate(userId, examId, (x) => {
      const r = x.runs.find((y) => y.id === run.id)!;
      r.state = 'cancelled';
      r.finishedAt = now();
      for (const s of x.submissions) if (r.submissionIds.includes(s.id) && !['completed', 'completed_with_warnings', 'failed'].includes(s.state)) { s.state = 'queued'; s.stateAt = now(); }
      const p = runProgress(x, r.id);
      emit(x, { runId: r.id, type: 'job_cancelled', progress: p, message: `Marking cancelled. ${p.done} of ${p.total} scripts were finished and keep their marks; the rest are waiting. Say "mark" to continue.`, data: { done: p.done, total: p.total } });
    });
    return { runId: run.id, state: 'cancelled' as const, done: runProgress(e, run.id).done };
  }

  async function setPreferences(userId: string, examId: string, patch: Partial<Omit<MarkingPreferences, 'updatedAt'>>) {
    const clean: Partial<MarkingPreferences> = {};
    if (patch.credit === 'partial' || patch.credit === 'strict') clean.credit = patch.credit;
    if (typeof patch.corrections === 'boolean') clean.corrections = patch.corrections;
    if (patch.feedback === 'brief' || patch.feedback === 'detailed') clean.feedback = patch.feedback;
    if (typeof patch.learn === 'boolean') clean.learn = patch.learn;
    if (patch.verification === 'standard' || patch.verification === 'thorough') clean.verification = patch.verification;
    if (typeof patch.instructions === 'string') clean.instructions = patch.instructions.replace(/\s+\n/g, '\n').trim().slice(0, 2000);
    if (typeof patch.overnight === 'boolean') {
      if (patch.overnight && !deps.overnightQueue) throw new ExamInputError('OVERNIGHT_UNAVAILABLE', 'Overnight marking is not available right now.', 503);
      clean.overnight = patch.overnight;
    }
    if (!Object.keys(clean).length) throw new ExamInputError('INVALID_PREFERENCES', 'Choose credit (partial or strict), corrections (true or false), feedback (brief or detailed) or marking instructions.');
    const e = await mutate(userId, examId, (x) => { x.preferences = { ...(x.preferences ?? DEFAULT_PREFERENCES), ...clean, updatedAt: now() }; });
    return e.preferences!;
  }

  return {
    processing, resumeProcessing, ensureLedger, readScript, archiveExam, restoreExam, listArchived, archiveSummary,
    /** Whether overnight (half-price batch) marking can be chosen. */
    overnightAvailable: () => !!deps.overnightQueue,
    eventsSince, subscribe, cancelRun, setPreferences,
    createExam, load, mutate, stopMarking, setSchemeJson, confirmScheme, editSchemeQuestion, submitSchemeDocuments, addSubmissions, startMarking,
    summaries, overrideMark, confirmResults, correctTranscription, remarkQuestions, requestRemark, generateArtifacts, requestExport, artifacts, artifactRefs, candidateView, progress,
    latestScheme, confirmedScheme, findSub, findQuestion,
    chatPlan, readFromRows, reEnhancePage, pageLines, submitPageReading, commonMistakesOf, consistencyOf, setNotifications, examDetails, updateExam, validateSchemeOf, scriptDetails, detectDuplicates, reorderScriptPages, documentLinks, enhancedPage, checkScript, approvalHistory, auditReport, processingErrors, recordIntegrity, cancelMarking, explainAnnotations, detectRegions, placeAnnotations, previewAnnotatedPage, recordHumanMarks, accuracy, accuracyAcrossExams, correctionMemory, forgetCorrections, previewMerge, mergeScripts, undoMerge, listMerges, autoGroup, workflowReport, markAll,
    listExams, reviewList, reviewCandidate, pageImage, evidenceCrop, setLayout, addPen, removePen, release, draftScheme,
  };
}

export type ExamService = ReturnType<typeof createExamService>;
