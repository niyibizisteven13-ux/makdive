/**
 * The black "marking" backdrop used on the sign-in screen and the home page: ruled answer lines with thin ticks, crosses and part marks
 * drawing themselves in beside them. One definition, so the two never drift apart. Pure CSS and SVG, no image, no video, no script.
 */
export type Mark = 'tick' | 'cross' | 'part';
export const BACKDROP_ROWS = 15;
// A fixed pattern, so every visit looks the same and nothing jumps when the page re-renders.
export const BACKDROP_WIDTHS = [64, 41, 78, 52, 33, 70, 47, 82, 38, 59, 74, 44, 67, 36, 55];
export const BACKDROP_MARKS: Mark[] = ['tick', 'tick', 'cross', 'tick', 'part', 'tick', 'tick', 'cross', 'tick', 'part', 'tick', 'tick', 'cross', 'tick', 'part'];
export const MARK_PATH: Record<Mark, string> = { tick: 'M3 13l6 7L21 5', cross: 'M5 5l14 14M19 5L5 19', part: 'M3 13l5 6L16 7M18 17l5-5' };
export const MARK_COLOR: Record<Mark, string> = { tick: '#10a37f', cross: '#ef4444', part: '#f59e0b' };
export const MARK_TOTAL: Record<Mark, string> = { tick: '1/1', cross: '0/1', part: '1/2' };

export const BACKDROP_CSS = `
.mkb{position:fixed;inset:0;overflow:hidden;background:#000;pointer-events:none}
.mkb-sheet{position:absolute;left:50%;top:-6%;width:min(1180px,128vw);transform:translateX(-50%) rotate(-3deg);display:grid;grid-auto-rows:64px;
  -webkit-mask-image:radial-gradient(ellipse 78% 70% at 50% 46%,#000 14%,rgba(0,0,0,.6) 56%,transparent 92%);mask-image:radial-gradient(ellipse 78% 70% at 50% 46%,#000 14%,rgba(0,0,0,.6) 56%,transparent 92%)}
.mkb-row{position:relative;border-bottom:1px solid rgba(255,255,255,.06);display:flex;align-items:center;padding:0 6%}
.mkb-ans{height:3px;border-radius:2px;background:linear-gradient(90deg,rgba(255,255,255,.3),rgba(255,255,255,.12));transform-origin:left;animation:mkb-write 9s ease-in-out infinite both}
.mkb-ans.s{height:2px;margin-left:14px;opacity:.6}
.mkb-mk{position:relative;flex:none;width:26px;height:26px;margin-left:22px;overflow:visible}
.mkb-mk path{fill:none;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:1;stroke-dashoffset:1;animation:mkb-draw 9s ease-in-out infinite both}
.mkb-tot{flex:none;margin-left:20px;font:600 12px/18px -apple-system,'SF Pro Text','Inter',sans-serif;letter-spacing:.02em;color:rgba(255,255,255,.55);opacity:0;animation:mkb-chip 9s ease-in-out infinite both}
@keyframes mkb-write{0%{transform:scaleX(0);opacity:0}7%{opacity:1}16%,100%{transform:scaleX(1);opacity:1}}
@keyframes mkb-draw{0%,18%{stroke-dashoffset:1;opacity:0}20%{opacity:1}30%,88%{stroke-dashoffset:0;opacity:1}96%,100%{stroke-dashoffset:0;opacity:0}}
@keyframes mkb-chip{0%,28%{opacity:0;transform:translateY(3px)}36%,86%{opacity:1;transform:none}94%,100%{opacity:0}}
.mkb-glow{position:absolute;left:50%;top:50%;width:min(760px,100vw);height:min(560px,70vh);transform:translate(-50%,-50%);background:radial-gradient(closest-side,rgba(255,255,255,.075),transparent);}
.mkb-vig{position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,.55),transparent 22%,transparent 72%,rgba(0,0,0,.85))}
@media(max-width:640px){.mkb-sheet{grid-auto-rows:54px;top:-2%;width:150vw}.mkb-row{padding:0 12%}.mkb-tot{display:none}}
@media(prefers-reduced-motion:reduce){.mkb-ans,.mkb-mk path,.mkb-tot{animation:none!important}.mkb-ans{transform:none;opacity:1}.mkb-mk path{stroke-dashoffset:0;opacity:.9}.mkb-tot{opacity:1}}
`;

export interface BackdropRow { width: number; short: number | null; mark: Mark; delay: string }
export const backdropRows = (): BackdropRow[] => Array.from({ length: BACKDROP_ROWS }, (_, i) => ({
  width: Math.round(BACKDROP_WIDTHS[i % BACKDROP_WIDTHS.length] * 0.7), short: i % 3 === 0 ? 14 + (i % 5) * 4 : null, mark: BACKDROP_MARKS[i % BACKDROP_MARKS.length], delay: `${(i * 0.62).toFixed(2)}s`, // each row starts a little after the one above it
}));

/** The same backdrop as an HTML string, for pages the server writes itself (the home page). */
export function backdropHtml(): string {
  const rows = backdropRows().map((r) => `<div class="mkb-row"><span class="mkb-ans" style="width:${r.width}%;animation-delay:${r.delay}"></span>${r.short ? `<span class="mkb-ans s" style="width:${r.short}%;animation-delay:${r.delay}"></span>` : ''}<span class="mkb-tot" style="animation-delay:${r.delay}">${MARK_TOTAL[r.mark]}</span><svg class="mkb-mk" viewBox="0 0 24 24"><path d="${MARK_PATH[r.mark]}" pathLength="1" stroke="${MARK_COLOR[r.mark]}" style="animation-delay:${r.delay}"/></svg></div>`).join('');
  return `<div class="mkb" aria-hidden="true"><div class="mkb-glow"></div><div class="mkb-sheet">${rows}</div><div class="mkb-vig"></div></div>`;
}
