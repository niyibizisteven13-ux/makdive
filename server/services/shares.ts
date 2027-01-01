import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { OwnedRecord, OwnedRecordStore } from './storage/ownedRecordStore.js';
import type { Records, RecordEntry } from './records/service.js';
import type { ExamRecord } from './exams/types.js';
import { effectiveMarks } from './exams/results.js';

/**
 * Sharing results with students. A lecturer makes a link for one student, a few students or a whole class. The student opens it and says who
 * they are (registration number, name, or both, depending on what the lecturer chose), and sees only their own result. Only RELEASED results
 * can ever be seen. The link is long and unguessable; an extra check (a PIN, or name and number together) is a setting, not a default.
 */
export type Identity = 'either' | 'id' | 'name' | 'both';
export interface ShareShow { marks: boolean; questions: boolean; feedback: boolean; marked: boolean; original: boolean }
export interface ShareRecord extends OwnedRecord {
  token: string; examId: string; scope: 'class' | 'students'; students: string[]; identity: Identity; show: ShareShow;
  pin?: { salt: string; hash: string }; validUntil: string; revokedAt?: string; createdBy: string;
  opens: number; lastOpenedAt?: string; failed: number;
}
export class ShareError extends Error { constructor(public code: string, message: string, public status = 400) { super(message); } }

export const DEFAULT_SHOW: ShareShow = { marks: true, questions: true, feedback: true, marked: true, original: false };
const DAY = 86_400_000;
const normId = (s: unknown) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const normName = (s: unknown) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
const shareId = (token: string) => { const h = createHash('sha256').update(`share\u0000${token}`).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const safeEq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const hashPin = (pin: string, salt: string) => scryptSync(pin, salt, 32).toString('hex');

export interface SharesDeps {
  store: OwnedRecordStore<ShareRecord>; records: Records; exams: OwnedRecordStore<ExamRecord>; secret: string; baseUrl: () => string;
  profile?: (userId: string) => Promise<{ name?: string | null; institution?: string | null } | null>;
  now?: () => number;
}

export function createShares(deps: SharesDeps) {
  const now = deps.now ?? Date.now;
  const linkOf = (t: string) => `${deps.baseUrl().replace(/\/$/, '')}/s/${t}`;

  // ── Guessing protection: failed attempts are counted per link and per visitor, and both lock for a while. ─────────────────────────────
  const tries = new Map<string, number[]>(); const WINDOW = 10 * 60_000; const PER_VISITOR = 8; const PER_LINK = 60;
  const recent = (key: string) => { const t = (tries.get(key) ?? []).filter((x) => x > now() - WINDOW); tries.set(key, t); return t; };
  const locked = (id: string, ip: string) => recent(`v|${id}|${ip}`).length >= PER_VISITOR || recent(`l|${id}`).length >= PER_LINK;
  const fail = (id: string, ip: string) => { recent(`v|${id}|${ip}`).push(now()); recent(`l|${id}`).push(now()); if (tries.size > 20000) for (const [k, v] of tries) if (!v.some((x) => x > now() - WINDOW)) tries.delete(k); };

  const signView = (sid: string, reg: string, minutes = 30) => { const body = Buffer.from(JSON.stringify({ s: sid, r: reg, e: now() + minutes * 60_000 })).toString('base64url'); return `${body}.${createHmac('sha256', deps.secret).update(`view:${body}`).digest('base64url')}`; };
  const readView = (tok: string | undefined, sid: string): string | null => {
    if (!tok) return null; const [body, sig] = tok.split('.'); if (!body || !sig) return null;
    if (!safeEq(sig, createHmac('sha256', deps.secret).update(`view:${body}`).digest('base64url'))) return null;
    try { const v = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { s: string; r: string; e: number }; return v.s === sid && v.e > now() ? v.r : null; } catch { return null; }
  };

  const summary = async (s: ShareRecord) => {
    const exam = await deps.exams.get(s.examId, s.ownerId);
    return { id: s.id, examId: s.examId, examTitle: exam?.title ?? 'Examination', course: exam?.course ?? null, scope: s.scope, students: s.students, identity: s.identity, show: s.show, pin: !!s.pin,
      validUntil: s.validUntil, expired: Date.parse(s.validUntil) < now(), revoked: !!s.revokedAt, opens: s.opens, lastOpenedAt: s.lastOpenedAt ?? null, createdAt: s.createdAt, link: linkOf(s.token) };
  };

  async function create(userId: string, input: { examId: string; students?: string[]; identity?: Identity; show?: Partial<ShareShow>; pin?: string; days?: number; until?: string }) {
    const exam = await deps.exams.get(input.examId, userId); if (!exam) throw new ShareError('NOT_FOUND', 'No such examination.', 404);
    const regs = [...new Set((input.students ?? []).map((r) => String(r).trim()).filter(Boolean))].slice(0, 2000);
    const until = input.until ? Date.parse(input.until) : now() + Math.max(1, Math.min(365, Math.round(input.days ?? 7))) * DAY;
    if (!Number.isFinite(until) || until <= now()) throw new ShareError('BAD_EXPIRY', 'Choose an expiry date in the future.');
    if (until > now() + 366 * DAY) throw new ShareError('BAD_EXPIRY', 'A link can last at most a year. Make a new one after that.');
    if (input.pin !== undefined && input.pin !== '' && !/^[\w\- ]{4,20}$/.test(input.pin)) throw new ShareError('BAD_PIN', 'A PIN is 4 to 20 letters or digits.');
    const token = randomBytes(32).toString('base64url'); const salt = randomBytes(12).toString('hex');
    const rec = await deps.store.put(shareId(token), userId, {
      token, examId: input.examId, scope: regs.length ? 'students' : 'class', students: regs, identity: input.identity ?? 'either', show: { ...DEFAULT_SHOW, ...(input.show ?? {}) }, createdBy: userId,
      ...(input.pin ? { pin: { salt, hash: hashPin(input.pin, salt) } } : {}), validUntil: new Date(until).toISOString(), opens: 0, failed: 0,
    } as Omit<ShareRecord, keyof OwnedRecord>);
    return summary(rec);
  }
  const mine = async (userId: string, id: string) => { const r = await deps.store.get(id, userId); if (!r) throw new ShareError('NOT_FOUND', 'No such link.', 404); return r; };
  const list = async (userId: string, examId?: string) => Promise.all((await deps.store.list(userId, 500)).filter((s) => !examId || s.examId === examId).map(summary));
  async function revoke(userId: string, id: string) { await mine(userId, id); await deps.store.update(id, userId, (s) => { s.revokedAt = new Date(now()).toISOString(); }); return { revoked: true }; }
  async function extend(userId: string, id: string, days: number) {
    await mine(userId, id); const until = now() + Math.max(1, Math.min(365, Math.round(days))) * DAY;
    const r = await deps.store.update(id, userId, (s) => { s.validUntil = new Date(until).toISOString(); delete s.revokedAt; }); return summary(r!);
  }
  async function remove(userId: string, id: string) { await mine(userId, id); await deps.store.delete(id, userId); return { removed: true }; }

  // ── The student's side (no sign-in) ────────────────────────────────────────────────────────────────────────────────────────────
  async function resolve(token: string): Promise<ShareRecord> {
    const s = await deps.store.getUnscoped(shareId(String(token).slice(0, 80)));
    if (!s || !safeEq(s.token, String(token))) throw new ShareError('NOT_FOUND', 'This link does not exist.', 404);
    if (s.revokedAt) throw new ShareError('REVOKED', 'This link was switched off by your lecturer.', 410);
    if (Date.parse(s.validUntil) < now()) throw new ShareError('EXPIRED', 'This link has expired. Ask your lecturer for a new one.', 410);
    return s;
  }
  async function info(token: string) {
    const s = await resolve(token); const exam = await deps.exams.get(s.examId, s.ownerId); const prof = await deps.profile?.(s.ownerId).catch(() => null);
    const idLabel = (await deps.records.idLabelOf(s.ownerId, s.examId)) ?? 'Registration number';
    return { title: exam?.title ?? 'Examination', course: exam?.course ?? null, lecturer: prof?.name ?? null, institution: prof?.institution ?? null, identity: s.identity, idLabel, needsPin: !!s.pin, validUntil: s.validUntil, show: s.show };
  }

  async function open(token: string, input: { id?: string; name?: string; pin?: string }, ip: string) {
    const s = await resolve(token);
    if (locked(s.id, ip)) throw new ShareError('LOCKED', 'Too many tries. Wait ten minutes and try again.', 429);
    const refuse = async (code: string, msg: string, status = 404): Promise<never> => { fail(s.id, ip); await new Promise((r) => setTimeout(r, 250)); throw new ShareError(code, msg, status); };
    if (s.pin) { const ok = typeof input.pin === 'string' && safeEq(hashPin(input.pin.trim(), s.pin.salt), s.pin.hash); if (!ok) await refuse('NOT_FOUND', input.pin ? 'That PIN is not right.' : 'Enter the PIN your lecturer gave you.', 403); }
    const wantId = normId(input.id), wantName = normName(input.name);
    const needId = s.identity === 'id' || s.identity === 'both', needName = s.identity === 'name' || s.identity === 'both';
    if ((needId && !wantId) || (needName && !wantName) || (s.identity === 'either' && !wantId && !wantName)) throw new ShareError('MISSING', s.identity === 'both' ? 'Enter your number and your name.' : 'Enter who you are to see your result.', 400);
    const rows = (await deps.records.forExam(s.ownerId, s.examId)).filter((r) => !s.students.length || s.students.some((x) => normId(x) === normId(r.registrationNumber)));
    const byId = wantId && s.identity !== 'name' ? rows.filter((r) => normId(r.registrationNumber) === wantId) : [];
    const byName = wantName && s.identity !== 'id' ? rows.filter((r) => r.name && normName(r.name) === wantName) : [];
    let hit: typeof rows;
    if (s.identity === 'both') hit = byId.filter((r) => byName.includes(r));
    else if (s.identity === 'id') hit = byId; else if (s.identity === 'name') hit = byName; else hit = wantId ? byId : byName;
    if (hit.length > 1) await refuse('AMBIGUOUS', 'More than one student has that name. Use your number instead.', 409);
    if (!hit.length) await refuse('NOT_FOUND', 'We could not find that. Check it and try again.');
    const row = hit[0];
    await deps.store.update(s.id, s.ownerId, (x) => { x.opens++; x.lastOpenedAt = new Date(now()).toISOString(); });
    if (!row.entry.published) return { released: false, student: { id: row.registrationNumber, name: row.name }, message: 'Your result has not been released yet. Try again later.' };
    return { released: true, ...(await resultOf(s, row)), view: signView(s.id, row.registrationNumber) };
  }

  async function resultOf(s: ShareRecord, row: { registrationNumber: string; name: string | null; entry: RecordEntry }) {
    const e = row.entry; const exam = await deps.exams.get(s.examId, s.ownerId); const res = exam?.results[e.submissionId];
    const idLabel = e.idLabel ?? 'Registration number';
    const questions = s.show.questions ? e.questions.map((q) => {
      const r = res?.questions.find((x) => x.number === q.number);
      // Feedback is shown only where the lecturer did not change the mark: after a change, the AI's words may no longer match it.
      const feedback = s.show.feedback && r && !r.override ? { text: r.ai?.feedback ?? null, lost: r.ai?.lostMarks || null } : null;
      return { number: q.number, marks: r ? effectiveMarks(r) : q.marks, maxMarks: q.maxMarks, feedback };
    }) : null;
    const pages = async (which: 'marked' | 'original') => (which === 'marked' ? s.show.marked && e.files?.markedId : s.show.original && e.files?.originalId) ? deps.records.pageCountOf(s.ownerId, row.registrationNumber, e.entryId, which).catch(() => 0) : 0;
    return { exam: { title: e.examTitle, course: e.course, date: e.examDate }, student: { id: row.registrationNumber, idLabel, name: row.name },
      ...(s.show.marks ? { total: e.total, maxTotal: e.maxTotal, percent: e.percent, grade: e.grade, passed: e.passed } : {}), questions,
      papers: { marked: await pages('marked'), original: await pages('original') }, releasedAt: e.releasedAt };
  }

  /** One page picture of the student's own paper. The view token proves the student passed the identity step for this link, and names the only student it opens. */
  async function page(token: string, view: string | undefined, which: 'marked' | 'original', n: number) {
    const s = await resolve(token); const reg = readView(view, s.id); if (!reg) throw new ShareError('NOT_ALLOWED', 'Open your result again.', 403);
    if (!(which === 'marked' ? s.show.marked : s.show.original)) throw new ShareError('NOT_ALLOWED', 'This paper is not shared.', 403);
    if (s.students.length && !s.students.some((x) => normId(x) === normId(reg))) throw new ShareError('NOT_ALLOWED', 'Not allowed.', 403);
    const row = (await deps.records.forExam(s.ownerId, s.examId)).find((r) => r.registrationNumber === reg); if (!row || !row.entry.published) throw new ShareError('NOT_FOUND', 'Not available.', 404);
    return deps.records.pageImage(s.ownerId, reg, row.entry.entryId, which, n);
  }

  return { create, list, revoke, extend, remove, info, open, page, linkOf, _tries: tries };
}
export type Shares = ReturnType<typeof createShares>;
