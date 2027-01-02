import type { OwnedRecord } from '../storage/ownedRecordStore.js';
import type { MarkingScheme } from './scheme.js';

/**
 * Persisted examination records. One JSON record per exam (owner-scoped) holds the versioned marking
 * scheme, candidate submissions, marking runs, the current results, the audit trail and artifact metadata.
 */

export type CandidateState =
  | 'queued' | 'validating' | 'recognizing' | 'matching_questions' | 'marking' | 'verifying'
  | 'generating_artifacts' | 'completed' | 'completed_with_warnings' | 'failed';

export type BatchState = CandidateState | 'cancelled';

export type ResultStatus = 'provisional' | 'needs_review' | 'user_corrected' | 'user_confirmed';

export type ReviewFlagCode =
  | 'unreadable_handwriting' | 'uncertain_reading' | 'recognition_disagreement' | 'mapping_uncertain'
  | 'unsupported_justification' | 'marks_inconsistent' | 'missing_evidence' | 'transcription_affects_mark'
  | 'rubric_ambiguity' | 'no_answer_found' | 'multiple_attempts' | 'scheme_changed' | 'marking_failed' | 'second_opinion_differs' | 'unable_to_assess';

export interface ReviewFlag { code: ReviewFlagCode; severity: 'medium' | 'high'; detail: string }

export interface SchemeVersion {
  version: number;
  status: 'needs_confirmation' | 'confirmed' | 'invalid';
  scheme: MarkingScheme | null;
  errors: string[];
  warnings: string[];
  source: { kind: 'json' | 'text' | 'document' | 'edit'; fileIds: string[]; note?: string };
  createdAt: string;
  createdBy: string;
  confirmedAt?: string;
  confirmedBy?: string;
  /** Questions whose definition differs from the previous version (affected results). */
  changedQuestionIds?: string[];
}

/** One original file that went into a merged script. The file itself stays in storage unchanged. */
export interface SubmissionSource {
  submissionId: string; candidateId: string; candidateName?: string; fileId: string; originalFileId?: string; fileName: string; mime: string; sha256: string; pages: number; uploadedAt: string;
  /** Which pages of the merged script came from this file (1-based, in the merged script). */
  mergedPages: number[];
}

/**
 * A merge of several scripts into one student's script. Everything needed to undo it is kept here: the scripts as they were, their marks and their
 * page ledger. Nothing is deleted by a merge.
 */
export interface MergeRecord {
  id: string; at: string; by: string; primaryId: string; mergedFileId: string;
  /** Final page order: where each page of the merged script came from. */
  order: Array<{ submissionId: string; page: number }>;
  /** Pages left out of the merged script (for example a page scanned twice). They stay in the original files. */
  excluded: Array<{ submissionId: string; page: number; reason: string }>;
  /** The primary script before the merge, and the scripts merged into it. */
  before: Submission; removed: Submission[];
  /** Marks and page ledger of all of them before the merge. */
  results: Record<string, CandidateResult>; ledger: PageEntry[];
  undoneAt?: string; undoneBy?: string;
  /** The merged script's own marks at the time it was undone, so nothing marked is lost. */
  discardedResult?: CandidateResult;
}

export interface Submission {
  id: string;
  candidateId: string;
  candidateName?: string;
  /** How the candidate id was established. */
  identity: 'manifest' | 'message' | 'filename' | 'assigned' | 'paper';
  fileId: string;
  fileName: string;
  mime: string;
  sha256: string;
  pages: number;
  uploadedAt: string;
  state: CandidateState;
  stateAt: string;
  error?: { code: string; message: string };
  documentId?: string;
  recognitionCached?: boolean;
  activity?: { questionId: string; at: string };
  /** Recognition settings fingerprint the document was produced with. */
  recognitionKey?: string;
  /** Typed answers (Word, text…): fileId is the printed PDF made from them; the teacher's file is kept here unchanged. */
  typed?: boolean;
  /** Image-only paper kept for teacher review. */
  scanOnly?: boolean;
  /** Marked in the lecturer's Claude or ChatGPT chat from photos taken there. No file is stored here: marks, reasons and notes only. */
  fromChat?: boolean;
  /** Added from an AI app's chat: that app does the marking, so Makdive's own marker leaves it alone. */
  via?: 'ai_app';
  originalFileId?: string;
  /** Where this script came from when a class PDF was cut into students. */
  boundary?: ScriptBoundary;
  /** True once every page of this script has a fingerprint in the page ledger. */
  ledgered?: boolean;
  /** The original files this script was merged from, exactly as received (kept untouched). Present only on a merged script. */
  sources?: SubmissionSource[];
  /** The merge that made this script (see ExamRecord.merges). */
  mergeId?: string;
  /** Whether Makdive itself has read this script's handwriting, and if not, exactly why. Without a reading there are no positions to draw marks beside. */
  reading?: { state: 'read' | 'failed' | 'unavailable'; at: string; code?: string; message?: string };
  /** Set when the script was scanned with SmartScan: for every page, the untouched photo, the enhanced copy made from it, and the settings used. */
  scan?: { sessionId: string; savedAt: string; by: string; pages: Array<{ n: number; originalFileId: string; /** For a scanned PDF: the page of the original PDF this page came from. */ originalPage?: number; enhancedFileId: string; mode: string; rotation: number; corners: unknown; photoState: string; width: number; height: number; issues: string[]; at: string }> };
  /** The photo was taken at an angle and was straightened on upload; the photo as sent is kept. */
  perspective?: { note: string; originalFileId: string };
  /** The course code and test name the paper itself says it is for (read from its header). */
  testName?: { course: string | null; title: string | null };
}

/** How a script's first page was decided. 'ai' means Makdive looked at the page images and chose, so the lecturer is asked to check. */
export interface ScriptBoundary { source: 'file' | 'every_n' | 'ai'; sourceFile: string; startPage: number; pages: number; writtenName?: string | null }

/** One page of one script, as Makdive has actually seen it. Nothing here is estimated: a page is `read` only once its reading finished. */
export interface PageEntry {
  submissionId: string;
  /** 1-based position inside the script. */
  n: number;
  /** 64-bit difference hash of the page picture (16 hex digits): equal or near-equal hashes mean the same page scanned twice. */
  fp: string;
  /** Share of the page that is ink (0 to 1). */
  ink: number;
  blank: boolean;
  read: boolean;
  readAt?: string;
  /** Its reading came from an earlier run and was not paid for again. */
  cached?: boolean;
  /** The page number printed on the paper, when one was read. */
  printedNo?: number | null;
  printedOf?: number | null;
  /** Question numbers whose answers start or continue on this page. */
  questions?: string[];
  warnings?: string[];
  elements?: number;
  unclear?: number;
}

export interface CriterionResult {
  criterionId: string; awardedMarks: number; maxMarks: number; reason: string;
  /** The scheme line this mark was judged against, as it stood when marking (kept for "why" questions). */
  rubric?: string;
  evidenceElementIds?: string[];
  /** How a teacher would mark the cited working on the paper, chosen by the marker. */
  pen?: PenStyle | null;
  /** A few words written next to it ("sign error", "units?", "good method"). */
  note?: string | null;
}

/** Pen marks drawn on the script: the marker's, and the teacher's own. */
export type PenStyle = 'underline' | 'circle' | 'box' | 'highlight';
export type PenKind = PenStyle | 'tick' | 'cross' | 'note';
/** A mark the teacher drew on a page (fractions of the page as displayed, top-left origin). */
export type PenColour = 'red' | 'green' | 'blue' | 'black' | 'orange';
/**
 * Where the AI app (or the teacher) may write on the paper. Coordinates are fractions of the page AS DISPLAYED (upright, not deskewed), origin at the TOP-LEFT:
 * x0,y0 is the top-left corner and x1,y1 the bottom-right. The extra fields record why the mark is there and keep it editable and auditable.
 */
export interface PenMark { id: string; page: number; kind: PenKind; x0: number; y0: number; x1: number; y1: number; text?: string; by: string; at: string; colour?: PenColour; confidence?: number; evidence?: string; question?: string; criterion?: string; source?: 'ai_app' | 'teacher' }

/** How sure the marking is, from the marker's own estimate capped by what code found (flags, evidence). */
export interface MarkConfidence { level: 'high' | 'medium' | 'low'; score: number; basis: string[] }

export interface AiQuestionMark {
  runId: string;
  schemeVersion: number;
  /** Null when the model's marks failed validation; a reviewer must set them. */
  awardedMarks: number | null;
  criterionResults: CriterionResult[];
  path: string | null;
  level: string | null;
  feedback: string;
  lostMarks: string;
  answerFound: boolean;
  evidenceElementIds: string[];
  evidenceQuotes: Array<{ elementId: string; quote: string; verified: boolean }>;
  reviewFlags: ReviewFlag[];
  /** Marked from text the teacher corrected. */
  basedOnCorrection?: boolean;
  /** The candidate's answer as the AI read it when marking (evidence lines, in order). */
  answerAsRead?: string;
  /** Short red correction written under a wrong answer, e.g. "Area = 7 × 5 = 35 cm²". */
  correction?: string | null;
  confidence?: MarkConfidence;
  /** A second, independent marking of a low-confidence answer: its mark and whether it agreed. */
  secondOpinion?: { awardedMarks: number; agreed: boolean };
  model: string;
  at: string;
}

export interface MarkOverride { marks: number; reason: string; by: string; at: string; rubricConflict: string | null }

export interface QuestionResult {
  questionId: string;
  number: string;
  maxMarks: number;
  ai: AiQuestionMark | null;
  override: MarkOverride | null;
  confirmed: { by: string; at: string } | null;
  /** Element ids of the candidate's answer from the deterministic question matcher. */
  mappedElementIds: string[];
  mappingFlags: ReviewFlag[];
  history: Array<{ revision: number; at: string; actor: string; kind: 'ai_mark' | 'ai_remark' | 'override' | 'confirm' | 'scheme_change'; before: number | null; after: number | null; reason: string }>;
}

/** A teacher's adjustment of where an item is drawn: page and position as fractions of the displayed page. */
export interface LayoutOverride { page: number; fx: number; fy: number; hidden?: boolean; by: string; at: string }

export interface CandidateResult {
  submissionId: string;
  candidateId: string;
  runId: string;
  schemeVersion: number;
  questions: QuestionResult[];
  updatedAt: string;
  usage: { input: number; output: number };
  /** Teacher adjustments keyed by layout item id ("<questionId>:mark", "<questionId>:correction", "total"). */
  layout?: Record<string, LayoutOverride>;
  /** The teacher's own pen marks (ticks, crosses, circles, boxes, highlights, underlines, notes). */
  pen?: PenMark[];
  /** Set when the teacher releases the marked PDF; cleared by any later change to marks or layout. */
  released?: { at: string; by: string; resultUpdatedAt: string } | null;
}

export interface MarkingRun {
  id: string;
  schemeVersion: number;
  submissionIds: string[];
  state: BatchState;
  createdAt: string;
  createdBy: string;
  startedAt?: string;
  finishedAt?: string;
  jobIds: string[];
  error?: string;
  /** overnight = sent as half-price batches, results within 24 h (usually much sooner). */
  mode?: 'live' | 'overnight';
  /** Credits charged for this run so far: reading the handwriting, marking and second markings. */
  credits?: number;
  /** The same credits by kind of work, so the teacher (and the admin) can see what made a class expensive. */
  creditsBy?: { read?: number; mark?: number; second?: number; split?: number; remark?: number };
}

export interface AuditEvent {
  revision: number;
  at: string;
  actor: string;
  type: 'marked' | 'remarked' | 'override' | 'transcription_correction' | 'confirm' | 'scheme_version' | 'scheme_confirmed' | 'submission_added' | 'export' | 'layout' | 'release' | 'archive' | 'restore' | 'merge' | 'unmerge' | 'exam_update' | 'reorder' | 'reading' | 'enhance';
  submissionId?: string;
  candidateId?: string;
  questionId?: string;
  before?: unknown;
  after?: unknown;
  reason?: string;
}

export interface ArtifactSet {
  id: string;
  resultRevision: number;
  /** The drawing rules this set was made with. A set made with older rules is redrawn when asked for, even if the marks have not changed. */
  renderVersion?: number;
  createdAt: string;
  status: 'generating' | 'ready' | 'failed';
  error?: string;
  bundleFileId?: string;
  classPdfFileId?: string;
  workbookFileId?: string;
  htmlFileId?: string;
  summaryFileId?: string;
  candidatePdfs: Record<string, string>;
  /** Result timestamp each candidate PDF was drawn from, so unchanged PDFs are reused. */
  candidatePdfStamps: Record<string, string>;
  /** Each student's separate marking report (PDF), and the result stamp it was built from. */
  /** Where each student's marks ended up on the marked paper, and the reason for any that are only on the summary page. */
  placement?: Record<string, { placed: number; summaryOnly: string[]; reasons: Array<{ question: string; reason: string }>; arrows?: number; labelled?: number }>;
  candidateReports?: Record<string, string>;
  candidateReportStamps?: Record<string, string>;
  problems: string[];
  bundleBytes?: number;
  /** Candidate PDFs that were reopened, rendered and matched to the stored marks before release. */
  verified?: number;
}

/**
 * Live marking events (contract v1). Each one records a real state change in this record, with a
 * per-exam sequence number so a reconnecting viewer can replay what it missed. Payloads never carry
 * document text, prompts or file contents: only ids, counts, marks and short teacher-facing messages.
 */
export type ExamEventType =
  | 'job_created' | 'document_inspected' | 'page_processing_started' | 'handwriting_recovery_started'
  | 'handwriting_recovery_completed' | 'question_detected' | 'clarification_required' | 'rubric_processing_started'
  | 'rubric_ready' | 'marking_started' | 'question_marking_started' | 'question_marked' | 'uncertainty_detected'
  | 'teacher_review_required' | 'script_marked' | 'pdf_generation_started' | 'pdf_generation_completed' | 'job_completed'
  | 'job_failed' | 'job_cancelled';

export interface ExamEvent {
  v: 1;
  seq: number;
  type: ExamEventType;
  at: string;
  runId?: string;
  jobId?: string;
  submissionId?: string;
  candidateId?: string;
  questionId?: string;
  page?: number;
  message: string;
  /** Completed work, e.g. scripts marked of the run's scripts. */
  progress?: { done: number; total: number };
  data?: Record<string, string | number | boolean | null>;
}

/** How the teacher wants this exam marked (asked in chat or set on the review screen). */
export interface MarkingPreferences {
  /** partial: credit each satisfied criterion; strict: a criterion earns marks only when fully met. */
  credit: 'partial' | 'strict';
  /** Red corrections under wrong answers on the marked PDF. */
  corrections: boolean;
  /** Feedback length in the report and on the summary page. */
  feedback: 'brief' | 'detailed';
  /** Learn from the lecturer's mark changes (correction memory). On unless set to false. */
  learn?: boolean;
  /** How step marks are written beside the working: "marks" (1/2) or examiner codes (M1, A1, B1) taken from the kind of each criterion in the marking scheme. */
  notation?: 'marks' | 'codes';
  /** standard: a second, independent marking of the questions the first marking was unsure about. thorough: a wider net, for important examinations. */
  verification?: 'standard' | 'thorough';
  /** The teacher's own marking instructions ("accept g = 9.8 or 10"); followed unless they contradict the scheme. */
  instructions?: string;
  /** Mark overnight as half-price batches (results within 24 h) instead of now. */
  overnight?: boolean;
  updatedAt?: string;
}

export const DEFAULT_PREFERENCES: MarkingPreferences = { credit: 'partial', corrections: true, feedback: 'brief' };

export interface ExamRecord extends OwnedRecord {
  title: string;
  /** Emails to the lecturer about this exam (marking finished, marked papers ready). On unless turned off; `sent` stops the same event being emailed twice. */
  notifications?: { email: boolean; sent: Record<string, string> };
  /** The course this exam belongs to (for example "ECON 201"), shown on student records. */
  course?: string;
  /** What this school calls the identifier on its class lists: "Registration number", "Student number", "National ID"... */
  idLabel?: string;
  /** The page ledger: every page of every script. Built after upload, filled in as pages are read. */
  pages?: PageEntry[];
  /** Marks a human examiner gave to scripts Makdive also marked, kept apart from the results and used only to measure accuracy. */
  lab?: { humanMarks: Record<string, Record<string, number>>; importedAt: string; by: string };
  /** The one-command workflow ("Mark all students"): where it is, and what it did on the way. */
  workflow?: { state: 'reading' | 'grouping' | 'marking' | 'done' | 'failed'; engine: 'makdive' | 'chat'; startedAt: string; finishedAt?: string; merged: Array<{ candidateId: string; pages: number; reason: string }>; /** Scripts that may belong together but were not proven, with the reasons found (the AI's reading included). */ suggestions?: Array<{ primaryId: string; memberIds: string[]; reason: string }>; error?: string };
  /** Merges of scripts into one student's script, newest last. An undone merge stays listed. */
  merges?: MergeRecord[];
  /** Set when the lecturer archived this examination: hidden from the active lists, read-only, kept for years. */
  archivedAt?: string;
  /** How strongly photographed pages are cleaned up in the marked copy. The lecturer (or the AI chat, for the lecturer) chooses; the original is never changed. Default 'standard'. */
  scanCleanup?: 'off' | 'standard' | 'strong';
  passPercent: number;
  questionPaper: { fileId: string; name: string; documentId?: string } | null;
  schemes: SchemeVersion[];
  submissions: Submission[];
  runs: MarkingRun[];
  results: Record<string, CandidateResult>;
  resultRevision: number;
  audit: AuditEvent[];
  artifacts: ArtifactSet[];
  /** Live marking events (latest 2,000) and the last sequence number used. */
  events?: ExamEvent[];
  eventSeq?: number;
  preferences?: MarkingPreferences;
  /** The lecturer's consent to let their own Claude or ChatGPT read the scripts (registration numbers only) and propose marks. Off unless set. */
  externalAi?: { enabled: boolean; at: string; by: string };
}
