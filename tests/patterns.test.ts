import test from 'node:test';
import assert from 'node:assert/strict';
import { commonMistakes, consistency, similarity, themeKey } from '../server/services/exams/patterns.ts';

const scheme: any = { totalMarks: 6, questions: [
  { id: 'Q1', number: '1', maxMarks: 4, marking: 'criteria', criteria: [{ id: 'A', description: 'Defines elasticity', marks: 2 }, { id: 'B', description: 'Applies the formula', marks: 2 }], levels: [], acceptedAnswers: [], alternativePaths: [] },
  { id: 'Q2', number: '2', maxMarks: 2, marking: 'criteria', criteria: [{ id: 'C', description: 'States the result', marks: 2 }], levels: [], acceptedAnswers: [], alternativePaths: [] },
] };
const q = (questionId: string, number: string, maxMarks: number, awarded: number, crit: Array<[string, number, number, string]>, answer: string, lost = ''): any => ({ questionId, number, maxMarks, override: null, confirmed: null, mappedElementIds: [], mappingFlags: [], history: [],
  ai: { awardedMarks: awarded, criterionResults: crit.map(([criterionId, awardedMarks, m, reason]) => ({ criterionId, awardedMarks, maxMarks: m, reason })), reviewFlags: [], evidenceQuotes: [], lostMarks: lost, feedback: '', answerAsRead: answer, answerFound: true } });
const res = (id: string, ...questions: any[]): any => ({ candidateId: id, submissionId: id, questions });

test('common mistakes: the criteria most often lost, with grouped reasons and examples, and no student writing', () => {
  const results = [
    res('R1', q('Q1', '1', 4, 2, [['A', 2, 2, 'ok'], ['B', 0, 2, 'Sign error in step 2']], 'x'), q('Q2', '2', 2, 2, [['C', 2, 2, 'ok']], 'y')),
    res('R2', q('Q1', '1', 4, 2, [['A', 2, 2, 'ok'], ['B', 0, 2, 'sign error in step 3']], 'x'), q('Q2', '2', 2, 0, [['C', 0, 2, 'No result stated']], 'y')),
    res('R3', q('Q1', '1', 4, 1, [['A', 0, 2, 'No definition'], ['B', 1, 2, 'Formula inverted']], 'x'), q('Q2', '2', 2, 2, [['C', 2, 2, 'ok']], 'y')),
  ];
  const out = commonMistakes(scheme, results);
  const q1 = out.find((x) => x.question === '1')!; assert.equal(q1.scripts, 3); assert.equal(q1.criteria[0].criterion, 'Applies the formula'); assert.equal(q1.criteria[0].lostBy, 3); assert.equal(q1.criteria[0].percentLost, 100);
  const top = q1.criteria[0].commonReasons[0]; assert.equal(top.scripts, 2, '"Sign error in step 2" and "sign error in step 3" are one mistake'); assert.deepEqual(top.examples.sort(), ['R1', 'R2']);
  assert.equal(q1.criteria[1].criterion, 'Defines elasticity'); assert.equal(q1.criteria[1].lostBy, 1);
  assert.equal(out.find((x) => x.question === '2')!.criteria[0].lostBy, 1); assert.equal(q1.averagePercent, 41.67);
  assert.equal(themeKey('Sign error in step 2'), themeKey('sign errors in step 9'));
});

test('consistency: near-identical answers with different marks are listed, different answers and small gaps are not', () => {
  const a = 'Price elasticity of demand measures the percentage change in quantity demanded divided by the percentage change in price so a value above one is elastic';
  const results = [
    res('R1', q('Q1', '1', 4, 4, [], a), q('Q2', '2', 2, 2, [], 'B')),
    res('R2', q('Q1', '1', 4, 1, [], a.replace('so a value', 'and a value')), q('Q2', '2', 2, 0, [], 'b')),
    res('R3', q('Q1', '1', 4, 4, [], 'Supply is the amount producers offer for sale at each price over a period of time and it slopes upward'), q('Q2', '2', 2, 2, [], 'C')),
    res('R4', q('Q1', '1', 4, 3, [], a), q('Q2', '2', 2, 2, [], 'B')),
  ];
  const out = consistency(scheme, results);
  const q1 = out.inconsistencies.filter((x) => x.question === '1'); assert.ok(q1.some((x) => [x.a.script, x.b.script].sort().join() === 'R1,R2' && x.markGap === 3), JSON.stringify(q1));
  assert.ok(q1.some((x) => [x.a.script, x.b.script].sort().join() === 'R2,R4'), 'a 2-mark gap on 4 marks is 50%'); assert.ok(!q1.some((x) => x.a.script === 'R3' || x.b.script === 'R3'), 'a different answer is not compared as similar');
  assert.ok(q1.some((x) => [x.a.script, x.b.script].sort().join() === 'R1,R4'), 'a 1-mark gap on 4 marks is 25%, above the 20% line');
  const q2 = out.inconsistencies.filter((x) => x.question === '2'); assert.equal(q2.length, 2, 'B, b and B: the two B answers each differ from b'); assert.equal(q2[0].similarity, 1); assert.ok(!consistency(scheme, results, { minGapPercent: 60 }).inconsistencies.some((x) => x.question === '1' && x.markGap < 2.4));
  assert.ok(similarity('a b c d e f g', 'a b c d e f g') === 1 && similarity('one two three four five six', 'red blue green pink grey gold') === 0);
});
