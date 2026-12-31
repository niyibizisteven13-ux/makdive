/**
 * The home page "desk": a spread of marked exam papers in front of the lecturer picture. Pure vector art (no image, no script), drawn from a
 * fixed seed so every visit looks the same. The marks and totals are illustrations, not real results.
 */
function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

const f = (n: number) => Math.round(n * 10) / 10;
function scribble(r: () => number, x: number, y: number, len: number): string {
  let d = `M${f(x)} ${f(y)}`; let cx = x; let up = true;
  while (cx < x + len) { const step = 5 + r() * 5; const amp = 1.4 + r() * 2.4; cx = Math.min(x + len, cx + step); d += ` Q${f(cx - step / 2)} ${f(y + (up ? -amp : amp))} ${f(cx)} ${f(y + (r() - .5) * 1.2)}`; up = !up; }
  return d;
}

/** One marked sheet. */
function sheet(seed: number, total: string, mood: 'good' | 'mixed' | 'weak', cls: string, style: string, side: 'l' | 'r'): string {
  const r = rng(seed); const ink = '#2b4fa8'; const red = '#d92d2d';
  const lines = 9; let body = ''; let marks = ''; let k = 0;
  for (let i = 0; i < lines; i++) {
    const y = 84 + i * 27; const len = 70 + r() * 110;
    body += `<path d="${scribble(r, 52, y - 3, len)}"/>`;
    if (i % 2 === 1 && k < 5) {
      const roll = r(); const good = mood === 'good' ? roll < .85 : mood === 'weak' ? roll < .25 : roll < .55;
      const half = !good && roll > (mood === 'weak' ? .7 : .8);
      const mx = side === 'l' ? 11 : 246, my = y - 12; const delay = `${(k * 0.6 + seed % 5 * 0.35).toFixed(2)}s`;
      const d = good ? `M${mx} ${my + 8}l6 7L${mx + 20} ${my}` : half ? `M${mx} ${my + 8}l5 6L${mx + 14} ${my + 1}M${mx + 16} ${my + 12}l4-5` : `M${mx} ${my}l15 15M${mx + 15} ${my}L${mx} ${my + 15}`;
      marks += `<path class="m" pathLength="1" style="animation-delay:${delay}" d="${d}"/>`;
      if (!good && r() > .35) marks += `<path class="m" pathLength="1" style="animation-delay:${delay}" d="${scribble(r, 52, y + 3, len * .9)}" stroke-width="1.3" opacity=".8"/>`;
      k++;
    }
  }
  const circleAt = 84 + (2 + Math.floor(r() * 4)) * 27; const circle = mood === 'good' ? '' : `<ellipse class="m" pathLength="1" cx="${f(100 + r() * 30)}" cy="${circleAt - 5}" rx="${f(44 + r() * 20)}" ry="11" transform="rotate(${f(-2 + r() * 4)} 100 ${circleAt - 5})"/>`;
  const rules = Array.from({ length: 13 }, (_, i) => `<line x1="14" x2="286" y1="${72 + i * 27}" y2="${72 + i * 27}"/>`).join('');
  return `<div class="sheet ${cls}" style="${style}"><svg viewBox="0 0 300 400" aria-hidden="true" focusable="false">
<rect width="300" height="400" rx="4" fill="#fbfaf3"/><rect width="300" height="400" rx="4" fill="url(#sh)"/>
<g stroke="#c4d2ec" stroke-width=".8">${rules}</g><line x1="42" x2="42" y1="0" y2="400" stroke="#e9a3a3" stroke-width="1.1"/>
<g fill="none" stroke="${ink}" stroke-width="1.5" stroke-linecap="round" opacity=".86"><path d="${scribble(r, 52, 33, 78)}"/><path d="${scribble(r, 150, 33, 36)}" opacity=".6"/>${body}</g>
<line x1="52" x2="190" y1="42" y2="42" stroke="#9aa5bd" stroke-width=".8"/>
<g fill="none" stroke="${red}" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">${marks}${circle}
<ellipse cx="258" cy="36" rx="27" ry="16"/><text x="258" y="41.5" text-anchor="middle" font-family="-apple-system,'Segoe UI',Helvetica,Arial,sans-serif" font-size="15" font-weight="700" fill="${red}" stroke="none">${total}</text></g></svg></div>`;
}

/** One packed pile in front of the lecturer: many leaves with their edges showing, and two marked sheets on top. */
const LEAVES = 22;
function leaf(i: number): string {
  const r = rng(300 + i); const depth = LEAVES - 1 - i; // 0 = the leaf just under the marked sheets
  const dx = -depth * 1.55 + (r() - .5) * 3.2, dy = depth * 2.2 + (r() - .5) * 1.6, rot = (r() - .5) * 3.2;
  const tone = 250 - Math.round(depth * 1.4 + r() * 7);
  return `<i class="leaf" style="transform:translate(${f(dx)}px,${f(dy)}px) rotate(${f(rot)}deg);background:linear-gradient(135deg,rgb(${tone},${tone - 2},${tone - 9}),rgb(${tone - 26},${tone - 28},${tone - 40}));box-shadow:inset 0 -1px 0 rgba(60,50,30,.28),inset 1px 0 0 rgba(60,50,30,.2)"></i>`;
}

export const DESK_CSS = `
.desk{display:none}
@media(min-width:1180px){
.desk{display:block;position:absolute;left:0;right:0;top:0;height:min(100%,max(780px,100vh));overflow:hidden;pointer-events:none;z-index:0}
.desk svg.defs{position:absolute;width:0;height:0}
.desk .pile{position:absolute;right:2.8vw;bottom:-1.5%;width:clamp(230px,25vw,390px);aspect-ratio:3/4;transform:rotate(-2.2deg);transform-origin:50% 100%;animation:pileIn 1.25s .15s cubic-bezier(.2,.7,.2,1) both;filter:drop-shadow(0 30px 34px rgba(0,0,0,.65)) drop-shadow(0 4px 6px rgba(0,0,0,.5))}
.desk .pile .leaf{position:absolute;inset:0;border-radius:3px;display:block}
.desk .pile .sheet{position:absolute;inset:0}
.desk .pile .sheet svg{display:block;width:100%;height:100%}
.desk .pile .sheet.under{transform:translate(-30px,-16px) rotate(-4deg)}
.desk .pile .sheet.mid{transform:translate(16px,-9px) rotate(2.6deg)}
.desk .pile .sheet.top{transform:rotate(.9deg);animation:pileSettle 9s ease-in-out infinite alternate}
.desk .m{fill:none;stroke-dasharray:1;stroke-dashoffset:1;animation:deskInk 11s ease-in-out infinite}
}
@keyframes pileIn{from{opacity:0;transform:translateY(110px) rotate(3deg)}to{opacity:1;transform:rotate(-2.2deg)}}
@keyframes pileSettle{from{transform:rotate(.9deg) translateY(0)}to{transform:rotate(.5deg) translateY(-4px)}}
@keyframes deskInk{0%,6%{stroke-dashoffset:1}18%,80%{stroke-dashoffset:0}92%,100%{stroke-dashoffset:-1}}
@media(prefers-reduced-motion:reduce){.desk .pile,.desk .pile .sheet,.desk .m{animation:none!important}.desk .m{stroke-dashoffset:0}}
`;

export function deskHtml(): string {
  const defs = `<svg class="defs" aria-hidden="true"><defs><linearGradient id="sh" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".55"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#8a7f60" stop-opacity=".16"/></linearGradient></defs></svg>`;
  const leaves = Array.from({ length: LEAVES }, (_, i) => leaf(i)).join('');
  return `<div class="desk" aria-hidden="true">${defs}<div class="pile">${leaves}${sheet(23, '2/5', 'weak', 'under', '', 'r')}${sheet(37, '3/5', 'mixed', 'mid', '', 'r')}${sheet(52, '4/5', 'good', 'top', '', 'r')}</div></div>`;
}
