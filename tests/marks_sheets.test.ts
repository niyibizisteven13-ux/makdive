import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { marksCsv, marksWorkbook, fillClassList, type SheetRow, type SheetMeta } from '../server/services/records/sheets.ts';

const rows: SheetRow[] = [
  { id: 'REG001', name: 'Alice Uwase', marks: 17, maxMarks: 20, percent: 85, grade: 'A', passed: true, status: 'Released' },
  { id: 'REG002', name: 'Bob Mugisha', marks: 9.5, maxMarks: 20, percent: 47.5, grade: 'F', passed: false, status: 'Provisional' },
  { id: 'REG003', name: '=HYPERLINK("http://evil.example")', marks: null, maxMarks: 20, percent: null, grade: '', passed: null, status: 'Not marked yet' },
];
const meta = (idLabel = 'Registration number'): SheetMeta => ({ examTitle: 'Microeconomics final', course: 'ECON 201', idLabel, date: '2027-01-01T10:00:00Z', lecturer: 'Dr Test', institution: 'Test University' });
const read = async (buf: Buffer) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any); return wb; };

test('the marks CSV uses the school\u2019s own word for the identifier, has names only when asked, and cannot run a formula', () => {
  const csv = marksCsv(rows, meta('Student number'), { names: true });
  assert.match(csv, /^\ufeff"Student number","Name","Marks","Out of","Percent","Grade","Result","Status"/);
  assert.match(csv, /"REG001","Alice Uwase",17,20,85,"A","Pass","Released"/); assert.match(csv, /"REG002","Bob Mugisha",9.5,20,47.5,"F","Fail","Provisional"/);
  assert.ok(!csv.includes('"=HYPERLINK') && csv.includes(`"'=HYPERLINK`), 'text that starts with = is made plain text');
  assert.ok(!/"Name"/.test(marksCsv(rows, meta(), { names: false })), 'no names column when names are off');
});

test('the marks workbook has a heading block, the chosen identifier heading, and one row per student', async () => {
  const wb = await read(await marksWorkbook(rows, meta('National ID'), { names: true })); const ws = wb.getWorksheet('Marks')!;
  assert.match(String(ws.getCell('A1').value), /ECON 201 \u00b7 Microeconomics final/); assert.match(String(ws.getCell('A2').value), /Dr Test \u00b7 Test University/);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((c) => String(ws.getRow(5).getCell(c).value)), ['National ID', 'Name', 'Marks', 'Out of', 'Percent', 'Grade', 'Result', 'Status']);
  assert.equal(ws.getRow(6).getCell(3).value, 17); assert.equal(ws.getRow(7).getCell(3).value, 9.5); assert.equal(ws.getRow(8).getCell(3).value, null);
  assert.ok(String(ws.getRow(8).getCell(2).value).startsWith("'="), 'no formula from a name');
});

async function classList(header: string[], data: string[][], title = true) {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Class'); wb.addWorksheet('Notes').getCell('A1').value = 'keep me';
  if (title) { ws.getCell('A1').value = 'ECON 201 - Group A'; ws.addRow([]); }
  ws.addRow(header); data.forEach((d) => ws.addRow(d)); return Buffer.from(await wb.xlsx.writeBuffer());
}

test('fill my class list (Excel): matched by registration number however it is typed, the list\u2019s own layout and other sheets stay', async () => {
  const file = await classList(['No.', 'Reg No', 'Student Name', 'Marks'], [['1', ' reg-001 ', 'Uwase Alice', ''], ['2', 'REG 002', 'Someone', ''], ['3', 'REG999', 'Stranger', '']]);
  const out = await fillClassList(file, 'group-a.xlsx', rows);
  assert.equal(out.filled, 2); assert.deepEqual(out.notInYourList, ['REG999']); assert.equal(out.matchedBy, 'id'); assert.equal(out.idColumn, 'Reg No'); assert.equal(out.marksColumn, 'Marks'); assert.equal(out.created, false);
  const wb = await read(out.file); const ws = wb.getWorksheet('Class')!;
  assert.equal(ws.getCell('A1').value, 'ECON 201 - Group A', 'title rows above the heading are untouched');
  assert.deepEqual([4, 5].map((r) => ws.getRow(r).getCell(4).value), [17, 9.5]); assert.ok(!ws.getRow(6).getCell(4).value, 'a student who is not in Makdive gets no mark'); assert.equal(wb.getWorksheet('Notes')!.getCell('A1').value, 'keep me');
  assert.equal(out.filename, 'group-a-with-marks.xlsx');
});

test('fill my class list falls back to the name when the list has no matching number, and adds a Marks column when there is none', async () => {
  const file = await classList(['Student Name', 'Reg No'], [['Alice  UWASE', ''], ['bob mugisha', 'x-unknown']], false);
  const out = await fillClassList(file, 'names.xlsx', rows);
  assert.equal(out.filled, 2); assert.equal(out.matchedBy, 'name'); assert.equal(out.created, true); assert.equal(out.marksColumn, 'Marks');
  const ws = (await read(out.file)).getWorksheet('Class')!; assert.equal(ws.getCell('C1').value, 'Marks'); assert.deepEqual([2, 3].map((r) => ws.getRow(r).getCell(3).value), [17, 9.5]);
});

test('fill my class list works on CSV, reports papers that are not in the list, and never invents a mark', async () => {
  const csv = 'Reg No;Name;Score\r\nREG001;Alice;\r\nREG003;Carol;\r\n';
  const out = await fillClassList(Buffer.from(csv), 'list.csv', rows);
  assert.equal(out.mime, 'text/csv; charset=utf-8'); assert.equal(out.filled, 1, 'REG003 has no marks yet, so its cell stays empty');
  const text = out.file.toString('utf8'); assert.match(text, /"REG001","Alice","17"/); assert.match(text, /"REG003","Carol",""/);
  assert.deepEqual(out.notInMakdive, ['REG002'], 'a marked paper that is not on the uploaded list is reported');
});

test('a file with no recognisable heading is refused with a clear message', async () => {
  await assert.rejects(fillClassList(Buffer.from('foo,bar\r\n1,2\r\n'), 'x.csv', rows), (e: any) => e.code === 'NO_HEADER' && /Reg No/.test(e.message));
});
