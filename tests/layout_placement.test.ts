import test from 'node:test';
import assert from 'node:assert/strict';
import { computeLayout } from '../server/services/exams/layout.ts';

const el = (id: string, y0: number, y1: number, x0 = 100, x1 = 600) => ({ id, type: 'paragraph', text: id, latex: null, table: null, region: { x0, y0, x1, y1 }, legibility: 'clear', uncertainSpans: [], crossedOut: false, handwritten: true, language: 'en', checks: { region: 'ok' }, signals: [], uncertainty: 'low', flags: [], needsReview: false });
const doc = (els: any[]): any => ({ pages: [{ page: 1, source: 'recognition', width: 1000, height: 1414, deskewDegrees: 0, transforms: [], quality: {}, elements: els, readingOrder: els.map((e) => e.id), languages: [], notes: [], needsReview: false }] });
const q = (n: string, ids: string[], marks: number, max = 2): any => ({ questionId: `Q${n}`, number: n, maxMarks: max, override: null, confirmed: null, mappedElementIds: ids, mappingFlags: [], history: [], ai: { awardedMarks: marks, criterionResults: [], evidenceElementIds: ids, reviewFlags: [], evidenceQuotes: [], lostMarks: '', feedback: '', answerFound: true } });
const res = (qs: any[]): any => ({ candidateId: 'R', questions: qs, layout: {}, pen: [] });
const overlap = (a: any, b: any) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
const boxOf = (m: any) => ({ x0: m.fx, x1: m.fx + m.w, y0: m.fy - m.h / 2, y1: m.fy + m.h / 2 });
const writingOf = (d: any) => d.pages[0].elements.map((e: any) => ({ x0: e.region.x0 / 1000, x1: e.region.x1 / 1000, y0: e.region.y0 / 1000, y1: e.region.y1 / 1000 }));

test('ordinary page (writing on the left): the mark sits in the right margin at the answer line, as before, with no arrow', () => {
  const d = doc([el('a', 100, 130), el('b', 200, 230)]); const l = computeLayout(d, res([q('1', ['a'], 2), q('2', ['b'], 1)]), { total: 3, maxTotal: 4 }); const m = l.items.filter((i) => i.kind === 'mark') as any[];
  assert.ok(m.every((x) => x.placed && !x.leader), JSON.stringify(m)); assert.ok(m[0].fx > 0.6 + 0.01 && m[0].fx < 0.7, `right of the writing (${m[0].fx})`); assert.ok(Math.abs(m[0].fy - 0.1) < 0.03, 'level with the answer line');
});

test('full-width writing: the mark goes into the nearest free space (gap, left margin) and is a smaller mark when needed, never over writing', () => {
  // edge-to-edge lines with a gap under each question
  const d = doc([el('a1', 100, 135, 20, 980), el('a2', 145, 180, 20, 980), el('b1', 300, 335, 20, 980), el('c1', 500, 535, 20, 980)]);
  const l = computeLayout(d, res([q('1', ['a1', 'a2'], 2), q('2', ['b1'], 1), q('3', ['c1'], 0)]), { total: 3, maxTotal: 6 }); const m = l.items.filter((i) => i.kind === 'mark') as any[]; const w = writingOf(d);
  assert.equal(m.filter((x) => x.placed).length, 3, JSON.stringify(m.map((x) => [x.number, x.placed])));
  for (const x of m) { assert.ok(!w.some((b: any) => overlap(boxOf(x), b)), `question ${x.number}'s mark covers no writing`); assert.ok(x.fx >= 0.005 && x.fx + x.w <= 0.995); }
  const first = m[0]; assert.ok(first.fy > 0.135 && first.fy < 0.2, `question 1's mark sits just under its answer (${first.fy.toFixed(3)})`);
});

test('no room beside the answer: the mark goes to the nearest free space and an arrow points from it to the writing, stopping short of the ink', () => {
  // answers packed edge to edge with no gaps at all, the free page is below
  const rows = Array.from({ length: 16 }, (_, i) => el(`r${i}`, 100 + i * 38, 100 + i * 38 + 36, 10, 990));
  const d = doc(rows); const l = computeLayout(d, res([q('1', ['r0', 'r1', 'r2', 'r3'], 2), q('2', ['r4', 'r5', 'r6', 'r7'], 1), q('3', ['r8', 'r9', 'r10', 'r11'], 0), q('4', ['r12', 'r13', 'r14', 'r15'], 2)]), { total: 5, maxTotal: 8 });
  const m = l.items.filter((i) => i.kind === 'mark') as any[]; const w = writingOf(d);
  assert.equal(m.filter((x) => x.placed).length, 4, 'all four are placed, not sent to the summary page');
  for (const x of m) {
    assert.ok(!w.some((b: any) => overlap(boxOf(x), b)), `question ${x.number}'s mark covers no writing`);
    const mine = w.slice(Number(x.number) * 4 - 4, Number(x.number) * 4); const b = boxOf(x); const gap = Math.min(...mine.map((t: any) => Math.hypot(Math.max(0, t.x0 - b.x1, b.x0 - t.x1), Math.max(0, t.y0 - b.y1, b.y0 - t.y1) * 1.414)));
    if (gap <= 0.03) continue; // right beside its answer
    assert.ok(x.how === 'arrow' || x.how === 'labelled', `question ${x.number} is ${gap.toFixed(2)} from its answer: it has an arrow or carries its question number (${x.how})`);
    if (x.how === 'labelled') assert.match(x.label, new RegExp(`^Q${x.number} `), 'the label names the question'); else { const t = x.leader; assert.ok(t.tx >= 0 && t.tx <= 1 && t.ty >= 0 && t.ty <= 1); const cx = Math.min(b.x1, Math.max(b.x0, t.tx)), cy = Math.min(b.y1, Math.max(b.y0, t.ty)); const others = w.filter((bb: any) => !mine.includes(bb)); for (let k = 1; k < 40; k++) { const px = cx + ((t.tx - cx) * k) / 40, py = cy + ((t.ty - cy) * k) / 40; assert.ok(!others.some((bb: any) => px > bb.x0 && px < bb.x1 && py > bb.y0 && py < bb.y1), `the arrow for question ${x.number} crosses no other writing`); } assert.ok(!w.some((bb: any) => t.tx > bb.x0 && t.tx < bb.x1 && t.ty > bb.y0 && t.ty < bb.y1), 'and ends outside the ink'); }
  }
  assert.ok(m.some((x) => x.how === 'arrow' || x.how === 'labelled'), 'on this packed page at least one mark could not sit beside its answer');
  for (let i = 0; i < m.length; i++) for (let j = i + 1; j < m.length; j++) assert.ok(!overlap(boxOf(m[i]), boxOf(m[j])), 'marks do not overlap each other');
});

test('a completely full page still reports the mark as unplaced (the summary page), rather than drawing over writing', () => {
  const rows = Array.from({ length: 63 }, (_, i) => el(`r${i}`, i * 16 - 1, i * 16 + 16, 0, 1000)); const d = doc(rows);
  const l = computeLayout(d, res([q('1', ['r10'], 2)]), { total: 2, maxTotal: 2 }); const m = (l.items.filter((i) => i.kind === 'mark') as any[])[0]; assert.equal(m.placed, false);
});

test('examiner codes: step marks read M1 / A0 / B1 from the kind of each criterion, with ECF when a mark follows an earlier error; plain marks stay the default', () => {
  const d = doc([el('w1', 100, 130), el('w2', 160, 190), el('w3', 220, 250)]);
  const qq: any = q('1', ['w1', 'w2', 'w3'], 2, 3); qq.ai.criterionResults = [
    { criterionId: 'C1', awardedMarks: 1, maxMarks: 1, reason: 'Correct method.', evidenceElementIds: ['w1'] },
    { criterionId: 'C2', awardedMarks: 0, maxMarks: 1, reason: 'Arithmetic slip.', evidenceElementIds: ['w2'] },
    { criterionId: 'C3', awardedMarks: 1, maxMarks: 1, reason: 'Follows from the earlier error (error carried forward).', evidenceElementIds: ['w3'] }];
  const codes = { C1: 'M', C2: 'A', C3: 'A' }; const coded = computeLayout(d, res([qq]), { total: 2, maxTotal: 3 }, codes).items.filter((i) => i.id.includes(':criterion:')).map((i) => i.label);
  assert.deepEqual(coded, ['M1', 'A0', 'A1 ECF']); const plain = computeLayout(d, res([qq]), { total: 2, maxTotal: 3 }).items.filter((i) => i.id.includes(':criterion:')).map((i) => i.label); assert.deepEqual(plain, ['1/1', '0/1', '1/1']);
});
