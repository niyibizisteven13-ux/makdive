import type { DocumentResult } from '../documents/pipeline.js';

/**
 * The name and number a student wrote at the top of their paper ("Name: Uwase Aline", "Reg no: 2024/015",
 * "Amazina: …", "Nom : …"). Read from the transcription that marking already makes, so it costs no extra AI call.
 */
export interface PaperIdentity { name: string | null; id: string | null }

const NAME_LABEL = String.raw`(?:full\s+names?|student'?s?\s+names?|candidate'?s?\s+names?|names?|noms?(?:\s+et\s+pr[ée]noms?)?|pr[ée]noms?|amazina|izina)`;
const ID_LABEL = String.raw`(?:reg(?:istration)?\.?\s*(?:no|number|n[°o])\.?|student\s*(?:id|no|number)\.?|candidate\s*(?:id|no|number)\.?|index\s*(?:no|number)\.?|roll\s*(?:no|number)\.?|admission\s*(?:no|number)\.?|matricule|id\s*(?:no|number)?\.?|n[°o]\s*(?:d'?)?(?:inscription|matricule)?|nimero)`;
const OTHER_LABEL = String.raw`(?:class|classe|level|school|[ée]cole|date|subject|course|module|section|stream|ishuri|umwaka|year|signature|sign|marks?|total|score|teacher|${ID_LABEL}|${NAME_LABEL})`;
const LABEL_AT = (label: string) => new RegExp(String.raw`(?:^|[\s|,;(])${label}\s*[:.\-–=]\s*`, 'gi');

/** Values written after a label on one line, up to the next label. */
function valuesAfter(line: string, label: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(LABEL_AT(label))) {
    const rest = line.slice(m.index! + m[0].length);
    const next = new RegExp(String.raw`(?:^|[\s|,;(])${OTHER_LABEL}\s*[:.\-–=]`, 'i').exec(rest);
    out.push((next ? rest.slice(0, next.index) : rest).trim());
  }
  return out;
}

export function cleanName(raw: string): string | null {
  const v = raw.replace(/[_.…]{2,}/g, ' ').replace(/\s+/g, ' ').replace(/^[\s:,;\-–]+|[\s:,;\-–.]+$/g, '').trim();
  if (!v || /illegible|\?|\[|\d/.test(v)) return null;
  if (!/^[\p{L}][\p{L}'’.\- ]{1,59}$/u.test(v)) return null;
  if ((v.match(/\p{L}/gu) ?? []).length < 3) return null;
  return v;
}

export function cleanId(raw: string): string | null {
  const v = raw.replace(/\s+/g, '').replace(/[_.…]{2,}/g, '').replace(/^[:\-–.]+|[:\-–.,;]+$/g, '');
  if (!v || /illegible|\?/.test(v) || !/\d/.test(v)) return null;
  const id = v.replace(/[\/\\]/g, '-');
  return /^[A-Za-z0-9][\w.-]{1,39}$/.test(id) ? id.toUpperCase() : null;
}

/** Name and number from the top part of the first page; null for anything not written or not readable. */
export function identityFromPaper(result: Pick<DocumentResult, 'pages'>): PaperIdentity {
  const first = [...result.pages].sort((a, b) => a.page - b.page)[0];
  if (!first) return { name: null, id: null };
  const byId = new Map(first.elements.map((e) => [e.id, e]));
  const ordered = first.readingOrder.length ? first.readingOrder.map((id) => byId.get(id)!).filter(Boolean) : first.elements;
  // The header: upper part of the page, written before the answers start.
  const top = ordered.filter((e) => !e.crossedOut && (e.region?.y0 ?? 0) <= 450).slice(0, 12);
  let name: string | null = null;
  let id: string | null = null;
  for (const e of top) {
    for (const line of e.text.split(/\r?\n/)) {
      if (!name) for (const v of valuesAfter(line, NAME_LABEL)) { name = cleanName(v); if (name) break; }
      if (!id) for (const v of valuesAfter(line, ID_LABEL)) { id = cleanId(v); if (id) break; }
    }
    if (name && id) break;
  }
  return { name, id };
}

/** Ids made up by the platform or from a generic file name (STUDENT1, C001, Student_3_Page_1.jpg): the paper's own wins. */
export function isPlaceholderId(candidateId: string, identity: string): boolean {
  return identity === 'assigned' || (identity === 'filename' && /^(?:STUDENT|STD|S)\d{1,4}$/i.test(candidateId));
}


/**
 * Turns "whatever identifies the student on the paper" into a stable id and, when there is one, a name:
 *  - a registration, seat, candidate or index number ("REG 001", "2024/015", "Seat 14") becomes the id;
 *  - a name written with no number ("Alice Uwase") becomes a readable id (ALICE-UWASE) and is kept as the name;
 *  - a name and a number together keep the number as the id and the name as the name.
 * Nothing is guessed: anything that cannot be read as either returns null.
 */
export interface ResolvedIdentity { candidateId: string; candidateName: string | null; kind: 'number' | 'name' }
const slugName = (name: string) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
export function resolveIdentity(raw: string | null | undefined): ResolvedIdentity | null {
  const t = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 120); if (!t) return null;
  const words = t.match(/\p{L}{3,}/gu) ?? [];
  if (/\d/.test(t) && words.length <= 1) { const id = cleanId(t); return id ? { candidateId: id, candidateName: null, kind: 'number' } : null; }
  if (/\d/.test(t)) {
    const parts = t.split(' '); const numTok = parts.find((p) => /\d/.test(p)); const id = numTok ? cleanId(numTok) : null; const name = cleanName(parts.filter((p) => p !== numTok).join(' '));
    if (id) return { candidateId: id, candidateName: name, kind: 'number' };
    return null;
  }
  const name = cleanName(t); const slug = name ? slugName(name) : ''; return name && slug.length >= 3 ? { candidateId: slug, candidateName: name, kind: 'name' } : null;
}
/** The same person, however the name is written (case, accents, word order). */
export const sameName = (a?: string | null, b?: string | null) => { const n = (x?: string | null) => String(x ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' '); return !!n(a) && n(a) === n(b); };


// ── The test (examination) the paper says it is for ───────────────────────────────────────────────────────────────────────────────────────────────
/** A course code such as ECO2131 or "MTH 101": letters then digits, written together or with a space or dash. Returned without the separator, upper case. */
export function courseCodeOf(text: string | null | undefined): string | null {
  const m = /\b([A-Za-z]{2,4})[\s\-]?(\d{3,4}[A-Za-z]?)\b/.exec(String(text ?? '')); return m ? `${m[1]}${m[2]}`.toUpperCase() : null;
}
export const isGenericTitle = (t: string | null | undefined) => !t || /^(?:examination|exam|test|quiz|untitled|new (?:exam|test|examination)|marking)\b[\s\d.-]*$/i.test(t.trim());
const TEST_LABEL = String.raw`(?:exam(?:ination)?|test|quiz|assessment|module|course|subject|unit|paper|title|cat|epreuve|imbonerabushobozi)`;
const TEST_WORD = /\b(?:test|exam(?:ination)?|quiz|assessment|cat\b|continuous assessment|mid[\s-]?(?:semester|term|sem)|end[\s-]?of[\s-]?(?:semester|term)|final|resit|supplementary)/i;

export interface PaperTest { course: string | null; title: string | null }
/** The course code and test name written at the top of the first page ("ECO2131 Mathematics for Economists, Test 1"). Null when nothing like it is written. */
export function testFromPaper(result: Pick<DocumentResult, 'pages'>): PaperTest {
  const first = [...result.pages].sort((a, b) => a.page - b.page)[0]; if (!first) return { course: null, title: null };
  const byId = new Map(first.elements.map((e) => [e.id, e]));
  const ordered = first.readingOrder.length ? first.readingOrder.map((id) => byId.get(id)!).filter(Boolean) : first.elements;
  const lines = ordered.filter((e) => !e.crossedOut && (e.region?.y0 ?? 0) <= 450).slice(0, 14).flatMap((e) => e.text.split(/\r?\n/)).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  let course: string | null = null; let title: string | null = null;
  const clean = (v: string) => { const t = v.replace(/[_.…]{2,}/g, ' ').replace(/^[\s:,;\-–]+|[\s:,;\-–.]+$/g, '').replace(/\s+/g, ' ').trim(); return t.length >= 4 && t.length <= 120 && /\p{L}{3}/u.test(t) && !/illegible|\?/.test(t) && !/^\d+$/.test(t) ? t : null; };
  for (const l of lines) {
    if (/\b(?:names?|reg(?:istration)?|student|candidate|date|signature|marks?|score|total)\b\s*[:.\-–=]/i.test(l) && !courseCodeOf(l)) continue;
    const labelled = new RegExp(String.raw`(?:^|[\s|,;(])${TEST_LABEL}\s*[:\-–=]\s*(.+)$`, 'i').exec(l);
    if (!course) course = courseCodeOf(labelled?.[1] ?? l);
    if (!title) { const v = labelled ? clean(labelled[1]) : TEST_WORD.test(l) || courseCodeOf(l) ? clean(l) : null; if (v) title = v; }
    if (course && title) break;
  }
  return { course, title };
}
/** The same test, however it is written: the same course code, or the same title ignoring case and punctuation. */
export function sameTest(a: { title?: string | null; course?: string | null }, b: { title?: string | null; course?: string | null }): boolean {
  const ca = courseCodeOf(a.course) ?? courseCodeOf(a.title), cb = courseCodeOf(b.course) ?? courseCodeOf(b.title); const n = (t?: string | null) => String(t ?? '').toLowerCase().replace(/\b([a-z]{2,4})[\s-]?(\d{3,4}[a-z]?)\b/g, '$1$2').replace(/[^a-z0-9]+/g, ' ').trim();
  if (ca && cb) return ca === cb && (n(a.title) === n(b.title) || isGenericTitle(a.title) || isGenericTitle(b.title) || (n(a.title).includes(n(b.title)) || n(b.title).includes(n(a.title))));
  return !!n(a.title) && n(a.title) === n(b.title);
}
