import sharp from 'sharp';
import { PDFParse } from 'pdf-parse';
import type { PageEntry, ScriptBoundary, Submission, CandidateResult } from './types.js';
import type { ProcessedPage } from '../documents/pipeline.js';
import { effectiveMarks } from './results.js';

/**
 * The page ledger: what Makdive actually knows about every page of every script, and the checks built on it. Pure functions, no I/O except
 * fingerprinting, so every rule can be tested. Nothing here removes a page; a page that looks wrong becomes an issue for the lecturer to look at.
 */

// ── Fingerprints ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const FP_BATCH = 20; // pages rendered at a time, so a 500 page file never sits in memory whole

/** 64-bit difference hash + ink share of one page picture. */
export async function fingerprintImage(image: Buffer): Promise<{ fp: string; ink: number }> {
  const small = await sharp(image, { limitInputPixels: 120_000_000 }).rotate().flatten({ background: '#ffffff' }).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer();
  let bits = 0n; for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits = (bits << 1n) | (small[y * 9 + x] > small[y * 9 + x + 1] ? 1n : 0n);
  const px = await sharp(image, { limitInputPixels: 120_000_000 }).rotate().flatten({ background: '#ffffff' }).greyscale().normalise().resize(96, 128, { fit: 'fill' }).raw().toBuffer();
  let dark = 0; for (const v of px) if (v < 110) dark++;
  return { fp: bits.toString(16).padStart(16, '0'), ink: Math.round((dark / px.length) * 10000) / 10000 };
}
export const hamming = (a: string, b: string): number => { let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`); let n = 0; while (x) { n += Number(x & 1n); x >>= 1n; } return n; };
export const BLANK_INK = 0.004;

/** Fingerprints every page of a PDF or image, a few pages at a time. Returns one entry per page, in order. */
export async function fingerprintFile(data: Buffer, mime: string, totalPages: number): Promise<Array<{ fp: string; ink: number }>> {
  if (!/pdf/i.test(mime)) return [await fingerprintImage(data)];
  const out: Array<{ fp: string; ink: number }> = []; const parser = new PDFParse({ data: new Uint8Array(data) });
  try {
    for (let from = 1; from <= totalPages; from += FP_BATCH) {
      const partial = Array.from({ length: Math.min(FP_BATCH, totalPages - from + 1) }, (_, i) => from + i);
      const shot = await parser.getScreenshot({ partial, scale: 0.6, imageBuffer: true, imageDataUrl: false });
      const byNo = new Map(shot.pages.map((p) => [p.pageNumber, p]));
      for (const n of partial) { const p = byNo.get(n); if (!p?.data) throw new Error(`page ${n} could not be rendered`); out.push(await fingerprintImage(Buffer.from(p.data))); }
    }
    return out;
  } finally { await parser.destroy().catch(() => undefined); }
}

// ── Facts read from a page once it has been recognised ────────────────────────────────────────────────────────────────────
const PRINTED = /^(?:page|pg\.?|p\.?)?\s*(\d{1,3})(?:\s*(?:of|\/)\s*(\d{1,3}))?$/i;
/** The page number printed near the top or bottom edge, when there is one. */
export function printedNumber(page: ProcessedPage): { no: number; of: number | null } | null {
  const edge = page.elements.filter((e) => e.region && (e.region.y0 >= 860 || e.region.y1 <= 110) && e.text.trim().length <= 14).sort((a, b) => b.region.y0 - a.region.y0);
  for (const e of edge) { const m = PRINTED.exec(e.text.trim()); if (m) { const no = Number(m[1]); if (no >= 1 && no <= 400) return { no, of: m[2] ? Number(m[2]) : null }; } }
  return null;
}
export function pageFacts(page: ProcessedPage): Pick<PageEntry, 'printedNo' | 'printedOf' | 'warnings' | 'elements' | 'unclear'> {
  const pn = printedNumber(page);
  return { printedNo: pn?.no ?? null, printedOf: pn?.of ?? null, warnings: [...new Set(page.quality?.warnings ?? [])].slice(0, 6),
    elements: page.elements.length, unclear: page.elements.filter((e) => e.needsReview || e.uncertainty === 'high').length };
}

// ── Checks ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
export interface ScriptIssue { code: string; severity: 'info' | 'warn' | 'error'; page?: number; detail: string }
export interface ScriptCheck {
  status: 'pending' | 'complete' | 'needs_review' | 'incomplete';
  pages: { total: number; ledgered: number; read: number; blank: number; flagged: number };
  issues: ScriptIssue[];
  questions: { required: number; answered: number; missing: string[] };
}
const DUP_DISTANCE = 3;
const finished = (s: Submission) => s.state === 'completed' || s.state === 'completed_with_warnings';

/**
 * Every rule that decides whether a script is really complete. `othersByFp` indexes every page of the exam by fingerprint, to spot one sheet fed
 * through the scanner twice (exact matches only: near matches inside one script are found separately). `scheme` lists the questions that have to be answered; `result` is the script's marks, if it has been marked.
 */
export function analyzeScript(input: { sub: Submission; pages: PageEntry[]; othersByFp?: Map<string, PageEntry[]>; peerPages?: number[]; scheme?: Array<{ number: string }>; result?: CandidateResult | null }): ScriptCheck {
  const { sub, pages } = input; const issues: ScriptIssue[] = []; const add = (i: ScriptIssue) => issues.push(i);
  const ordered = [...pages].sort((a, b) => a.n - b.n);
  const counts = { total: sub.pages, ledgered: ordered.length, read: ordered.filter((p) => p.read).length, blank: ordered.filter((p) => p.blank).length, flagged: 0 };
  const required = input.scheme?.length ?? 0;
  const base: ScriptCheck = { status: 'pending', pages: counts, issues, questions: { required, answered: 0, missing: [] } };
  if (ordered.length < sub.pages) return { ...base, status: 'pending' }; // the ledger is still being built: say so, never guess

  // Duplicates inside the script, and the same sheet appearing in two scripts.
  const live = ordered.filter((p) => !p.blank);
  for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) if (hamming(live[i].fp, live[j].fp) <= DUP_DISTANCE) add({ code: 'duplicate_page', severity: 'warn', page: live[j].n, detail: `Page ${live[j].n} looks the same as page ${live[i].n}. It may have been scanned twice.` });
  for (const p of live) { const twin = (input.othersByFp?.get(p.fp) ?? []).find((o) => o.submissionId !== sub.id && !o.blank); if (twin) add({ code: 'duplicate_across_scripts', severity: 'warn', page: p.n, detail: `Page ${p.n} is identical to page ${twin.n} of another script. A sheet may have been scanned into the wrong script.` }); }
  for (const p of ordered) if (p.blank) add({ code: 'blank_page', severity: 'info', page: p.n, detail: `Page ${p.n} is blank.` });

  // Order and missing pages, from the numbers printed on the paper.
  const numbered = ordered.filter((p) => p.printedNo != null);
  if (numbered.length >= 2) {
    for (let i = 1; i < numbered.length; i++) if ((numbered[i].printedNo as number) < (numbered[i - 1].printedNo as number)) add({ code: 'out_of_order', severity: 'warn', page: numbered[i].n, detail: `Page ${numbered[i].n} is numbered ${numbered[i].printedNo} but comes after a page numbered ${numbered[i - 1].printedNo}. The pages may be out of order.` });
    const nums = [...new Set(numbered.map((p) => p.printedNo as number))].sort((a, b) => a - b);
    const gaps: number[] = []; for (let k = nums[0]; k <= nums[nums.length - 1]; k++) if (!nums.includes(k)) gaps.push(k);
    if (gaps.length) add({ code: 'missing_page', severity: 'error', detail: `The pages are numbered ${nums.join(', ')}: ${gaps.length === 1 ? `page ${gaps[0]} is` : `pages ${gaps.join(', ')} are`} missing.` });
    const of = Math.max(0, ...numbered.map((p) => p.printedOf ?? 0));
    if (of && nums[nums.length - 1] < of) add({ code: 'missing_page', severity: 'error', detail: `The paper says it has ${of} pages but the last numbered page is ${nums[nums.length - 1]}.` });
  }

  // Reading quality.
  for (const p of ordered) {
    if (!p.read) continue;
    const bad = (p.warnings ?? []).filter((w) => /blurred|low contrast|low resolution|blank/i.test(w) && !/blank/i.test(w));
    if (bad.length) { add({ code: 'hard_to_read', severity: 'warn', page: p.n, detail: `Page ${p.n} is hard to read (${bad[0].replace(/\.$/, '').toLowerCase()}). Check its marks.` }); counts.flagged++; }
    else if ((p.elements ?? 0) >= 4 && (p.unclear ?? 0) / (p.elements as number) >= 0.4) { add({ code: 'unclear_writing', severity: 'warn', page: p.n, detail: `Much of the writing on page ${p.n} could not be read with confidence.` }); counts.flagged++; }
    else if (!p.blank && (p.elements ?? 0) === 0) { add({ code: 'nothing_read', severity: 'warn', page: p.n, detail: `Nothing could be read on page ${p.n}, but it is not blank.` }); counts.flagged++; }
  }

  // Where the script starts, when Makdive had to decide it.
  const b: ScriptBoundary | undefined = sub.boundary;
  if (b?.source === 'ai') add({ code: 'check_boundary', severity: b.writtenName ? 'info' : 'warn', page: 1, detail: `Makdive cut this script from ${b.sourceFile} starting at page ${b.startPage}${b.writtenName ? ` (the paper says "${b.writtenName}")` : ' and found no name or number on it'}. Check it is one student's work.` });
  const peers = (input.peerPages ?? []).filter((n) => n > 0).sort((a, b2) => a - b2); const median = peers.length >= 3 ? peers[Math.floor(peers.length / 2)] : 0;
  if (median && (sub.pages <= Math.max(1, median * 0.35) || sub.pages >= median * 2.5)) add({ code: 'unusual_length', severity: 'warn', detail: `This script has ${sub.pages} pages; most have about ${median}. A student boundary may be wrong.` });

  // Pages still to read.
  const unread = ordered.filter((p) => !p.read).length;
  if (unread && finished(sub)) add({ code: 'page_not_read', severity: 'error', detail: `${unread} page${unread === 1 ? ' was' : 's were'} never read by Makdive, although marking finished${sub.reading && sub.reading.state !== 'read' ? `: ${sub.reading.message ?? sub.reading.state}` : sub.documentId ? '' : ' (it was marked from page images, and Makdive has not read them yet)'}.` });

  // Questions.
  if (input.result && required) {
    const qs = input.result.questions; const missing: string[] = []; let answered = 0;
    for (const q of qs) {
      const marks = effectiveMarks(q);
      if (marks === null || marks === undefined) { add({ code: 'unmarked_question', severity: 'error', detail: `Question ${q.number} has no mark yet.` }); missing.push(q.number); continue; }
      if (q.ai && q.ai.answerFound === false && !q.override && !q.confirmed) { add({ code: 'no_answer_found', severity: 'warn', detail: `Question ${q.number}: no answer was found. The student may have skipped it, or a page is missing.` }); missing.push(q.number); continue; }
      answered++;
      const flags = (q.ai?.reviewFlags ?? []).length; if (flags && !q.override && !q.confirmed) add({ code: 'uncertain_answer', severity: 'info', detail: `Question ${q.number} has ${flags} point${flags === 1 ? '' : 's'} to check.` });
    }
    base.questions = { required, answered, missing };
  }
  if (input.result && required && input.result.questions.length < required) add({ code: 'unmarked_question', severity: 'error', detail: `${required - input.result.questions.length} question${required - input.result.questions.length === 1 ? '' : 's'} of the scheme ${required - input.result.questions.length === 1 ? 'was' : 'were'} not marked.` });

  const status = issues.some((i) => i.severity === 'error') ? 'incomplete' : issues.some((i) => i.severity === 'warn') ? 'needs_review' : unread && !finished(sub) ? 'pending' : 'complete';
  return { ...base, status };
}
