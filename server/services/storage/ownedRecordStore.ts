import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { CryptoError, decrypt, encrypt, isEncrypted, rewrap, type Keyring } from '../security/crypto.js';
import { keyring } from '../security/config.js';

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface OwnedRecord { id: string; ownerId: string; createdAt: string; updatedAt: string; expiresAt: string }

/**
 * Small disk-backed JSON store where every record belongs to one user.
 * get/update return null for other users' records, so ids cannot be probed.
 */
export class OwnedRecordStore<T extends OwnedRecord> {
  private dir: string;
  /** Called after every successful write (create, put, update). Lets other parts react to a change without polling. Never throws into the writer. */
  onWrite?: (rec: T) => void;

  private ring: () => Keyring;
  constructor(dir: string, private ttlMs = 90 * 24 * 60 * 60 * 1000, ring?: () => Keyring) {
    this.dir = path.resolve(dir); this.ring = ring ?? keyring;
  }

  /** Every record is encrypted at rest when a master key is configured (names, marks, everything); plain records from before are still read, and sealed by security:encrypt. */
  private sealRec(id: string, json: string): Buffer { const r = this.ring(); return r.current ? encrypt(Buffer.from(json), r, `record:${id}`) : Buffer.from(json); }
  private parseRec<R = T>(id: string, raw: Buffer): R { return JSON.parse((isEncrypted(raw) ? decrypt(raw, this.ring(), `record:${id}`) : raw).toString('utf8')) as R; }
  private async readRec<R = T>(id: string): Promise<R> { return this.parseRec<R>(id, await fs.readFile(this.file(id))); }

  private file(id: string) {
    if (!ID_RE.test(id)) throw new Error('invalid id');
    return path.join(this.dir, `${id}.json`);
  }

  private async write(rec: T) {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const f = this.file(rec.id);
    const tmp = `${f}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, this.sealRec(rec.id, JSON.stringify(rec)), { mode: 0o600 });
    await fs.rename(tmp, f);
    try { this.onWrite?.(rec); } catch { /* a listener must never break a save */ }
  }

  async create(ownerId: string, data: Omit<T, keyof OwnedRecord>): Promise<T> {
    const now = new Date();
    const rec = { ...data, id: randomUUID(), ownerId, createdAt: now.toISOString(), updatedAt: now.toISOString(), expiresAt: new Date(now.getTime() + this.ttlMs).toISOString() } as T;
    await this.write(rec);
    return rec;
  }

  /**
   * Creates or replaces the record with a caller-chosen id (e.g. the job id), so a job handler that is
   * re-run after a crash overwrites its own record instead of creating a duplicate. Refuses another owner's id.
   */
  async put(id: string, ownerId: string, data: Omit<T, keyof OwnedRecord>): Promise<T> {
    if (!ID_RE.test(id)) throw new Error('invalid id');
    let createdAt = new Date().toISOString();
    try {
      const existing = await this.readRec(id);
      if (existing.ownerId !== ownerId) throw new Error('record belongs to another user');
      createdAt = existing.createdAt;
    } catch (e) {
      if ((e as Error).message === 'record belongs to another user' || e instanceof CryptoError) throw e;
    }
    const now = new Date();
    const rec = { ...data, id, ownerId, createdAt, updatedAt: now.toISOString(), expiresAt: new Date(now.getTime() + this.ttlMs).toISOString() } as T;
    await this.write(rec);
    return rec;
  }

  async get(id: string, ownerId: string): Promise<T | null> {
    if (!ID_RE.test(id)) return null;
    try {
      const rec = await this.readRec(id);
      if (rec.ownerId !== ownerId || Date.parse(rec.expiresAt) < Date.now()) return null;
      return rec;
    } catch (e) {
      if (e instanceof CryptoError) throw e; // a record that fails its integrity check is not "missing": it was altered or its key is gone, and must not pass silently
      return null;
    }
  }

  /**
   * Changes happen one at a time per record: a class handing in together would otherwise read the same version,
   * each add their own work, and the last write would erase the others. The lock works inside this process (a
   * queue) and between servers sharing the folder (an exclusive lock file that is cleared if its owner died).
   */
  private tails = new Map<string, Promise<unknown>>();
  private async locked<R>(id: string, fn: () => Promise<R>): Promise<R> {
    const before = this.tails.get(id) ?? Promise.resolve();
    let done!: () => void;
    const mine = new Promise<void>((r) => { done = r; });
    const tail = before.then(() => mine);
    this.tails.set(id, tail);
    await before.catch(() => undefined);
    const lock = `${this.file(id)}.lock`;
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const deadline = Date.now() + 20_000;
      for (;;) {
        try { await (await fs.open(lock, 'wx')).close(); break; } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
          const age = await fs.stat(lock).then((st) => Date.now() - st.mtimeMs).catch(() => 0);
          if (age > 15_000) { await fs.rm(lock, { force: true }); continue; }
          if (Date.now() > deadline) throw new Error('This record is busy. Try again.');
          await new Promise((r) => setTimeout(r, 10 + Math.random() * 30));
        }
      }
      try { return await fn(); } finally { await fs.rm(lock, { force: true }).catch(() => undefined); }
    } finally {
      done();
      if (this.tails.get(id) === tail) this.tails.delete(id);
    }
  }

  /**
   * Reads a record without knowing its owner. Only for records reached through a secret that is itself the id (a share link's token).
   * Everything else must use get(), which keeps records private to their owner.
   */
  async getUnscoped(id: string): Promise<T | null> {
    if (!ID_RE.test(id)) return null;
    try { const rec = await this.readRec(id); return Date.parse(rec.expiresAt) >= Date.now() ? rec : null; } catch (e) { if (e instanceof CryptoError) throw e; return null; }
  }

  async update(id: string, ownerId: string, patch: (rec: T) => T | void): Promise<T | null> {
    if (!ID_RE.test(id)) return null;
    return this.locked(id, async () => {
      const rec = await this.get(id, ownerId);
      if (!rec) return null;
      const next = (patch(rec) ?? rec) as T;
      next.updatedAt = new Date().toISOString();
      await this.write(next);
      return next;
    });
  }

  async delete(id: string, ownerId: string): Promise<boolean> {
    if (!ID_RE.test(id)) return false;
    return this.locked(id, async () => {
      if (!(await this.get(id, ownerId))) return false;
      await fs.rm(this.file(id), { force: true });
      return true;
    });
  }

  /** The owner's unexpired records, newest first (scans the directory; fine for per-user lists of modest size). */
  async list(ownerId: string, limit = 50): Promise<T[]> {
    let names: string[] = [];
    try { names = await fs.readdir(this.dir); } catch { return []; }
    const out: T[] = [];
    for (const n of names.filter((x) => x.endsWith('.json'))) {
      try {
        const rec = this.parseRec(n.slice(0, -5), await fs.readFile(path.join(this.dir, n)));
        if (rec.ownerId === ownerId && Date.parse(rec.expiresAt) >= Date.now()) out.push(rec);
      } catch { /* skip unreadable */ }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
  }

  /** Seals plain records and re-wraps records under an older master key. Safe to run again; never changes a record's content. */
  async secure(): Promise<{ sealed: number; rewrapped: number; already: number; failed: number }> {
    const out = { sealed: 0, rewrapped: 0, already: 0, failed: 0 }; const r = this.ring(); if (!r.current) return out; let names: string[] = []; try { names = await fs.readdir(this.dir); } catch { return out; }
    for (const n of names.filter((x) => x.endsWith('.json'))) {
      const id = n.slice(0, -5); try {
        await this.locked(id, async () => { const f = path.join(this.dir, n); const raw = await fs.readFile(f); let next: Buffer | null = null;
          if (!isEncrypted(raw)) { JSON.parse(raw.toString('utf8')); next = encrypt(raw, r, `record:${id}`); out.sealed++; } else { next = rewrap(raw, r, `record:${id}`); if (next) out.rewrapped++; else out.already++; }
          if (next) { const tmp = `${f}.${randomUUID()}.tmp`; await fs.writeFile(tmp, next, { mode: 0o600 }); await fs.rename(tmp, f); } });
      } catch { out.failed++; }
    }
    return out;
  }
  /** How many records are sealed, plain or unreadable (for the Security Centre; reads file headers only). */
  async encryptionStats(): Promise<{ encrypted: number; plain: number; total: number }> {
    let names: string[] = []; try { names = await fs.readdir(this.dir); } catch { return { encrypted: 0, plain: 0, total: 0 }; } let encrypted = 0, plain = 0;
    for (const n of names.filter((x) => x.endsWith('.json'))) { const fh = await fs.open(path.join(this.dir, n), 'r').catch(() => null); if (!fh) continue; try { const b = Buffer.alloc(4); await fh.read(b, 0, 4, 0); if (b.toString('latin1') === 'MKE1') encrypted++; else plain++; } finally { await fh.close(); } }
    return { encrypted, plain, total: encrypted + plain };
  }

  async purgeExpired(): Promise<number> {
    let removed = 0;
    let names: string[] = [];
    try { names = await fs.readdir(this.dir); } catch { return 0; }
    for (const n of names.filter((x) => x.endsWith('.json'))) {
      try {
        const rec = this.parseRec<OwnedRecord>(n.slice(0, -5), await fs.readFile(path.join(this.dir, n)));
        if (Date.parse(rec.expiresAt) < Date.now()) { await fs.rm(path.join(this.dir, n), { force: true }); removed++; }
      } catch { /* skip unreadable */ }
    }
    return removed;
  }
}
