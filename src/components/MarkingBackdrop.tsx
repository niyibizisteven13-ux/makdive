/**
 * The sign-in backdrop: a black sheet of ruled answer lines, with thin ticks, crosses and part marks drawing themselves in beside
 * the answers, a few at a time, the way a lecturer works down a pile. Pure SVG and CSS (no image, no video, no script), a few
 * kilobytes, and still when the visitor asks for reduced motion.
 */
type Mark = 'tick' | 'cross' | 'part';
const ROWS = 15;
// A fixed pattern, so every visit looks the same and nothing jumps when the page re-renders.
const WIDTHS = [64, 41, 78, 52, 33, 70, 47, 82, 38, 59, 74, 44, 67, 36, 55];
const MARKS: Mark[] = ['tick', 'tick', 'cross', 'tick', 'part', 'tick', 'tick', 'cross', 'tick', 'part', 'tick', 'tick', 'cross', 'tick', 'part'];
const MARK_PATH: Record<Mark, string> = { tick: 'M3 13l6 7L21 5', cross: 'M5 5l14 14M19 5L5 19', part: 'M3 13l5 6L16 7M18 17l5-5' };
const MARK_COLOR: Record<Mark, string> = { tick: '#10a37f', cross: '#ef4444', part: '#f59e0b' };

const CSS = `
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

export default function MarkingBackdrop() {
  return (
    <div className="mkb" aria-hidden="true">
      <style>{CSS}</style>
      <div className="mkb-glow" />
      <div className="mkb-sheet">
        {Array.from({ length: ROWS }, (_, i) => {
          const m = MARKS[i % MARKS.length];
          const delay = `${(i * 0.62).toFixed(2)}s`; // each row starts a little after the one above it
          return (
            <div className="mkb-row" key={i}>
              <span className="mkb-ans" style={{ width: `${Math.round(WIDTHS[i % WIDTHS.length] * 0.7)}%`, animationDelay: delay }} />
              {i % 3 === 0 && <span className="mkb-ans s" style={{ width: `${14 + (i % 5) * 4}%`, animationDelay: delay }} />}
              <span className="mkb-tot" style={{ animationDelay: delay }}>{m === 'tick' ? '1/1' : m === 'cross' ? '0/1' : '1/2'}</span>
              <svg className="mkb-mk" viewBox="0 0 24 24"><path d={MARK_PATH[m]} pathLength={1} stroke={MARK_COLOR[m]} style={{ animationDelay: delay }} /></svg>
            </div>
          );
        })}
      </div>
      <div className="mkb-vig" />
    </div>
  );
}
