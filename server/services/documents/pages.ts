import { PDFParse } from 'pdf-parse';
import sharp, { type Metadata } from 'sharp';

/** Turns an upload (image or PDF) into page images, keeping any real PDF text layer per page. */

export interface SourcePage {
  page: number;
  image: Buffer;
  /** Text from the PDF's own text layer (born-digital pages). Empty for scans and images. */
  textLayer: string;
}

export class DocumentInputError extends Error {
  constructor(public code: 'UNSUPPORTED_FORMAT' | 'TOO_MANY_PAGES' | 'TOO_LARGE' | 'UNREADABLE', message: string) {
    super(message);
  }
}

const IMAGE_FORMATS = new Set(['jpeg', 'png', 'webp', 'tiff', 'gif', 'heif']);

/**
 * A document opened for reading a few pages at a time. The pictures of a 300 page file are never all in memory together: each call renders
 * only the pages asked for. `totalPages` is known at once, without rendering anything.
 */
export interface PageSource { format: 'pdf' | 'image'; totalPages: number; read: (from: number, count: number) => Promise<SourcePage[]>; close: () => Promise<void> }

export async function openPages(data: Buffer, filename: string, opts: { pdfScale?: number } = {}): Promise<PageSource> {
  const isPdf = data.subarray(0, 5).toString('latin1') === '%PDF-';
  if (isPdf) {
    const parser = new PDFParse({ data: new Uint8Array(data) });
    let total = 0;
    try { total = (await parser.getInfo()).total; }
    catch { await parser.destroy().catch(() => {}); throw new DocumentInputError('UNREADABLE', 'The PDF could not be opened (it may be damaged or password-protected).'); }
    return {
      format: 'pdf', totalPages: total,
      read: async (from, count) => {
        const nums = Array.from({ length: Math.max(0, Math.min(count, total - from + 1)) }, (_, i) => from + i); if (!nums.length) return [];
        try {
          const text = await parser.getText({ partial: nums });
          // ~180 DPI for A4: enough for handwriting while keeping images within model limits.
          const shots = await parser.getScreenshot({ scale: opts.pdfScale ?? 2.5, partial: nums, imageBuffer: true, imageDataUrl: false });
          const byNum = new Map(text.pages.map((p) => [p.num, p.text]));
          return shots.pages.map((s) => ({ page: s.pageNumber, image: Buffer.from(s.data), textLayer: (byNum.get(s.pageNumber) ?? '').trim() }));
        } catch { throw new DocumentInputError('UNREADABLE', 'The PDF could not be opened (it may be damaged or password-protected).'); }
      },
      close: async () => { await parser.destroy().catch(() => {}); },
    };
  }
  let meta: Metadata;
  try { meta = await sharp(data, { limitInputPixels: 80_000_000 }).metadata(); }
  catch { throw new DocumentInputError('UNSUPPORTED_FORMAT', 'Upload a PDF or an image (JPEG, PNG, WebP, TIFF).'); }
  if (!meta.format || !IMAGE_FORMATS.has(meta.format)) throw new DocumentInputError('UNSUPPORTED_FORMAT', 'Upload a PDF or an image (JPEG, PNG, WebP, TIFF).');
  const n = meta.pages && meta.format === 'tiff' ? meta.pages : 1;
  return {
    format: 'image', totalPages: n,
    read: async (from, count) => { const out: SourcePage[] = []; for (let i = from; i < from + count && i <= n; i++) out.push({ page: i, image: n > 1 ? await sharp(data, { page: i - 1 }).png().toBuffer() : data, textLayer: '' }); return out; },
    close: async () => undefined,
  };
}

/** All pages at once, for small files. Files of any length are read with `openPages` instead. `maxPages` is an optional ceiling: without it there is none. */
export async function loadPages(data: Buffer, filename: string, opts: { maxPages?: number; pdfScale?: number } = {}): Promise<{ pages: SourcePage[]; format: 'pdf' | 'image'; totalPages: number }> {
  const src = await openPages(data, filename, { pdfScale: opts.pdfScale });
  try {
    if (opts.maxPages && src.totalPages > opts.maxPages) throw new DocumentInputError('TOO_MANY_PAGES', `The ${src.format === 'pdf' ? 'PDF' : 'image'} has ${src.totalPages} pages; at most ${opts.maxPages} can be processed in one job. Split it into smaller files.`);
    return { format: src.format, totalPages: src.totalPages, pages: await src.read(1, src.totalPages) };
  } finally { await src.close(); }
}
