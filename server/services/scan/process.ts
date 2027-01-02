import sharp from 'sharp';
import { correctPerspective, type Corners, type PhotoState } from '../documents/perspective.js';
import { enhancePage, type EnhanceMode } from './enhance.js';
import { assessPage, type QualityIssue } from './quality.js';

export type Rotation = 0 | 90 | 180 | 270;
export interface ProcessOptions { /** "auto" picks Handwriting when the writing is faint against the paper and Document otherwise. */ mode: EnhanceMode | 'auto'; /** The lecturer's corners, as fractions of the photo AS SHOWN (after rotation). Without them the sheet is found automatically. */ corners?: Corners; rotate?: Rotation; autoCrop?: boolean }
export interface ProcessedPage {
  /** The page after cropping and straightening, before enhancement. This is what the enhanced copy is made from. */
  working: Buffer; enhanced: Buffer; width: number; height: number;
  state: PhotoState; note: string; cornersFrac?: Corners; rotation: Rotation; autoRotated: boolean; mode: EnhanceMode; applied: string[];
  quality: { issues: QualityIssue[]; facts: { width: number; height: number; approxDpi: number; sharpness: number; inkPercent: number } };
}

/**
 * One page, end to end: upright (photo orientation and the lecturer's rotation), find and straighten the sheet (or use the corners given), turn a sideways sheet upright,
 * enhance, check quality. The original photo is only read, never changed. Everything downstream (reading, marks, drawn annotations) uses the enhanced page, so its
 * shape is fixed here and never altered afterwards.
 */
export async function processPage(original: Buffer, o: ProcessOptions): Promise<ProcessedPage> {
  const rotation = ((o.rotate ?? 0) % 360) as Rotation;
  const upright = await sharp(original, { limitInputPixels: 120_000_000 }).rotate().rotate(rotation).flatten({ background: '#ffffff' }).jpeg({ quality: 95 }).toBuffer();
  const fix = o.autoCrop === false && !o.corners ? { applied: false, state: 'unchanged' as PhotoState, reason: 'Cropping switched off.', image: upright } as Awaited<ReturnType<typeof correctPerspective>> : await correctPerspective(upright, o.corners ? { corners: o.corners } : {});
  let working = fix.applied ? fix.image : upright; let autoRotated = false;
  const m = await sharp(working).metadata(); if ((m.width ?? 0) > (m.height ?? 0) * 1.15) { working = await sharp(working).rotate(90).jpeg({ quality: 93 }).toBuffer(); autoRotated = true; }
  let chosen: EnhanceMode = o.mode === 'auto' ? 'document' : o.mode; let enhanced = await enhancePage(working, chosen);
  if (o.mode === 'auto' && enhanced.stats.contrast < 0.5) { chosen = 'handwriting'; enhanced = await enhancePage(working, chosen); } // faint pencil or light ink: lift it
  const quality = await assessPage(working, { state: fix.state, measures: fix.measures, stats: enhanced.stats, note: fix.reason });
  return { working, enhanced: enhanced.jpeg, width: enhanced.width, height: enhanced.height, state: fix.state, note: fix.reason + (autoRotated ? ' The sheet was on its side, so it was turned upright; use Rotate if it is upside down.' : ''), cornersFrac: fix.cornersFrac, rotation, autoRotated, mode: chosen, applied: enhanced.applied, quality };
}
