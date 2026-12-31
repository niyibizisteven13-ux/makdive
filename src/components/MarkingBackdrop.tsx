import { BACKDROP_CSS, MARK_COLOR, MARK_PATH, MARK_TOTAL, backdropRows } from '../../shared/markingBackdrop';

/**
 * The sign-in backdrop: a black sheet of ruled answer lines, with thin ticks, crosses and part marks drawing themselves in beside
 * the answers, a few at a time, the way a lecturer works down a pile. Pure SVG and CSS (no image, no video, no script), and still
 * when the visitor asks for reduced motion. The pattern and styles are shared with the home page (shared/markingBackdrop.ts).
 */
export default function MarkingBackdrop() {
  return (
    <div className="mkb" aria-hidden="true">
      <style>{BACKDROP_CSS}</style>
      <div className="mkb-glow" />
      <div className="mkb-sheet">
        {backdropRows().map((r, i) => (
          <div className="mkb-row" key={i}>
            <span className="mkb-ans" style={{ width: `${r.width}%`, animationDelay: r.delay }} />
            {r.short && <span className="mkb-ans s" style={{ width: `${r.short}%`, animationDelay: r.delay }} />}
            <span className="mkb-tot" style={{ animationDelay: r.delay }}>{MARK_TOTAL[r.mark]}</span>
            <svg className="mkb-mk" viewBox="0 0 24 24"><path d={MARK_PATH[r.mark]} pathLength={1} stroke={MARK_COLOR[r.mark]} style={{ animationDelay: r.delay }} /></svg>
          </div>
        ))}
      </div>
      <div className="mkb-vig" />
    </div>
  );
}
