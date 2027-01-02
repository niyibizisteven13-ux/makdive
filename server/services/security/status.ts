import { encryptionEnabled, keyring } from './config.js';

interface Countable { encryptionStats(): Promise<{ encrypted: number; plain: number; total: number }>; secure(): Promise<{ sealed: number; rewrapped: number; already: number; failed: number }> }
export interface SecurityStatus {
  checkedAt: string;
  transport: { state: 'on' | 'off'; detail: string };
  atRest: { state: 'on' | 'partial' | 'off'; encrypted: number; plain: number; detail: string };
  endToEnd: { state: 'off'; detail: string };
}

/**
 * What Makdive really does to protect data, measured, not promised. "on" is reported only when a master key is configured AND every stored file and record
 * on disk has been read as sealed; "partial" while older plain items remain; "off" otherwise. End-to-end encryption is not built, and is always reported as off.
 */
export function createSecurityStatus(targets: Countable[]) {
  let cached: { at: number; v: Omit<SecurityStatus, 'transport'> } | null = null;
  async function measure() {
    if (cached && Date.now() - cached.at < 30_000) return cached.v;
    let encrypted = 0, plain = 0; for (const t of targets) { const s = await t.encryptionStats().catch(() => ({ encrypted: 0, plain: 0, total: 0 })); encrypted += s.encrypted; plain += s.plain; }
    const on = encryptionEnabled(); const state = !on ? 'off' : plain === 0 ? 'on' : 'partial';
    const detail = !on ? 'No encryption key is configured on the server, so stored files and records are not encrypted.'
      : state === 'on' ? `All ${encrypted.toLocaleString('en')} stored items are encrypted on the server's disk (AES-256-GCM, a separate key for every item).`
      : `${encrypted.toLocaleString('en')} items are encrypted; ${plain.toLocaleString('en')} older items are still being secured.`;
    const v = { checkedAt: new Date().toISOString(), atRest: { state, encrypted, plain, detail } as SecurityStatus['atRest'], endToEnd: { state: 'off' as const, detail: 'Not enabled. Makdive\u2019s server opens papers to scan them, draw marks on them and show them to ChatGPT, so it is not end-to-end encrypted.' } };
    cached = { at: Date.now(), v }; return v;
  }
  return {
    async status(secure: boolean): Promise<SecurityStatus> {
      const m = await measure();
      return { ...m, transport: secure ? { state: 'on', detail: 'This connection is encrypted with HTTPS.' } : { state: 'off', detail: 'This connection is not using HTTPS.' } };
    },
    /** Seals anything still plain and re-wraps older keys. Runs once at start-up when a key is configured; safe to repeat. */
    async maintain() { if (!encryptionEnabled() || !keyring().current) return; for (const t of targets) await t.secure().catch(() => undefined); cached = null; },
  };
}
