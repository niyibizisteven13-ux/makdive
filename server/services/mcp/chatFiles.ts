import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * Papers a lecturer attaches in ChatGPT reach Makdive as a short-lived download address (the app's "file parameters").
 * Rules: HTTPS only, public internet only (never an address inside our own network), a size cap, and only real scans and documents
 * are kept (checked from the bytes). Hosts OpenAI is known to use are trusted at once. Any other public HTTPS host is also accepted,
 * because OpenAI serves these files from hosts that change, unless the operator sets MCP_FILE_HOSTS_STRICT=on.
 */
export interface ChatFileRef { download_url: string; file_id?: string; file_name?: string; mime_type?: string }
export interface FetchedChatFile { name: string; mime: string; data: Buffer }

const DEFAULT_HOSTS = ['oaiusercontent.com', 'openaiusercontent.com', 'openai.com', 'chatgpt.com', 'chat.openai.com'];
/** Hosts a chat file may come from: OpenAI's, plus MCP_FILE_HOSTS (comma separated) when the server operator adds more. */
export const allowedFileHosts = (extra: string | undefined = process.env.MCP_FILE_HOSTS): string[] =>
  [...DEFAULT_HOSTS, ...(extra ?? '').split(',').map((h) => h.trim().toLowerCase()).filter((h) => h && h !== '*')];
const strict = () => /^(on|true|1)$/i.test(process.env.MCP_FILE_HOSTS_STRICT ?? '');

/** True for addresses that are not on the public internet: loopback, private ranges, link-local (cloud metadata), carrier NAT, multicast, unique-local IPv6. */
export function isPrivateAddress(ip: string): boolean {
  const v6 = ip.toLowerCase();
  if (v6.includes(':')) {
    const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/); if (mapped) return isPrivateAddress(mapped[1]);
    return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || /^ff/.test(v6) || v6.startsWith('64:ff9b') || v6.startsWith('2001:db8');
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
}
type Resolver = (host: string) => Promise<string[]>;
const resolveAll: Resolver = async (host) => (await lookup(host, { all: true })).map((r) => r.address);

export function hostAllowed(url: URL, hosts: string[] = allowedFileHosts()): boolean {
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const h = url.hostname.toLowerCase();
  if (!h || /^[\d.]+$/.test(h) || h.includes(':') || h === 'localhost') return false; // no IP addresses, no local names
  return hosts.some((s) => h === s || h.endsWith(`.${s}`));
}

/** What the bytes really are, whatever the name or the declared type says. */
export function sniffFile(b: Buffer): { ext: string; mime: string } | null {
  if (b.length < 12) return null;
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') return { ext: 'pdf', mime: 'application/pdf' };
  if (b[0] === 0x89 && b.subarray(1, 4).toString('latin1') === 'PNG') return { ext: 'png', mime: 'image/png' };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  if (b.subarray(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|hevc|mif1|msf1)/.test(b.subarray(8, 12).toString('latin1'))) return { ext: 'heic', mime: 'image/heic' };
  if (b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5)) return { ext: 'zip', mime: 'application/zip' };
  return null;
}

const safeName = (raw: string, ext: string) => {
  const base = raw.replace(/^.*[\\/]/, '').replace(/[^\w.\- ()]/g, '_').slice(0, 120).trim();
  const withExt = /\.[A-Za-z0-9]{2,5}$/.test(base) ? base : `${base || 'script'}.${ext}`;
  return withExt;
};

export class ChatFileError extends Error { constructor(public code: string, message: string) { super(message); } }

export async function fetchChatFile(ref: ChatFileRef, opts: { maxBytes?: number; timeoutMs?: number; hosts?: string[]; fetchImpl?: typeof fetch; resolve?: Resolver; retries?: number } = {}): Promise<FetchedChatFile> {
  const maxBytes = opts.maxBytes ?? 50 * 1024 * 1024, hosts = opts.hosts ?? allowedFileHosts(), doFetch = opts.fetchImpl ?? fetch, resolve = opts.resolve ?? resolveAll;
  const raw = String(ref.download_url ?? '').trim();
  if (!/^https?:\/\//i.test(raw)) {
    throw new ChatFileError('FILE_NOT_A_LINK', /^(sandbox:|file:|\/)/i.test(raw) || !raw
      ? 'ChatGPT passed a path inside its own sandbox, not a download link, so Makdive cannot reach the file. Ask the lecturer to attach the paper again in this chat, or use the upload link (makdive_create_upload_link).'
      : 'The attached file has no usable download address.');
  }
  let url: URL;
  try { url = new URL(raw); } catch { throw new ChatFileError('BAD_FILE', 'The attached file has no usable address.'); }
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 45_000);
  /** Every hop must be HTTPS, a name (not an address), trusted or (unless strict) public, and must not resolve into our own network. */
  const check = async (u: URL, first: boolean) => {
    const refuse = (why: string) => new ChatFileError('FILE_HOST', `The attached file's address (${u.hostname.slice(0, 80)}) was refused: ${why}. Ask the lecturer to attach it again, or use the upload link.`);
    if (u.protocol !== 'https:') throw refuse('it is not HTTPS');
    if (u.username || u.password || (u.port && u.port !== '443')) throw refuse('it has a login or a port');
    const h = u.hostname.toLowerCase();
    if (!h || isIP(h) || /^[\d.]+$/.test(h) || h.includes(':') || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) throw refuse('it is a local or numeric address');
    if (strict() && !hostAllowed(u, hosts) && (first || !hostAllowed(u, hosts))) throw refuse('this server only accepts files from approved hosts');
    let addrs: string[]; try { addrs = await resolve(h); } catch { throw new ChatFileError('FILE_UNAVAILABLE', `The attached file's host (${h.slice(0, 80)}) could not be found.`); }
    if (!addrs.length || addrs.some(isPrivateAddress)) throw refuse('it points into a private network');
  };
  try {
    let res: Response | null = null;
    for (let attempt = 0; ; attempt++) {
      let u = url; res = null;
      for (let hop = 0; hop < 5; hop++) {
        await check(u, hop === 0);
        try { res = await doFetch(u, { redirect: 'manual', signal: ctl.signal, headers: { accept: '*/*' } }); }
        catch (e) { if (e instanceof ChatFileError || (e as Error)?.name === 'AbortError' || attempt >= (opts.retries ?? 2)) throw e; res = null; break; }
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { u = new URL(res.headers.get('location')!, u); res = null; continue; }
        break;
      }
      // A temporary failure (a network blip or a 5xx) is tried again; a refusal such as 403/404 (expired link) is not.
      if (res && res.status >= 500 && attempt < (opts.retries ?? 2)) { await new Promise((r) => setTimeout(r, 300 * (attempt + 1))); continue; }
      if (!res && attempt < (opts.retries ?? 2) && !ctl.signal.aborted) { await new Promise((r) => setTimeout(r, 300 * (attempt + 1))); continue; }
      break;
    }
    if (!res) throw new ChatFileError('FILE_UNAVAILABLE', 'The attached file could not be downloaded (too many redirects or the connection failed).');
    if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) throw new ChatFileError('FILE_EXPIRED', `The attachment link has expired or is not allowed (${res.status}). Ask the lecturer to attach the paper again in a new message.`);
    if (!res.ok) throw new ChatFileError('FILE_UNAVAILABLE', `The attached file could not be downloaded (${res.status}). Ask the lecturer to attach it again.`);
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > maxBytes) throw new ChatFileError('FILE_TOO_LARGE', `The file is larger than ${Math.round(maxBytes / 1048576)} MB.`);
    const chunks: Buffer[] = []; let size = 0;
    const reader = res.body?.getReader();
    if (!reader) throw new ChatFileError('FILE_UNAVAILABLE', 'The attached file was empty.');
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength; if (size > maxBytes) { void reader.cancel(); throw new ChatFileError('FILE_TOO_LARGE', `The file is larger than ${Math.round(maxBytes / 1048576)} MB.`); }
      chunks.push(Buffer.from(value));
    }
    const data = Buffer.concat(chunks); const kind = sniffFile(data);
    if (!kind) throw new ChatFileError('FILE_TYPE', 'Only PDF, photo (JPEG, PNG, WebP, HEIC) and ZIP files can be added as scripts.');
    return { name: safeName(ref.file_name || decodeURIComponent(url.pathname.split('/').pop() || ''), kind.ext), mime: kind.mime, data };
  } catch (e) {
    if (e instanceof ChatFileError) throw e;
    if ((e as Error)?.name === 'AbortError') throw new ChatFileError('FILE_TIMEOUT', 'Downloading the attached file took too long.');
    throw new ChatFileError('FILE_UNAVAILABLE', 'The attached file could not be downloaded.');
  } finally { clearTimeout(timer); }
}
