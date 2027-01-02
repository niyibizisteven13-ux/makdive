import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { AttachmentKind, AttachmentRef, StoredFileMeta } from '../types.js';
import { decrypt, encrypt, isEncrypted, rewrap, type Keyring } from '../../security/crypto.js';
import { keyring } from '../../security/config.js';

export interface FileStoreOptions {
  /** Directory for generated files (use a persistent volume in production). */
  dir: string;
  /** Secret for signed download URLs (set FILE_URL_SECRET). */
  secret: string;
  /** Public path prefix for downloads, e.g. "/api/files". */
  urlPrefix?: string;
  defaultTtlMs?: number;
  maxFileBytes?: number;
  /** Where master keys come from (default: MAKDIVE_MASTER_KEYS). With a current key, everything written is encrypted at rest, content and metadata alike. */
  keyring?: () => Keyring;
}

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class FileStoreError extends Error {
  constructor(public code: 'not_found' | 'forbidden' | 'too_large' | 'bad_signature' | 'expired', message?: string) {
    super(message ?? code);
  }
}

/**
 * Disk-backed store for files the AI creates. Files are private to a user, expire automatically,
 * and are downloaded through short-lived signed URLs. Swap the three disk calls for S3/GCS if needed.
 */
export class FileStore {
  private readonly dir: string;
  private readonly secret: string;
  private readonly urlPrefix: string;
  private readonly ttl: number;
  readonly maxFileBytes: number;
  private readonly ring: () => Keyring;

  constructor(opts: FileStoreOptions) {
    if (!opts.secret || opts.secret.length < 16) throw new Error('FileStore: secret must be at least 16 characters.');
    this.dir = path.resolve(opts.dir);
    this.secret = opts.secret;
    this.urlPrefix = (opts.urlPrefix ?? '/api/files').replace(/\/$/, '');
    this.ttl = opts.defaultTtlMs ?? 24 * 60 * 60 * 1000;
    this.maxFileBytes = opts.maxFileBytes ?? 25 * 1024 * 1024;
    this.ring = opts.keyring ?? keyring;
  }

  /** Content and metadata are sealed together with the file's id as associated data. Files written before encryption was switched on are plain and still read (see security:encrypt). */
  private seal(id: string, kind: 'data' | 'meta', plain: Buffer): Buffer { const r = this.ring(); return r.current ? encrypt(plain, r, `file:${id}:${kind}`) : plain; }
  private unseal(id: string, kind: 'data' | 'meta', stored: Buffer): Buffer { return isEncrypted(stored) ? decrypt(stored, this.ring(), `file:${id}:${kind}`) : stored; }
  private async readData(id: string): Promise<Buffer> { try { return this.unseal(id, 'data', await readFile(this.filePath(id))); } catch (e) { if ((e as { code?: string }).code === 'ENOENT') throw new FileStoreError('not_found'); throw e; } }
  private async readMeta(id: string): Promise<StoredFileMeta> { let raw: Buffer; try { raw = await readFile(this.filePath(id) + '.json'); } catch { throw new FileStoreError('not_found'); } return JSON.parse(this.unseal(id, 'meta', raw).toString('utf8')) as StoredFileMeta; }
  private async writeMeta(id: string, meta: StoredFileMeta) { await writeFile(this.filePath(id) + '.json', this.seal(id, 'meta', Buffer.from(JSON.stringify(meta))), { mode: 0o600 }); }

  private filePath(id: string) {
    if (!ID_RE.test(id)) throw new FileStoreError('not_found');
    return path.join(this.dir, id);
  }

  async put(input: {
    userId: string;
    name: string;
    mime: string;
    kind: AttachmentKind;
    data: Buffer | Uint8Array;
    ttlMs?: number;
    previewOf?: string;
  }): Promise<StoredFileMeta> {
    const data = Buffer.from(input.data);
    if (data.length > this.maxFileBytes) throw new FileStoreError('too_large', `File is larger than ${Math.round(this.maxFileBytes / 1048576)} MB.`);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const now = Date.now();
    const meta: StoredFileMeta = {
      id,
      userId: input.userId,
      name: input.name,
      mime: input.mime,
      size: data.length,
      kind: input.kind,
      sha256: createHash('sha256').update(data).digest('hex'),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + (input.ttlMs ?? this.ttl)).toISOString(),
    };
    await writeFile(this.filePath(id), this.seal(id, 'data', data), { mode: 0o600 });
    await this.writeMeta(id, meta);
    return meta;
  }

  /**
   * Stores a file that is already on disk (e.g. a streamed upload) without reading it into memory.
   * The SHA-256 and size are computed while copying. `maxBytes` overrides the store-wide limit.
   */
  async putFile(input: { userId: string; name: string; mime: string; kind: AttachmentKind; sourcePath: string; ttlMs?: number; maxBytes?: number }): Promise<StoredFileMeta> {
    const size = (await stat(input.sourcePath)).size;
    const limit = input.maxBytes ?? this.maxFileBytes;
    if (size > limit) throw new FileStoreError('too_large', `File is larger than ${Math.round(limit / 1048576)} MB.`);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const hash = createHash('sha256');
    const tap = new Transform({ transform(chunk, _enc, cb) { hash.update(chunk); cb(null, chunk); } });
    try {
      await pipeline(createReadStream(input.sourcePath), tap, createWriteStream(this.filePath(id), { mode: 0o600 }));
    } catch (error) {
      await rm(this.filePath(id), { force: true });
      throw error;
    }
    const now = Date.now();
    const meta: StoredFileMeta = {
      id, userId: input.userId, name: input.name, mime: input.mime, size, kind: input.kind, sha256: hash.digest('hex'),
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + (input.ttlMs ?? this.ttl)).toISOString(),
    };
    // The streamed copy is plain for a moment; with encryption on it is sealed in place straight away (this path holds the file in memory once).
    if (this.ring().current) await writeFile(this.filePath(id), this.seal(id, 'data', await readFile(this.filePath(id))), { mode: 0o600 });
    await this.writeMeta(id, meta);
    return meta;
  }

  /** Streams a file to its owner (optionally a byte range) instead of buffering it. */
  async openStream(id: string, userId: string, range?: { start: number; end: number }): Promise<{ meta: StoredFileMeta; stream: NodeJS.ReadableStream }> {
    const meta = await this.meta(id);
    if (meta.userId !== userId) throw new FileStoreError('forbidden');
    const stored = await readFile(this.filePath(id)).catch(() => { throw new FileStoreError('not_found'); });
    if (!isEncrypted(stored)) return { meta, stream: createReadStream(this.filePath(id), range) };
    const plain = this.unseal(id, 'data', stored); return { meta, stream: Readable.from(range ? plain.subarray(range.start, range.end + 1) : plain) };
  }

  /** Reads at most `length` bytes from `start` (bounded previews of large files). */
  async readRange(id: string, userId: string, start: number, length: number): Promise<{ meta: StoredFileMeta; data: Buffer }> {
    const meta = await this.meta(id);
    if (meta.userId !== userId) throw new FileStoreError('forbidden');
    const all = await this.readData(id); return { meta, data: all.subarray(start, start + Math.max(0, Math.min(length, meta.size - start))) };
  }

  /** Copies a stored file to a local temp path for parsers that need a file (still streamed). */
  async copyTo(id: string, userId: string, destPath: string): Promise<StoredFileMeta> {
    const { meta, stream } = await this.openStream(id, userId);
    await pipeline(stream, createWriteStream(destPath, { mode: 0o600 }));
    return meta;
  }

  async meta(id: string): Promise<StoredFileMeta> {
    const meta = await this.readMeta(id);
    if (Date.parse(meta.expiresAt) < Date.now()) throw new FileStoreError('expired');
    return meta;
  }

  /** Read a file for its owner. */
  async read(id: string, userId: string): Promise<{ meta: StoredFileMeta; data: Buffer }> {
    const meta = await this.meta(id);
    if (meta.userId !== userId) throw new FileStoreError('forbidden');
    return { meta, data: await this.readData(id) };
  }

  /** Read after verifying a signed URL (no session needed, e.g. a plain <a href> download). */
  async readSigned(id: string, exp: string, sig: string): Promise<{ meta: StoredFileMeta; data: Buffer }> {
    if (!this.verify(id, exp, sig)) throw new FileStoreError('bad_signature');
    const meta = await this.meta(id);
    return { meta, data: await this.readData(id) };
  }

  private sign(id: string, exp: number): string {
    return createHmac('sha256', this.secret).update(`${id}.${exp}`).digest('base64url');
  }

  verify(id: string, exp: string, sig: string): boolean {
    const expNum = Number(exp);
    if (!Number.isFinite(expNum) || expNum < Date.now()) return false;
    const expected = Buffer.from(this.sign(id, expNum));
    const given = Buffer.from(sig || '');
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  signedUrl(id: string, ttlMs = 60 * 60 * 1000): string {
    const exp = Date.now() + ttlMs;
    return `${this.urlPrefix}/${id}?exp=${exp}&sig=${this.sign(id, exp)}`;
  }

  toRef(meta: StoredFileMeta, previewId?: string): AttachmentRef {
    const remainingTtl = Math.max(0, Date.parse(meta.expiresAt) - Date.now());
    return {
      id: meta.id,
      name: meta.name,
      mime: meta.mime,
      size: meta.size,
      kind: meta.kind,
      url: this.signedUrl(meta.id, remainingTtl),
      ...(previewId ? { previewUrl: this.signedUrl(previewId, remainingTtl), previewId } : {}),
      expiresAt: meta.expiresAt,
    };
  }

  /**
   * Re-sign the download links of an attachment saved in chat history (signed links expire quickly).
   * Returns null if the file expired or does not belong to the user.
   */
  async refresh(ref: Pick<AttachmentRef, 'id' | 'previewId'>, userId: string): Promise<AttachmentRef | null> {
    try {
      const meta = await this.meta(ref.id);
      if (meta.userId !== userId) return null;
      return this.toRef(meta, ref.previewId);
    } catch {
      return null;
    }
  }

  /** Seals plain files and re-wraps files under an older master key, content and metadata both. Safe to repeat; never changes what a file contains. */
  async secure(): Promise<{ sealed: number; rewrapped: number; already: number; failed: number }> {
    const out = { sealed: 0, rewrapped: 0, already: 0, failed: 0 }; const r = this.ring(); if (!r.current) return out; let names: string[] = []; try { names = await readdir(this.dir); } catch { return out; }
    for (const n of names.filter((x) => x.endsWith('.json'))) {
      const id = n.slice(0, -5); if (!ID_RE.test(id)) continue;
      try {
        for (const kind of ['data', 'meta'] as const) {
          const f = kind === 'data' ? this.filePath(id) : this.filePath(id) + '.json'; const raw = await readFile(f); let next: Buffer | null;
          if (!isEncrypted(raw)) { next = encrypt(raw, r, `file:${id}:${kind}`); if (kind === 'data') out.sealed++; } else { next = rewrap(raw, r, `file:${id}:${kind}`); if (kind === 'data') { if (next) out.rewrapped++; else out.already++; } }
          if (next) { const tmp = `${f}.${randomUUID()}.tmp`; await writeFile(tmp, next, { mode: 0o600 }); await (await import('node:fs/promises')).rename(tmp, f); }
        }
      } catch { out.failed++; }
    }
    return out;
  }
  /** How many stored files are sealed or plain, from their first bytes only. */
  async encryptionStats(): Promise<{ encrypted: number; plain: number; total: number }> {
    let names: string[] = []; try { names = await readdir(this.dir); } catch { return { encrypted: 0, plain: 0, total: 0 }; } let encrypted = 0, plain = 0;
    for (const n of names.filter((x) => x.endsWith('.json') && ID_RE.test(x.slice(0, -5)))) { const fh = await open(path.join(this.dir, n.slice(0, -5)), 'r').catch(() => null); if (!fh) continue; try { const b = Buffer.alloc(4); await fh.read(b, 0, 4, 0); if (b.toString('latin1') === 'MKE1') encrypted++; else plain++; } finally { await fh.close(); } }
    return { encrypted, plain, total: encrypted + plain };
  }

  async delete(id: string, userId: string): Promise<void> {
    const meta = await this.meta(id).catch(() => null);
    if (meta && meta.userId !== userId) throw new FileStoreError('forbidden');
    await rm(this.filePath(id), { force: true });
    await rm(this.filePath(id) + '.json', { force: true });
  }

  /** Call from a cron or on startup. Returns how many files were removed. */
  async purgeExpired(): Promise<number> {
    let removed = 0;
    let names: string[] = [];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
    const failures: Error[] = [];
    for (const n of names.filter((x) => x.endsWith('.json'))) {
      try {
        const fid = n.slice(0, -5); const meta = await this.readMeta(fid);
        if (Date.parse(meta.expiresAt) < Date.now()) {
          await rm(path.join(this.dir, meta.id), { force: true });
          await rm(path.join(this.dir, n), { force: true });
          removed++;
        }
      } catch (error) {
        failures.push(new Error(`Unable to inspect expired-file metadata entry ${n}.`, { cause: error }));
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, `Expired-file purge failed for ${failures.length} metadata entr${failures.length === 1 ? 'y' : 'ies'}.`);
    }
    return removed;
  }

  async exists(): Promise<boolean> {
    return stat(this.dir).then(() => true, () => false);
  }
}
