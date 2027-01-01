import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import type { ExamRecord, PageEntry, Submission } from './types.js';

/**
 * Merging scripts: the pure parts. Combines the pages of several stored files into ONE PDF in a chosen order, without re-compressing photographs
 * (a JPEG is embedded exactly as it was), and plans the merge: suggested page order, duplicate pages, and what would stop it.
 */
export interface PageRef { submissionId: string; page: number }
export interface MergeSourceFile { submissionId: string; data: Buffer; mime: string }

const A4_WIDTH = 595;

/** A PDF of exactly the pages asked for, in that order. Photographs keep their original pixels; PDF pages are copied as they are. */
export async function buildMergedPdf(files: MergeSourceFile[], order: PageRef[]): Promise<{ pdf: Buffer; pages: number }> {
  const out = await PDFDocument.create(); const src = new Map<string, { pdf?: PDFDocument; data: Buffer; mime: string }>();
  for (const f of files) src.set(f.submissionId, { data: f.data, mime: f.mime, pdf: f.data.subarray(0, 5).toString('latin1') === '%PDF-' ? await PDFDocument.load(f.data, { ignoreEncryption: true, updateMetadata: false }) : undefined });
  for (const ref of order) {
    const s = src.get(ref.submissionId); if (!s) throw new Error(`missing source ${ref.submissionId}`);
    if (s.pdf) {
      if (ref.page < 1 || ref.page > s.pdf.getPageCount()) throw new Error(`page ${ref.page} does not exist`);
      const [p] = await out.copyPages(s.pdf, [ref.page - 1]); out.addPage(p);
    } else {
      if (ref.page !== 1 && !(await isMultiFrame(s.data))) throw new Error(`page ${ref.page} does not exist`);
      const img = await embeddable(s.data, s.mime); const emb = img.kind === 'jpg' ? await out.embedJpg(img.data) : await out.embedPng(img.data);
      const w = A4_WIDTH, h = (A4_WIDTH * emb.height) / emb.width; out.addPage([w, h]).drawImage(emb, { x: 0, y: 0, width: w, height: h });
    }
  }
  out.setTitle('Merged script'); out.setProducer('Makdive'); out.setCreator('Makdive');
  return { pdf: Buffer.from(await out.save({ useObjectStreams: false })), pages: out.getPageCount() };
}

async function isMultiFrame(b: Buffer) { try { return ((await sharp(b).metadata()).pages ?? 1) > 1; } catch { return false; } }

/** JPEG and PNG go in as they are when upright; anything else (or a photo that relies on its EXIF turn) is turned upright and kept at high quality. */
async function embeddable(data: Buffer, mime: string): Promise<{ kind: 'jpg' | 'png'; data: Buffer }> {
  const m = await sharp(data, { limitInputPixels: 120_000_000 }).metadata(); const upright = !m.orientation || m.orientation === 1;
  if (m.format === 'jpeg' && upright) return { kind: 'jpg', data };
  if (m.format === 'png' && upright && !m.hasAlpha) return { kind: 'png', data };
  if (m.format === 'jpeg' || mime === 'image/jpeg') return { kind: 'jpg', data: await sharp(data, { limitInputPixels: 120_000_000 }).rotate().flatten({ background: '#ffffff' }).jpeg({ quality: 97, mozjpeg: true, chromaSubsampling: '4:4:4' }).toBuffer() };
  return { kind: 'png', data: await sharp(data, { limitInputPixels: 120_000_000 }).rotate().flatten({ background: '#ffffff' }).png({ compressionLevel: 6 }).toBuffer() };
}

export interface MergePlan {
  scripts: Array<{ submissionId: string; candidateId: string; candidateName: string | null; pages: number; identity: Submission['identity']; placeholder: boolean; state: string; marked: boolean; released: boolean; fileName: string }>;
  /** Suggested final order: by the page numbers printed on the pages when they could be read, otherwise in the order the scripts were selected. */
  order: PageRef[]; orderedBy: 'printed page numbers' | 'selection order';
  /** Pages that look like the same sheet scanned twice (from the page ledger). The first is kept, the rest are suggested as left out. */
  duplicates: Array<{ keep: PageRef; duplicate: PageRef }>;
  /** Whole scripts that cannot be merged now, and things to know first. */
  blockers: string[]; warnings: string[];
  suggestedPrimary: string;
}

const hamming = (a: string, b: string) => { let n = 0; for (let i = 0; i < Math.min(a.length, b.length); i++) { const x = parseInt(a[i], 16) ^ parseInt(b[i], 16); n += [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4][x]; } return n; };

export function planMerge(exam: ExamRecord, ids: string[], isReleased: (r: ExamRecord['results'][string] | undefined) => boolean, isPlaceholder: (s: Submission) => boolean, opts: { allowSingle?: boolean } = {}): MergePlan {
  const blockers: string[] = []; const warnings: string[] = [];
  const subs = ids.map((id) => exam.submissions.find((s) => s.id === id)).filter((s): s is Submission => !!s);
  if (new Set(ids).size !== ids.length) blockers.push('The same script was selected twice.');
  if (subs.length !== ids.length) blockers.push('One of the selected scripts no longer exists.');
  if (subs.length < (opts.allowSingle ? 1 : 2)) blockers.push('Select at least two scripts to merge.');
  for (const s of subs) {
    if (s.fromChat) blockers.push(`${s.candidateId} was marked from photos in a chat and has no stored file to merge.`);
    if (['validating', 'recognizing', 'matching_questions', 'marking', 'verifying', 'generating_artifacts'].includes(s.state)) blockers.push(`${s.candidateId} is being read or marked right now. Wait for it to finish.`);
    if (isReleased(exam.results[s.id])) blockers.push(`${s.candidateId} has released results. Merging would change marks students can see.`);
  }
  const marked = subs.filter((s) => exam.results[s.id]); if (marked.length) warnings.push(`${marked.map((s) => s.candidateId).join(', ')} ${marked.length === 1 ? 'has' : 'have'} marks. After merging, the whole script is read and marked again; the earlier marks are kept in the merge record and come back if you undo.`);
  const real = new Set(subs.filter((s) => !isPlaceholder(s)).map((s) => s.candidateId.toLowerCase()));
  if (real.size > 1) warnings.push(`These scripts carry different student identities (${[...real].join(', ')}). Merge them only if they are really the same student.`);
  const ledger = (exam.pages ?? []).filter((p) => ids.includes(p.submissionId));
  const byScript = new Map(subs.map((s) => [s.id, ledger.filter((p) => p.submissionId === s.id).sort((a, b) => a.n - b.n)]));
  const refs: PageRef[] = subs.flatMap((s) => Array.from({ length: s.pages }, (_, i) => ({ submissionId: s.id, page: i + 1 })));
  const printed = (r: PageRef): number | null => byScript.get(r.submissionId)?.find((p) => p.n === r.page)?.printedNo ?? null;
  const everyPrinted = refs.length > 0 && refs.every((r) => printed(r) !== null) && new Set(refs.map((r) => printed(r))).size === refs.length;
  const order = everyPrinted ? [...refs].sort((a, b) => printed(a)! - printed(b)!) : refs;
  if (!everyPrinted && ledger.length) warnings.push('Page numbers could not be read on every page, so the pages follow the order you selected the scripts. Check the order.');
  const duplicates: MergePlan['duplicates'] = []; const seen: Array<{ ref: PageRef; fp: string; blank: boolean }> = [];
  for (const r of order) { const e: PageEntry | undefined = byScript.get(r.submissionId)?.find((p) => p.n === r.page); if (!e?.fp) continue; const hit = seen.find((x) => !x.blank && !e.blank && hamming(x.fp, e.fp) <= 3); if (hit) duplicates.push({ keep: hit.ref, duplicate: r }); else seen.push({ ref: r, fp: e.fp, blank: !!e.blank }); }
  if (duplicates.length) warnings.push(`${duplicates.length} page${duplicates.length === 1 ? ' looks' : 's look'} like the same sheet scanned twice. They are suggested to be left out (the originals keep them).`);
  const scripts = subs.map((s) => ({ submissionId: s.id, candidateId: s.candidateId, candidateName: s.candidateName ?? null, pages: s.pages, identity: s.identity, placeholder: isPlaceholder(s), state: s.state, marked: !!exam.results[s.id], released: isReleased(exam.results[s.id]), fileName: s.fileName }));
  const primary = subs.find((s) => !isPlaceholder(s)) ?? subs[0];
  return { scripts, order, orderedBy: everyPrinted ? 'printed page numbers' : 'selection order', duplicates, blockers: [...new Set(blockers)], warnings, suggestedPrimary: primary?.id ?? '' };
}
