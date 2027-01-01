import ExcelJS from 'exceljs';

/**
 * Marks sheets for any destination: a clean Excel or CSV of an exam's results, and "fill my class list": the lecturer uploads the list their
 * own system gave them (CAMIS, Moodle, Canvas, the registry) and gets the same file back with the marks filled in, ready to upload or copy.
 * No connection to the other system is needed, so it works with systems that have no public API.
 */
export interface SheetRow { id: string; name: string | null; marks: number | null; maxMarks: number; percent: number | null; grade: string; passed: boolean | null; status: string }
export interface SheetMeta { examTitle: string; course: string | null; idLabel: string; date: string; lecturer?: string | null; institution?: string | null }

const clean = (s: string) => s.replace(/[\u0000-\u001f]/g, ' ').trim();
/** Spreadsheet programs run text that starts with = + - @ as a formula: mark such text as plain text. */
const safe = (v: string) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
const num = (v: number | null) => (v === null ? '' : String(Math.round(v * 100) / 100));
export const normId = (s: unknown) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const normName = (s: unknown) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

export function marksCsv(rows: SheetRow[], meta: SheetMeta, opts: { names: boolean }): string {
  const q = (v: string) => `"${safe(clean(v)).replace(/"/g, '""')}"`;
  const head = [meta.idLabel, ...(opts.names ? ['Name'] : []), 'Marks', 'Out of', 'Percent', 'Grade', 'Result', 'Status'];
  const lines = [head.map(q).join(',')];
  for (const r of rows) lines.push([q(r.id), ...(opts.names ? [q(r.name ?? '')] : []), num(r.marks), String(r.maxMarks), num(r.percent), q(r.grade), q(r.passed === null ? '' : r.passed ? 'Pass' : 'Fail'), q(r.status)].join(','));
  return '\ufeff' + lines.join('\r\n') + '\r\n'; // the BOM makes Excel read accents correctly
}

export async function marksWorkbook(rows: SheetRow[], meta: SheetMeta, opts: { names: boolean }): Promise<Buffer> {
  const wb = new ExcelJS.Workbook(); wb.creator = 'Makdive'; wb.created = new Date();
  const ws = wb.addWorksheet('Marks', { views: [{ state: 'frozen', ySplit: 5 }] });
  const cols = [meta.idLabel, ...(opts.names ? ['Name'] : []), 'Marks', 'Out of', 'Percent', 'Grade', 'Result', 'Status'];
  ws.getCell('A1').value = safe(clean(`${meta.course ? meta.course + ' · ' : ''}${meta.examTitle}`)); ws.getCell('A1').font = { bold: true, size: 15 };
  ws.getCell('A2').value = clean(`${meta.date.slice(0, 10)}${meta.lecturer ? ' · ' + meta.lecturer : ''}${meta.institution ? ' · ' + meta.institution : ''}`); ws.getCell('A2').font = { color: { argb: 'FF6E6E73' } };
  ws.getCell('A3').value = 'Marks are provisional until the lecturer has released them in Makdive.'; ws.getCell('A3').font = { italic: true, size: 9, color: { argb: 'FF6E6E73' } };
  const header = ws.getRow(5); cols.forEach((c, i) => { const cell = header.getCell(i + 1); cell.value = c; cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1D1D1F' } }; cell.alignment = { vertical: 'middle' }; });
  header.height = 22;
  rows.forEach((r, k) => {
    const row = ws.getRow(6 + k); let c = 1;
    row.getCell(c++).value = safe(clean(r.id)); if (opts.names) row.getCell(c++).value = safe(clean(r.name ?? ''));
    row.getCell(c++).value = r.marks === null ? null : Math.round(r.marks * 100) / 100; row.getCell(c++).value = r.maxMarks;
    row.getCell(c++).value = r.percent === null ? null : Math.round(r.percent * 10) / 10; row.getCell(c++).value = r.grade; row.getCell(c++).value = r.passed === null ? '' : r.passed ? 'Pass' : 'Fail'; row.getCell(c++).value = r.status;
    if (k % 2) row.eachCell((cell) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F5F7' } }; });
  });
  ws.columns.forEach((col, i) => { col.width = i === 0 ? 24 : cols[i] === 'Name' ? 30 : cols[i] === 'Status' ? 16 : 12; });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ── Fill my class list ────────────────────────────────────────────────────────────────────────────────────────────────
export interface FillResult { file: Buffer; filename: string; mime: string; filled: number; notInMakdive: string[]; notInYourList: string[]; matchedBy: 'id' | 'name' | 'both' | 'none'; idColumn: string | null; marksColumn: string; created: boolean }
const ID_STRONG = /reg(istration)?|student.?(no|number|id|code)|matric|index|candidate|national|\bnid\b|roll/i;
const ID_WEAK = /^(id|code|no\.?|number|#|student)$/i;
const ID_HEAD = new RegExp(`${ID_STRONG.source}|${ID_WEAK.source}`, 'i');
const NAME_HEAD = /name|names|student name|full name|izina/i;
const MARK_HEAD = /^(marks?|score|scores|total|mark out|ca|cat|exam|final|points|grade|amanota)\b|marks?$/i;

function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cur = ''; let q = false; const t = text.replace(/^\ufeff/, '');
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ',' || ch === ';' || ch === '\t') { row.push(cur); cur = ''; } else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; } else if (ch !== '\r') cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
const toCsv = (rows: string[][]) => '\ufeff' + rows.map((r) => r.map((v) => `"${safe(v).replace(/"/g, '""')}"`).join(',')).join('\r\n') + '\r\n';
const cellText = (v: ExcelJS.CellValue): string => (v === null || v === undefined ? '' : typeof v === 'object' ? ('text' in v ? String((v as { text: unknown }).text) : 'result' in v ? String((v as { result: unknown }).result ?? '') : 'richText' in v ? (v as { richText: Array<{ text: string }> }).richText.map((x) => x.text).join('') : '') : String(v));

export async function fillClassList(input: Buffer, filename: string, rows: SheetRow[], opts: { marksHeader?: string } = {}): Promise<FillResult> {
  const isCsv = /\.(csv|txt)$/i.test(filename);
  const byId = new Map(rows.map((r) => [normId(r.id), r])); const byName = new Map(rows.filter((r) => r.name).map((r) => [normName(r.name), r]));
  let grid: string[][]; let wb: ExcelJS.Workbook | null = null; let ws: ExcelJS.Worksheet | null = null;
  if (isCsv) grid = parseCsv(input.toString('utf8'));
  else {
    wb = new ExcelJS.Workbook(); await wb.xlsx.load(input as unknown as ExcelJS.Buffer); ws = wb.worksheets.find((s) => s.rowCount > 0) ?? null;
    if (!ws) throw Object.assign(new Error('The file has no rows.'), { code: 'EMPTY_SHEET' });
    grid = []; ws.eachRow({ includeEmpty: true }, (row, n) => { const vals: string[] = []; for (let c = 1; c <= Math.max(ws!.columnCount, 1); c++) vals.push(cellText(row.getCell(c).value)); grid[n - 1] = vals; });
    for (let i = 0; i < grid.length; i++) grid[i] ??= [];
  }
  // The header row is the first of the first 15 rows that has a name or id style heading.
  let h = -1; for (let i = 0; i < Math.min(15, grid.length); i++) if (grid[i].some((c) => ID_HEAD.test(c.trim()) || NAME_HEAD.test(c.trim()))) { h = i; break; }
  if (h < 0) throw Object.assign(new Error('I could not find a heading row with a registration number or name column. Keep the headings of your class list (for example "Reg No" and "Name").'), { code: 'NO_HEADER' });
  const head = grid[h].map((c) => c.trim());
  const idCol = (() => { const strong = head.findIndex((c) => ID_STRONG.test(c) && !NAME_HEAD.test(c)); return strong >= 0 ? strong : head.findIndex((c) => ID_WEAK.test(c.trim())); })(); const nameCol = head.findIndex((c) => NAME_HEAD.test(c));
  if (idCol < 0 && nameCol < 0) throw Object.assign(new Error('No registration number or name column found.'), { code: 'NO_KEY' });
  let markCol = opts.marksHeader ? head.findIndex((c) => c.toLowerCase() === opts.marksHeader!.toLowerCase()) : head.findIndex((c, i) => i !== idCol && i !== nameCol && MARK_HEAD.test(c));
  let created = false; if (markCol < 0) { markCol = head.length; created = true; head.push(opts.marksHeader || 'Marks'); grid[h] = head; }
  const seen = new Set<string>(); let filled = 0; let usedId = false, usedName = false; const notInYourList: string[] = [];
  for (let i = h + 1; i < grid.length; i++) {
    const r = grid[i]; if (!r || r.every((c) => !String(c).trim())) continue;
    const idRaw = idCol >= 0 ? r[idCol] : ''; const nameRaw = nameCol >= 0 ? r[nameCol] : '';
    let m = idRaw && normId(idRaw) ? byId.get(normId(idRaw)) : undefined; if (m) usedId = true;
    if (!m && nameRaw && normName(nameRaw)) { m = byName.get(normName(nameRaw)); if (m) usedName = true; }
    if (!m) { notInYourList.push(String(idRaw || nameRaw).trim()); continue; }
    while (r.length <= markCol) r.push('');
    if (m.marks !== null) { r[markCol] = num(m.marks); filled++; seen.add(normId(m.id)); }
  }
  const notInMakdive = rows.filter((r) => r.marks !== null && !seen.has(normId(r.id))).map((r) => r.id);
  const stem = filename.replace(/\.[^.]+$/, '').replace(/[^\w.\- ]/g, '_').slice(0, 80) || 'class-list';
  const matchedBy = usedId && usedName ? 'both' : usedId ? 'id' : usedName ? 'name' : 'none';
  const idColumn = idCol >= 0 ? head[idCol] : null; const marksColumn = head[markCol];
  if (isCsv) return { file: Buffer.from(toCsv(grid), 'utf8'), filename: `${stem}-with-marks.csv`, mime: 'text/csv; charset=utf-8', filled, notInMakdive, notInYourList, matchedBy, idColumn, marksColumn, created };
  // Excel: write values into the uploaded workbook itself, so the lecturer's own layout, styles and other sheets stay.
  const rowsByNumber = grid; const sheet = ws!;
  if (created) sheet.getRow(h + 1).getCell(markCol + 1).value = marksColumn;
  for (let i = h + 1; i < rowsByNumber.length; i++) { const v = rowsByNumber[i]?.[markCol]; if (v !== undefined && v !== '') { const n = Number(v); sheet.getRow(i + 1).getCell(markCol + 1).value = Number.isFinite(n) ? n : v; } }
  return { file: Buffer.from(await wb!.xlsx.writeBuffer()), filename: `${stem}-with-marks.xlsx`, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filled, notInMakdive, notInYourList, matchedBy, idColumn, marksColumn, created };
}
