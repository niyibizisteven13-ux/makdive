import type { DocumentResult } from '../documents/pipeline.js';
import { preDeskewSize, processedToViewed } from './pdfGeometry.js';
import type { CandidateResult, MarkConfidence, PenStyle, QuestionResult } from './types.js';
import { effectiveMarks, openFlags } from './results.js';
import type { PenColour } from './types.js';

/**
 * Where the red marks go on a candidate's own pages. Shared by the marked PDF and the teacher's review
 * screen, so what the teacher sees and nudges is what gets printed.
 *
 * Coordinates are fractions of the page as displayed (0–1, top-left origin), the same space for the scan
 * image and the PDF page. Rules:
 *  - each question's ticks/crosses (one per marking step) and "awarded/max" sit in the right margin, level
 *    with the last line of the answer, clear of the writing; marks on one page never overlap;
 *  - a short red correction goes just under a wrong answer, only where that space is empty;
 *  - pen marks on the working itself, as a teacher would: the marker's choice per step (underline or highlight a
 *    mistake, circle a value, box a correct answer, a few words beside it), else an underline under lost marks;
 *  - the teacher's own pen marks (ticks, crosses, circles, boxes, highlights, underlines, notes) are drawn as placed;
 *  - the total is circled at the top of page 1, in the first spot that does not cover writing;
 *  - a teacher's adjustment (position or hiding) always wins over the automatic placement.
 */

export type MarkSymbol = 'tick' | 'cross' | 'half';

export interface LayoutItem {
  /**
   * "<questionId>:mark", "<questionId>:criterion:<id>", "<questionId>:correction", "<questionId>:pen:<criterion>:<element>",
   * "<questionId>:note:<criterion>", "pen:<id>" (the teacher's own) or "total".
   */
  id: string;
  /** Pen shapes use fx/fy as the top-left corner and w/h as their size; an underline's fy is the line itself. */
  kind: 'mark' | 'correction' | 'total' | 'note' | 'stamp' | PenStyle;
  /** True for the teacher's own pen marks (removable rather than hidden). */
  own?: boolean;
  /** Ink colour chosen for a pen mark; red when not set. */
  colour?: PenColour;
  questionId?: string;
  number?: string;
  page: number;
  /** Left edge (marks, corrections) or centre (total), and vertical centre, as fractions of the page. */
  fx: number;
  fy: number;
  /** Size as fractions of page width / height. */
  w: number;
  h: number;
  /** False when the answer could not be located safely; the item then appears on the summary page only. */
  placed: boolean;
  auto: boolean;
  hidden: boolean;
  symbols?: MarkSymbol[];
  label?: string;
  text?: string;
  /** Open review flags: drawn as an orange "?" in drafts and highlighted in the review screen. */
  flagged?: boolean;
  confidence?: MarkConfidence | null;
  /** When the mark could not sit right beside its answer: the point on the answer it refers to (fractions of the page). A thin arrow is drawn from the mark to it. */
  leader?: { tx: number; ty: number };
  /** How a question's mark was placed: right beside its answer, with an arrow to it, or in free space with the question number on it. */
  how?: 'beside' | 'arrow' | 'labelled';
}

export interface LayoutPage { page: number; aspect: number; reliable: boolean }
export interface CandidateLayout { pages: LayoutPage[]; items: LayoutItem[] }

/** Sizes as fractions of page width. */
export const SYMBOL = 0.024;
export const GAP = 0.006;
export const LABEL_CHAR = 0.0125;
export const NOTE_CHAR = 0.0115;
const RIGHT_LIMIT = 0.985;

interface Box { x0: number; y0: number; x1: number; y1: number }
const overlaps = (a: Box, b: Box) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

export function symbolsFor(q: QuestionResult): MarkSymbol[] {
  const marks = effectiveMarks(q);
  if (marks === null) return [];
  const crit = q.ai?.criterionResults ?? [];
  // Per step when the AI's criterion marks stand; one symbol when the teacher overrode the total.
  if (!q.override && crit.length > 1) return crit.map((c) => (c.awardedMarks >= c.maxMarks ? 'tick' : c.awardedMarks <= 0 ? 'cross' : 'half'));
  return [marks >= q.maxMarks ? 'tick' : marks <= 0 ? 'cross' : 'half'];
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

export function markWidth(symbols: number, label: string) { return symbols * (SYMBOL + GAP) + SYMBOL * 0.3 + label.length * LABEL_CHAR; }

/** Examiner codes for the kind of mark a criterion is: method (M), accuracy (A), answer or independent (B), communication (C). */
export const CODE_OF_KIND: Record<string, string> = { method: 'M', accuracy: 'A', answer: 'B', communication: 'C' };
const carriedForward = (c: { reason?: string; note?: string | null }) => /carried forward|\becf\b|follow[- ]?through|\bft\b/i.test(`${c.reason ?? ''} ${c.note ?? ''}`);

export function computeLayout(doc: DocumentResult, result: CandidateResult, total: { total: number; maxTotal: number }, codes?: Record<string, string>): CandidateLayout {
  const pages: LayoutPage[] = doc.pages.map((p) => {
    const size = p.source === 'recognition' ? preDeskewSize({ width: p.width, height: p.height, deskewDegrees: p.deskewDegrees }) : { width: p.width, height: p.height };
    return { page: p.page, aspect: size.height / Math.max(1, size.width), reliable: p.source === 'recognition' };
  });
  const aspectOf = new Map(pages.map((p) => [p.page, p.aspect]));

  // Every element's box in displayed-page fractions.
  const boxes = new Map<string, Box & { page: number; usable: boolean }>();
  const pageBoxes = new Map<number, Box[]>();
  for (const p of doc.pages) {
    const g = { width: p.width, height: p.height, deskewDegrees: p.deskewDegrees };
    const list: Box[] = [];
    for (const e of p.elements) {
      const r = e.region;
      const pts = p.source === 'recognition'
        ? [[r.x0, r.y0], [r.x1, r.y0], [r.x0, r.y1], [r.x1, r.y1]].map(([x, y]) => processedToViewed(x, y, g))
        : [{ fx: r.x0 / 1000, fy: r.y0 / 1000 }, { fx: r.x1 / 1000, fy: r.y1 / 1000 }];
      const b = { x0: clamp01(Math.min(...pts.map((q) => q.fx))), y0: clamp01(Math.min(...pts.map((q) => q.fy))), x1: clamp01(Math.max(...pts.map((q) => q.fx))), y1: clamp01(Math.max(...pts.map((q) => q.fy))) };
      const usable = p.source === 'recognition' && e.checks.region === 'ok' && b.x1 > b.x0 && b.y1 > b.y0;
      boxes.set(e.id, { ...b, page: p.page, usable });
      if (usable) list.push(b);
    }
    pageBoxes.set(p.page, list);
  }
  // The page's margin column: just right of the rightmost writing.
  const column = new Map<number, number>();
  for (const [page, list] of pageBoxes) column.set(page, list.length ? Math.max(...list.map((b) => b.x1)) + 0.02 : 0.8);

  const taken = new Map<number, Box[]>();
  const isFree = (page: number, b: Box) => b.y0 >= 0.005 && b.y1 <= 0.995 && b.x1 <= 0.995 && b.x0 >= 0.005
    && !(pageBoxes.get(page) ?? []).some((x) => overlaps(x, b)) && !(taken.get(page) ?? []).some((x) => overlaps(x, b));
  const take = (page: number, b: Box) => taken.set(page, [...(taken.get(page) ?? []), b]);

  /**
   * The best free place for a question's mark near its answer. In order of preference: right beside the answer (a little smaller if needed); otherwise the nearest free
   * space with a thin arrow to the answer, provided the arrow crosses no other writing; otherwise the nearest free space with the question number in the label
   * ("Q2 1/2"), which links it to the answer without pointing across other work. Only a page with no room at all sends the mark to the summary page.
   */
  function findSpot(a: { page: number; answer: Box[]; lineCentre: number; h: number; aspect: number; symbols: MarkSymbol[]; label: string; number: string; marks: number | null; maxMarks: number; flagged: boolean }):
    { box: Box; symbols: MarkSymbol[]; w: number; label?: string; how: 'beside' | 'arrow' | 'labelled'; leader?: { tx: number; ty: number } } | null {
    const one: MarkSymbol = a.marks !== null && a.marks >= a.maxMarks ? 'tick' : a.marks !== null && a.marks <= 0 ? 'cross' : 'half';
    type V = { symbols: MarkSymbol[]; w: number; penalty: number; label?: string };
    // The orange "?" that marks an unverified mark is drawn after the label, so it needs room too.
    const extra = a.flagged ? 0.04 : 0;
    const plain: V[] = [{ symbols: a.symbols, w: markWidth(a.symbols.length, a.label) + extra, penalty: 0 }];
    if (a.symbols.length > 1) plain.push({ symbols: [one], w: markWidth(1, a.label) + extra, penalty: 0.03 });
    plain.push({ symbols: [], w: markWidth(0, a.label) + extra, penalty: 0.06 });
    const tagged = `Q${a.number} ${a.label}`; const numbered: V[] = [{ symbols: [one], w: markWidth(1, tagged) + extra, penalty: 0, label: tagged }, { symbols: [], w: markWidth(0, tagged) + extra, penalty: 0.03, label: tagged }];
    const ans = { x0: Math.min(...a.answer.map((b) => b.x0)), y0: Math.min(...a.answer.map((b) => b.y0)), x1: Math.max(...a.answer.map((b) => b.x1)), y1: Math.max(...a.answer.map((b) => b.y1)) };
    const gapTo = (b: Box, t: Box) => Math.hypot(Math.max(0, t.x0 - b.x1, b.x0 - t.x1), Math.max(0, t.y0 - b.y1, b.y0 - t.y1) * a.aspect);
    const others = (pageBoxes.get(a.page) ?? []).filter((w) => !a.answer.some((t) => t.x0 === w.x0 && t.x1 === w.x1 && t.y0 === w.y0 && t.y1 === w.y1));
    type C = { cost: number; box: Box; v: V; dist: number };
    const scan = (variants: V[], ys: number[], step: number): C[] => {
      const out: C[] = [];
      for (const v of variants) for (const cy of ys) for (let x = 0.008; x + v.w <= RIGHT_LIMIT; x += step) {
        const b = { x0: x, y0: cy - a.h / 2, x1: x + v.w, y1: cy + a.h / 2 };
        if (!isFree(a.page, b)) continue;
        const dist = Math.min(...a.answer.map((t) => gapTo(b, t))); const near = dist <= 0.03;
        out.push({ cost: dist + v.penalty + (near ? 0 : 0.05) + Math.abs(cy - a.lineCentre) * a.aspect * 0.3, box: b, v, dist });
      }
      return out.sort((p, q) => p.cost - q.cost);
    };
    const near: number[] = []; for (let y = Math.max(a.h, ans.y0 - 0.05); y <= Math.min(1 - a.h, ans.y1 + 0.12); y += a.h * 0.45) near.push(y);
    const whole: number[] = []; for (let y = a.h; y <= 1 - a.h; y += a.h * 0.6) whole.push(y);
    let cands = scan(plain, near, 0.012); if (!cands.length) cands = scan(plain, whole, 0.02);
    // Would an arrow from this mark to the answer run across someone else's writing?
    const arrowOf = (c: C) => {
      const cx = (c.box.x0 + c.box.x1) / 2, cy = (c.box.y0 + c.box.y1) / 2; let tgt = a.answer[0], bd = Infinity; for (const t of a.answer) { const d = gapTo(c.box, t); if (d < bd) { bd = d; tgt = t; } }
      let tx = Math.min(tgt.x1, Math.max(tgt.x0, cx)), ty = Math.min(tgt.y1, Math.max(tgt.y0, cy));
      if (cx < tgt.x0) tx = tgt.x0 - 0.004; else if (cx > tgt.x1) tx = tgt.x1 + 0.004;
      if (cy < tgt.y0) ty = tgt.y0 - 0.003; else if (cy > tgt.y1) ty = tgt.y1 + 0.003;
      const sx = Math.min(c.box.x1, Math.max(c.box.x0, tx)), sy = Math.min(c.box.y1, Math.max(c.box.y0, ty)); let clear = true;
      for (let k = 1; k < 24 && clear; k++) { const px = sx + ((tx - sx) * k) / 24, py = sy + ((ty - sy) * k) / 24; if (others.some((w) => px > w.x0 && px < w.x1 && py > w.y0 && py < w.y1)) clear = false; }
      return { clear, leader: { tx: clamp01(tx), ty: clamp01(ty) } };
    };
    for (const c of cands.slice(0, 400)) {
      if (c.dist <= 0.03) return { box: c.box, symbols: c.v.symbols, w: c.v.w, how: 'beside' };
      const ar = arrowOf(c); if (ar.clear) return { box: c.box, symbols: c.v.symbols, w: c.v.w, how: 'arrow', leader: ar.leader };
    }
    // Every nearby free space would need an arrow across other answers: put the mark in the nearest free space with the question number on it instead.
    let tagCands = scan(numbered, near, 0.012); if (!tagCands.length) tagCands = scan(numbered, whole, 0.02);
    const t = tagCands[0]; if (t) return { box: t.box, symbols: t.v.symbols, w: t.v.w, label: t.v.label, how: 'labelled' };
    return null;
  }

  const crossed = new Set(doc.pages.flatMap((p) => p.elements.filter((e) => e.crossedOut).map((e) => e.id)));
  const items: LayoutItem[] = [];
  for (const q of result.questions) {
    const marks = effectiveMarks(q);
    const ids = q.ai?.evidenceElementIds.length ? q.ai.evidenceElementIds : q.mappedElementIds;
    const answer = ids.filter((id) => !crossed.has(id)).map((id) => boxes.get(id)).filter((b): b is NonNullable<typeof b> => !!b && b.usable);
    const symbols = symbolsFor(q);
    const label = marks === null ? '' : `${fmt(marks)}/${fmt(q.maxMarks)}`;
    const base = { questionId: q.questionId, number: q.number, flagged: openFlags(q).length > 0, confidence: q.ai?.confidence ?? null };
    const mark: LayoutItem = { ...base, id: `${q.questionId}:mark`, kind: 'mark', page: 1, fx: 0, fy: 0, w: markWidth(symbols.length, label), h: 0, placed: false, auto: true, hidden: false, symbols, label };

    let anchor: { page: number; last: Box; startX: number } | null = null;
    if (marks !== null && answer.length) {
      // The answer ends on its last page, at its lowest line.
      const lastPage = Math.max(...answer.map((b) => b.page));
      const onPage = answer.filter((b) => b.page === lastPage);
      const last = onPage.reduce((a, b) => (b.y1 > a.y1 ? b : a));
      anchor = { page: lastPage, last, startX: Math.min(...onPage.map((b) => b.x0)) };
      const aspect = aspectOf.get(lastPage) ?? 1.414;
      const h = (SYMBOL * 1.25) / aspect;
      const lineCentre = Math.max((last.y0 + last.y1) / 2, last.y1 - 0.0125);
      let x = column.get(lastPage) ?? 0.8;
      if (x + mark.w > RIGHT_LIMIT) {
        // No room after the widest line: use the space right of the writing at this height only.
        const near = (pageBoxes.get(lastPage) ?? []).filter((b) => b.y1 > lineCentre - h && b.y0 < lineCentre + h);
        x = (near.length ? Math.max(...near.map((b) => b.x1)) : last.x1) + 0.015;
      }
      mark.page = lastPage;
      mark.h = h;
      mark.fx = x;
      if (x + mark.w <= RIGHT_LIMIT) {
        for (let k = 0; k < 8; k++) {
          const y = lineCentre + k * h * 0.6;
          const b = { x0: x, y0: y - h / 2, x1: x + mark.w, y1: y + h / 2 };
          if (isFree(lastPage, b)) { mark.fy = y; mark.placed = true; take(lastPage, b); break; }
        }
      }
      // The right margin is full or too narrow (full-width handwriting). Look for room anywhere near the answer: the left margin, the gaps around it, a smaller mark,
      // and if it is not right beside the answer, a thin arrow from the mark to the answer. The mark only goes to the summary page when the page has no room at all.
      if (!mark.placed) {
        const spot = findSpot({ page: lastPage, answer: onPage, lineCentre, h, aspect, symbols: symbols, label, number: q.number, marks, maxMarks: q.maxMarks, flagged: base.flagged });
        if (spot) { mark.symbols = spot.symbols; mark.w = spot.w; mark.fx = spot.box.x0; mark.fy = (spot.box.y0 + spot.box.y1) / 2; mark.placed = true; mark.how = spot.how; if (spot.label) mark.label = spot.label; if (spot.leader) mark.leader = spot.leader; take(lastPage, spot.box); }
      }
    }
    items.push(mark);
    // Place criterion symbols against their cited working, using the same geometry in PDFs.
    if (!q.override && marks !== null && (q.ai?.criterionResults.length ?? 0) > 1) {
      const reserved = taken.get(mark.page) ?? [];
      if (mark.placed) taken.set(mark.page, reserved.slice(0, -1));
      const steps: LayoutItem[] = [];
      for (const c of q.ai!.criterionResults) {
        const evidence = (c.evidenceElementIds ?? []).filter(id => !crossed.has(id)).map(id => boxes.get(id)).filter(b => b?.usable);
        const last = evidence.sort((a, b) => b!.page - a!.page || b!.y1 - a!.y1)[0];
        if (!last) break;
        const h = SYMBOL * 1.25 / (aspectOf.get(last.page) ?? 1.414);
        const letter = codes?.[c.criterionId];
        // Examiner's code when asked for (M1, A0, B1, and ECF when the mark follows an earlier error); otherwise awarded/available.
        const label = letter && Number.isInteger(c.awardedMarks) && c.maxMarks <= 9 ? `${letter}${c.awardedMarks}${c.awardedMarks > 0 && carriedForward(c) ? ' ECF' : ''}` : `${fmt(c.awardedMarks)}/${fmt(c.maxMarks)}`;
        const w = markWidth(1, label), x = last.x1 + 0.015, y = (last.y0 + last.y1) / 2;
        const box = { x0: x, x1: x + w, y0: y - h / 2, y1: y + h / 2 };
        if (!isFree(last.page, box) || steps.some(it => it.page === last.page && overlaps(box, { x0: it.fx, x1: it.fx + it.w, y0: it.fy - it.h / 2, y1: it.fy + it.h / 2 }))) break;
        steps.push({ ...base, id: `${q.questionId}:criterion:${c.criterionId}`, kind: 'mark', page: last.page,
          fx: x, fy: y, w, h, placed: true, auto: true, hidden: false, label,
          symbols: [c.awardedMarks >= c.maxMarks ? 'tick' : c.awardedMarks <= 0 ? 'cross' : 'half'] });
      }
      if (steps.length === q.ai!.criterionResults.length) {
        const kept = mark.how ? { fx: mark.fx, fy: mark.fy } : null; // a mark that found its place away from the answer (with an arrow) stays there
        mark.symbols = []; // Keep the question total, without duplicating the step symbols.
        mark.placed = false;
        for (const step of steps) { items.push(step); take(step.page, { x0: step.fx, x1: step.fx + step.w, y0: step.fy - step.h / 2, y1: step.fy + step.h / 2 }); }
        if (kept) { mark.w = markWidth(0, mark.label ?? label) + (base.flagged ? 0.04 : 0); const box = { x0: kept.fx, x1: kept.fx + mark.w, y0: kept.fy - mark.h / 2, y1: kept.fy + mark.h / 2 }; mark.fx = kept.fx; mark.fy = kept.fy; mark.placed = true; take(mark.page, box); }
        else for (let k = 1; k <= 12; k++) {
          const y = mark.fy + k * mark.h;
          const box = { x0: mark.fx, x1: mark.fx + mark.w, y0: y - mark.h / 2, y1: y + mark.h / 2 };
          if (isFree(mark.page, box)) { mark.fy = y; mark.placed = true; take(mark.page, box); break; }
        }
      } else taken.set(mark.page, reserved);
    }

    // Pen marks on the working itself: the marker's choice per step, else an underline under lost marks.
    if (!q.override && marks !== null) {
      for (const c of q.ai?.criterionResults ?? []) {
        const style: PenStyle | null = c.pen ?? (c.awardedMarks < c.maxMarks ? 'underline' : null);
        if (!style && !c.note) continue;
        const lines = (c.evidenceElementIds ?? []).filter((id) => !crossed.has(id)).map((id) => [id, boxes.get(id)] as const).filter(([, b]) => b?.usable).slice(0, style === 'circle' || style === 'box' ? 1 : 3);
        for (const [id, b] of style ? lines : []) {
          const w = Math.max(0.02, b!.x1 - b!.x0), pad = 0.006;
          items.push({ ...base, id: `${q.questionId}:pen:${c.criterionId}:${id}`, kind: style!, page: b!.page, placed: true, auto: true, hidden: false,
            ...(style === 'underline' ? { fx: b!.x0, fy: Math.min(0.995, b!.y1 + 0.003), w, h: 0.004 } : { fx: Math.max(0, b!.x0 - pad), fy: Math.max(0, b!.y0 - pad), w: w + 2 * pad, h: b!.y1 - b!.y0 + 2 * pad }) });
        }
        const at = lines[lines.length - 1]?.[1];
        if (c.note && at) {
          // The note goes beside the working, or just under it, wherever it covers no writing.
          const aspect = aspectOf.get(at.page) ?? 1.414, h = 0.024 / aspect, w = c.note.length * NOTE_CHAR;
          const tries = [{ x: at.x1 + 0.012, y: (at.y0 + at.y1) / 2 }, { x: at.x0, y: at.y1 + h * 0.9 }];
          for (const t of tries) {
            const x = Math.min(t.x, RIGHT_LIMIT - w), b = { x0: x, y0: t.y - h / 2, x1: x + w, y1: t.y + h / 2 };
            if (x >= 0.01 && isFree(at.page, b)) { items.push({ ...base, id: `${q.questionId}:note:${c.criterionId}`, kind: 'note', page: at.page, fx: x, fy: t.y, w, h, placed: true, auto: true, hidden: false, text: c.note }); take(at.page, b); break; }
          }
        }
      }
    }

    const text = marks !== null && marks < q.maxMarks ? q.ai?.correction?.trim() : '';
    if (text) {
      const corr: LayoutItem = { ...base, id: `${q.questionId}:correction`, kind: 'correction', page: anchor?.page ?? 1, fx: 0, fy: 0, w: text.length * NOTE_CHAR, h: 0, placed: false, auto: true, hidden: false, text };
      if (anchor) {
        const aspect = aspectOf.get(anchor.page) ?? 1.414;
        corr.h = 0.028 / aspect;
        const tries = [
          { x: anchor.startX, y: anchor.last.y1 + corr.h * 0.75 },
          ...(mark.placed ? [{ x: mark.fx, y: mark.fy + mark.h / 2 + corr.h / 2 + 0.003 }] : []),
        ];
        for (const t of tries) {
          const x = Math.min(t.x, RIGHT_LIMIT - corr.w);
          const b = { x0: x, y0: t.y - corr.h / 2, x1: x + corr.w, y1: t.y + corr.h / 2 };
          if (x >= 0.01 && isFree(anchor.page, b)) { corr.fx = x; corr.fy = t.y; corr.placed = true; take(anchor.page, b); break; }
        }
      }
      items.push(corr);
    }
  }

  const aspect1 = aspectOf.get(1) ?? 1.414;
  const totalLabel = `${fmt(total.total)}/${fmt(total.maxTotal)}`;
  const tw = Math.max(0.09, totalLabel.length * 0.017 + 0.04);
  const th = 0.05 / aspect1;
  // The first corner of page 1 where the circle covers no writing: top right, top left, top centre, then bottom.
  const spots = [[RIGHT_LIMIT - tw / 2 - 0.01, 0.045], [tw / 2 + 0.03, 0.045], [0.5, 0.035], [RIGHT_LIMIT - tw / 2 - 0.01, 0.955], [tw / 2 + 0.03, 0.955]];
  const spot = spots.find(([x, y]) => isFree(1, { x0: x - tw / 2, x1: x + tw / 2, y0: y - th / 2, y1: y + th / 2 })) ?? spots[0];
  items.push({ id: 'total', kind: 'total', page: 1, fx: spot[0], fy: spot[1], w: tw, h: th, placed: doc.pages.length > 0, auto: true, hidden: false, label: totalLabel });

  // The teacher's own pen marks, drawn where they were placed.
  for (const m of result.pen ?? []) {
    if (!aspectOf.has(m.page)) continue;
    const box = { fx: Math.min(m.x0, m.x1), fy: Math.min(m.y0, m.y1), w: Math.abs(m.x1 - m.x0), h: Math.abs(m.y1 - m.y0) };
    const common = { id: `pen:${m.id}`, page: m.page, placed: true, auto: false, hidden: false, own: true };
    if (m.kind === 'tick' || m.kind === 'cross') items.push({ ...common, kind: 'stamp', fx: m.x0, fy: m.y0, w: SYMBOL, h: SYMBOL / (aspectOf.get(m.page) ?? 1.414), symbols: [m.kind] });
    else if (m.kind === 'note') items.push({ ...common, kind: 'note', fx: m.x0, fy: m.y0, w: (m.text ?? '').length * NOTE_CHAR, h: 0.024 / (aspectOf.get(m.page) ?? 1.414), text: m.text ?? '' });
    else if (m.kind === 'underline') items.push({ ...common, kind: 'underline', fx: box.fx, fy: box.fy + box.h, w: Math.max(0.01, box.w), h: 0.004 });
    else items.push({ ...common, kind: m.kind, ...box });
    if (m.colour) items[items.length - 1].colour = m.colour;
  }

  // Teacher adjustments win.
  for (const it of items) {
    const o = result.layout?.[it.id];
    if (!o) continue;
    if (o.hidden) { it.hidden = true; it.placed = false; it.auto = false; continue; }
    if (!aspectOf.has(o.page)) continue;
    it.page = o.page;
    it.fx = clamp01(o.fx);
    it.fy = clamp01(o.fy);
    if (!it.h) it.h = (it.kind === 'correction' ? 0.024 : SYMBOL * 1.25) / (aspectOf.get(o.page) ?? 1.414);
    it.placed = it.kind !== 'mark' || it.label !== '';
    it.auto = false;
  }
  return { pages, items };
}

// ── Page geometry for AI apps: where the writing is, in the page as displayed ────────────────────────────────────────────────────────────────────────
export interface PageBox { x0: number; y0: number; x1: number; y1: number }
export interface GeoElement { id: string; box: PageBox; usable: boolean; type: string; text: string; latex: string | null; crossedOut: boolean; uncertain: boolean; handwritten: boolean }
export interface PageGeometry { page: number; aspect: number; reliable: boolean; elements: GeoElement[] }

/** Every element's box as fractions of the page as displayed (upright, not deskewed), origin top-left: the same space as pen marks and the page image given to an AI app. */
export function elementBoxes(doc: DocumentResult): PageGeometry[] {
  return doc.pages.map((p) => {
    const size = p.source === 'recognition' ? preDeskewSize({ width: p.width, height: p.height, deskewDegrees: p.deskewDegrees }) : { width: p.width, height: p.height };
    const g = { width: p.width, height: p.height, deskewDegrees: p.deskewDegrees };
    const elements: GeoElement[] = p.elements.map((e) => {
      const r = e.region;
      const pts = p.source === 'recognition' ? [[r.x0, r.y0], [r.x1, r.y0], [r.x0, r.y1], [r.x1, r.y1]].map(([x, y]) => processedToViewed(x, y, g)) : [{ fx: r.x0 / 1000, fy: r.y0 / 1000 }, { fx: r.x1 / 1000, fy: r.y1 / 1000 }];
      const box = { x0: clamp01(Math.min(...pts.map((q) => q.fx))), y0: clamp01(Math.min(...pts.map((q) => q.fy))), x1: clamp01(Math.max(...pts.map((q) => q.fx))), y1: clamp01(Math.max(...pts.map((q) => q.fy))) };
      return { id: e.id, box, usable: p.source === 'recognition' && e.checks.region === 'ok' && box.x1 > box.x0 && box.y1 > box.y0, type: e.type, text: e.text, latex: e.latex ?? null, crossedOut: !!e.crossedOut, uncertain: e.uncertainty === 'high' || !!e.needsReview, handwritten: !!e.handwritten };
    });
    return { page: p.page, aspect: size.height / Math.max(1, size.width), reliable: p.source === 'recognition', elements };
  });
}

const area = (b: PageBox) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
export const overlapArea = (a: PageBox, b: PageBox) => area({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });
export const boxArea = area;

/** Where a mark can go without touching handwriting: the margins, the bands above and below the writing, and the gaps between lines. Largest first. */
export function freeSpace(writing: PageBox[]): Array<{ where: 'right_margin' | 'left_margin' | 'top' | 'bottom' | 'between_lines'; box: PageBox }> {
  const out: Array<{ where: 'right_margin' | 'left_margin' | 'top' | 'bottom' | 'between_lines'; box: PageBox }> = [];
  if (!writing.length) return [{ where: 'right_margin', box: { x0: 0.6, y0: 0.02, x1: 0.985, y1: 0.98 } }];
  const minX = Math.min(...writing.map((b) => b.x0)), maxX = Math.max(...writing.map((b) => b.x1)), minY = Math.min(...writing.map((b) => b.y0)), maxY = Math.max(...writing.map((b) => b.y1));
  if (0.985 - (maxX + 0.012) >= 0.05) out.push({ where: 'right_margin', box: { x0: maxX + 0.012, y0: 0.01, x1: 0.985, y1: 0.99 } });
  if (minX - 0.012 - 0.012 >= 0.05) out.push({ where: 'left_margin', box: { x0: 0.012, y0: 0.01, x1: minX - 0.012, y1: 0.99 } });
  if (minY - 0.01 >= 0.04) out.push({ where: 'top', box: { x0: 0.012, y0: 0.008, x1: 0.988, y1: minY - 0.01 } });
  if (0.992 - (maxY + 0.01) >= 0.04) out.push({ where: 'bottom', box: { x0: 0.012, y0: maxY + 0.01, x1: 0.988, y1: 0.992 } });
  const rows = [...writing].sort((a, b) => a.y0 - b.y0); let reach = rows[0].y1;
  for (const b of rows.slice(1)) { if (b.y0 - reach >= 0.03) out.push({ where: 'between_lines', box: { x0: minX, y0: reach + 0.004, x1: maxX, y1: b.y0 - 0.004 } }); reach = Math.max(reach, b.y1); }
  return out.sort((a, b) => area(b.box) - area(a.box)).slice(0, 14);
}
