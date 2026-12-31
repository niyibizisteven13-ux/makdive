/**
 * Papers a lecturer attaches in ChatGPT reach Makdive as a short-lived download address (the app's "file parameters").
 * We fetch only from OpenAI's own file hosts, over HTTPS, with a size cap, and keep only real scans and documents.
 */
export interface ChatFileRef { download_url: string; file_id?: string; file_name?: string; mime_type?: string }
export interface FetchedChatFile { name: string; mime: string; data: Buffer }

const DEFAULT_HOSTS = ['oaiusercontent.com', 'openaiusercontent.com', 'openai.com'];
/** Hosts a chat file may come from: OpenAI's, plus MCP_FILE_HOSTS (comma separated) when the server operator adds more. */
export const allowedFileHosts = (extra: string | undefined = process.env.MCP_FILE_HOSTS): string[] =>
  [...DEFAULT_HOSTS, ...(extra ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)];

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

export async function fetchChatFile(ref: ChatFileRef, opts: { maxBytes?: number; timeoutMs?: number; hosts?: string[]; fetchImpl?: typeof fetch } = {}): Promise<FetchedChatFile> {
  const maxBytes = opts.maxBytes ?? 50 * 1024 * 1024, hosts = opts.hosts ?? allowedFileHosts(), doFetch = opts.fetchImpl ?? fetch;
  let url: URL;
  try { url = new URL(ref.download_url); } catch { throw new ChatFileError('BAD_FILE', 'The attached file has no usable address.'); }
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 45_000);
  try {
    let res: Response | null = null;
    for (let hop = 0; hop < 4; hop++) {
      if (!hostAllowed(url, hosts)) throw new ChatFileError('FILE_HOST', 'The attached file is not on a host Makdive accepts files from.');
      res = await doFetch(url, { redirect: 'manual', signal: ctl.signal, headers: { accept: '*/*' } });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { url = new URL(res.headers.get('location')!, url); res = null; continue; }
      break;
    }
    if (!res) throw new ChatFileError('FILE_HOST', 'The attached file redirected too many times.');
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
