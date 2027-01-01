/**
 * The SmartScan page's script, served from our own address (the site's security policy allows scripts only from it). Plain JavaScript, no libraries.
 * Live detection runs on a small copy of the video frame on the phone itself; the real detection, straightening and enhancement are done by the server
 * from the full photo, so a weak phone only has to take a good picture.
 */
export const SMARTSCAN_JS = String.raw`(() => {
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const T = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop());
const API = '/api/scan/' + encodeURIComponent(T);
const el = (t, a = {}, ...k) => { const n = document.createElement(t); for (const [x, v] of Object.entries(a)) { if (x === 'class') n.className = v; else if (x.startsWith('on')) n.addEventListener(x.slice(2), v); else if (v !== false && v != null) n.setAttribute(x, v === true ? '' : v); } for (const c of k.flat()) if (c != null) n.append(c.nodeType ? c : document.createTextNode(c)); return n; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async (path, opt = {}) => { for (let i = 0; i < 4; i++) { try { const r = await fetch(API + path, opt); if (r.status === 410) { toast('This scanning link has expired. Ask your AI app for a new one.', true); throw new Error('expired'); } const j = await r.json().catch(() => ({})); if (!r.ok) { const e = new Error(j.error || 'Something went wrong'); e.code = j.code; e.status = r.status; throw e; } return j; } catch (e) { if (e.status || e.message === 'expired' || i === 3) throw e; await sleep(600 * 2 ** i); } } };
let S = null, view = 'capture', cur = null, mode = 'document', pending = 0, stream = null, torch = false, auto = true, timer = null;
const toast = (m, bad) => { const t = $('#toast'); t.textContent = m; t.className = 'glass show' + (bad ? ' bad' : ''); clearTimeout(toast.t); toast.t = setTimeout(() => t.className = 'glass', 4200); };
const MODES = [['document', 'Document'], ['handwriting', 'Handwriting'], ['bw', 'B&W'], ['colour', 'Colour'], ['original', 'Original']];
const MODE_HELP = { document: 'Even lighting, clearer paper.', handwriting: 'Lifts faint pencil and light ink.', bw: 'Clean black and white. Keeps anything 8% darker than the paper.', colour: 'Keeps coloured ink and diagrams.', original: 'Exactly as photographed.' };

async function boot() {
  try { const l = await api('/sessions'); const id = localStorage.getItem('ss:' + T.slice(-24)); const found = l.sessions.find(x => x.id === id) || l.sessions[0]; S = found ? (await api('/sessions/' + found.id)).session : (await api('/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).session; }
  catch (e) { $('#app').replaceChildren(el('div', { class: 'card' }, el('h2', {}, 'This link has expired'), el('p', { class: 'm' }, 'Ask your AI app for a new scanning link.'))); return; }
  localStorage.setItem('ss:' + T.slice(-24), S.id); $('#exam').textContent = S.examTitle || 'Examination'; render(); poll(); if (view === 'capture') startCamera();
}
async function refresh() { S = (await api('/sessions/' + S.id)).session; render(); }
async function poll() { for (;;) { await sleep(S && S.busy ? 1200 : 4000); if (!S || S.status !== 'open') continue; try { const before = JSON.stringify(S.pages.map(p => [p.id, p.state])); const r = (await api('/sessions/' + S.id)).session; S = r; if (before !== JSON.stringify(r.pages.map(p => [p.id, p.state])) || view !== 'capture') render(); else renderBadge(); } catch (e) { if (e.status === 410) return; } } }

function render() { renderBadge(); $$('.view').forEach(v => v.hidden = v.id !== 'v-' + view); if (view === 'gallery') renderGallery(); if (view === 'page') renderPage(); if (view === 'save') renderSave(); if (view === 'capture') renderFilm(); }
function renderFilm() { $('#count').textContent = S.pages.length; const f = $('#film'); f.replaceChildren(...S.pages.map(p => el('button', { class: 'ft' + (p.issues.some(i => i.severity === 'warn') ? ' warn' : ''), onclick: () => go('page', p.id), 'aria-label': 'Page ' + p.number }, p.state === 'ready' ? el('img', { src: imgUrl(p.id, 'thumb'), alt: '' }) : el('div', { class: 'spin' }), el('b', {}, String(p.number))))); f.scrollLeft = f.scrollWidth; }
function renderBadge() { const w = S.pages.filter(p => p.state === 'queued' || p.state === 'processing').length; $('#proc').textContent = w ? 'Processing ' + w + ' page' + (w > 1 ? 's' : '') + '…' : pending ? 'Uploading…' : ''; $('#count').textContent = S.pages.length; if (view === 'capture') { const f = $('#film'); if (f && f.children.length !== S.pages.length) renderFilm(); } }
const imgUrl = (pid, which, w) => API + '/sessions/' + S.id + '/pages/' + pid + '/image?which=' + which + (w ? '&w=' + w : '') + '&v=' + (S.pages.find(p => p.id === pid) || {}).updatedKey;
function go(v, p) { view = v; if (p !== undefined) cur = p; if (v !== 'capture') stopCamera(); render(); if (v === 'capture') startCamera(); window.scrollTo(0, 0); }

/* ── Camera ─────────────────────────────────────────────────────────────── */
async function startCamera() {
  if (stream) return; const v = $('#video');
  try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } }, audio: false }); v.srcObject = stream; await v.play(); const tr = stream.getVideoTracks()[0]; const caps = tr.getCapabilities ? tr.getCapabilities() : {}; $('#torch').hidden = !caps.torch; tr.applyConstraints && caps.focusMode && caps.focusMode.includes('continuous') && tr.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {}); loop(); }
  catch (e) { $('#guide').textContent = 'Camera not available. Use "Choose photos" instead.'; $('#guide').className = 'guide warn'; }
}
function stopCamera() { clearInterval(timer); timer = null; if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; } }
let prev = null, stableSince = 0, last = null;
function loop() {
  const v = $('#video'), c = $('#overlay'), g = $('#probe'); const ctx = c.getContext('2d'), gx = g.getContext('2d', { willReadFrequently: true });
  timer = setInterval(() => {
    if (!v.videoWidth) return; c.width = v.clientWidth; c.height = v.clientHeight; const W = 160, H = Math.round(160 * v.videoHeight / v.videoWidth); g.width = W; g.height = H; gx.drawImage(v, 0, 0, W, H);
    const d = gx.getImageData(0, 0, W, H).data; const gray = new Uint8Array(W * H); let sum = 0; for (let i = 0; i < gray.length; i++) { const y = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8; gray[i] = y; sum += y; } const mean = sum / gray.length;
    // blur: variance of a simple Laplacian over the centre
    let lv = 0, ln = 0, lm = 0; const lap = []; for (let y = H * .25 | 0; y < H * .75; y++) for (let x = W * .25 | 0; x < W * .75; x++) { const i = y * W + x; const l = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - W] - gray[i + W]; lap.push(l); lm += l; ln++; } lm /= ln; for (const l of lap) lv += (l - lm) * (l - lm); lv /= ln;
    const q = detect(gray, W, H); ctx.clearRect(0, 0, c.width, c.height); let msg = 'Point the camera at the page', cls = 'guide';
    if (mean < 55) { msg = 'Too dark: add light or use the flash'; cls = 'guide warn'; } else if (q) {
      const ok = q.area > 0.3 && q.convex; const blurry = lv < 14; ctx.lineWidth = 3; ctx.strokeStyle = ok && !blurry ? '#30d158' : '#ff9f0a'; ctx.fillStyle = ok && !blurry ? 'rgba(48,209,88,.16)' : 'rgba(255,159,10,.14)'; ctx.lineJoin = 'round'; ctx.beginPath(); q.pts.forEach((p, i) => { const x = p[0] / W * c.width, y = p[1] / H * c.height; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); ctx.closePath(); ctx.fill(); ctx.stroke();
      if (q.area < 0.3) { msg = 'Move closer so the page fills the screen'; cls = 'guide warn'; } else if (q.touches) { msg = 'Part of the page is outside the frame'; cls = 'guide warn'; } else if (blurry) { msg = 'Hold steady: the picture is blurred'; cls = 'guide warn'; } else {
        const moved = prev ? Math.max(...q.pts.map((p, i) => Math.hypot(p[0] - prev[i][0], p[1] - prev[i][1]))) / W : 1; if (moved < 0.02) { if (!stableSince) stableSince = Date.now(); } else stableSince = 0; prev = q.pts; const held = stableSince ? Date.now() - stableSince : 0;
        if (auto && held > 1200) { msg = 'Captured'; cls = 'guide ok'; stableSince = 0; capture(); } else { msg = auto ? (held > 300 ? 'Hold still…' : 'Page found') : 'Page found: tap the button'; cls = 'guide ok'; } }
    } else { msg = 'No page found: try a darker surface'; cls = 'guide warn'; prev = null; stableSince = 0; }
    $('#guide').textContent = msg; $('#guide').className = cls + ' glass';
  }, 220);
}
/* A brighter-than-the-desk region: its four extreme points. A guide only; the server does the careful detection on the full photo. */
function detect(gray, W, H) {
  const h = new Array(256).fill(0); gray.forEach(v => h[v]++); let tot = gray.length, sum = 0; for (let i = 0; i < 256; i++) sum += i * h[i]; let sB = 0, wB = 0, best = 0, thr = 128; for (let t = 0; t < 256; t++) { wB += h[t]; if (!wB) continue; const wF = tot - wB; if (!wF) break; sB += t * h[t]; const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF); if (v > best) { best = v; thr = t; } }
  let tl = [1e9, 0, 0], br = [-1e9, 0, 0], tr = [-1e9, 0, 0], bl = [1e9, 0, 0], n = 0, touch = 0; for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (gray[y * W + x] > thr) { n++; const s = x + y, d = x - y; if (s < tl[0]) tl = [s, x, y]; if (s > br[0]) br = [s, x, y]; if (d > tr[0]) tr = [d, x, y]; if (d < bl[0]) bl = [d, x, y]; if (x < 2 || y < 2 || x > W - 3 || y > H - 3) touch++; }
  if (n < W * H * .12 || n > W * H * .95) return null; const pts = [[tl[1], tl[2]], [tr[1], tr[2]], [br[1], br[2]], [bl[1], bl[2]]]; const area = Math.abs(pts.reduce((a, p, i) => { const q = pts[(i + 1) % 4]; return a + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2 / (W * H);
  const cr = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); const convex = pts.every((_, i) => cr(pts[i], pts[(i + 1) % 4], pts[(i + 2) % 4]) > 0); return { pts, area, convex, touches: touch > 6 };
}
async function capture() {
  const v = $('#video'); if (!v.videoWidth) return; const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0); navigator.vibrate && navigator.vibrate(30); $('#flash').className = 'on'; setTimeout(() => $('#flash').className = '', 120);
  c.toBlob(b => upload(b, 'page-' + Date.now() + '.jpg'), 'image/jpeg', 0.93);
}
async function upload(blob, name, replaceId) {
  pending++; renderBadge(); try { const fd = new FormData(); fd.append('page', blob, name); const r = await api('/sessions/' + S.id + '/pages' + (replaceId ? '?replace=' + replaceId : ''), { method: 'POST', body: fd }); if (r.duplicateUpload) toast('That photo was already added.'); await refresh(); return r; }
  catch (e) { toast('A photo could not be sent: ' + e.message + ' Try again.', true); const b = el('button', { class: 'retry', onclick: () => { b.remove(); upload(blob, name, replaceId); } }, 'Retry sending'); $('#retries').append(b); } finally { pending--; renderBadge(); }
}
window.addEventListener('beforeunload', e => { if (pending > 0) { e.preventDefault(); e.returnValue = ''; } });

/* ── Gallery ────────────────────────────────────────────────────────────── */
function flagOf(p) { if (p.state === 'failed') return el('span', { class: 'flag bad', title: p.error || 'Failed' }, '!'); if (p.state !== 'ready') return null; const w = p.issues.filter(i => i.severity === 'warn'); return w.length ? el('span', { class: 'flag', title: w.map(i => i.message).join('\n') }, '!') : null; }
function stateLabel(p) { if (p.state === 'failed') return el('span', { class: 'b bad' }, 'Failed'); if (p.state !== 'ready') return el('span', { class: 'b' }, 'Processing'); const w = p.issues.filter(i => i.severity === 'warn'); return w.length ? el('span', { class: 'b warn' }, w.length + ' warning' + (w.length > 1 ? 's' : '')) : el('span', { class: 'b ok' }, 'Good'); }
function renderGallery() {
  const g = $('#grid'); g.replaceChildren(...S.pages.map((p, i) => el('div', { class: 'tile', draggable: true, 'data-id': p.id, ondragstart: e => e.dataTransfer.setData('text/plain', p.id), ondragover: e => e.preventDefault(), ondrop: async e => { e.preventDefault(); const from = e.dataTransfer.getData('text/plain'); if (from && from !== p.id) { const ids = S.pages.map(x => x.id); ids.splice(ids.indexOf(from), 1); ids.splice(ids.indexOf(p.id), 0, from); await reorder(ids); } } },
    el('div', { class: 'th', onclick: () => go('page', p.id) }, p.state === 'ready' ? el('img', { src: imgUrl(p.id, 'thumb'), alt: 'Page ' + p.number }) : el('div', { class: 'spin' }), el('span', { class: 'num' }, String(p.number)), flagOf(p)),
    el('div', { class: 'tl' }, stateLabel(p), el('div', { class: 'mv' }, el('button', { class: 'i', disabled: i === 0, onclick: () => move(i, -1), 'aria-label': 'Move earlier' }, '◀'), el('button', { class: 'i', disabled: i === S.pages.length - 1, onclick: () => move(i, 1), 'aria-label': 'Move later' }, '▶'))))));
  $('#sum').textContent = S.pages.length + ' page' + (S.pages.length === 1 ? '' : 's') + (S.warnings ? ' · ' + S.warnings + ' warning' + (S.warnings > 1 ? 's' : '') : '') + (S.incomplete ? ' · ' + S.incomplete : ''); $('#toSave').disabled = !S.pages.length;
}
async function move(i, d) { const ids = S.pages.map(p => p.id); const j = i + d; if (j < 0 || j >= ids.length) return; [ids[i], ids[j]] = [ids[j], ids[i]]; await reorder(ids); }
async function reorder(ids) { try { S = (await api('/sessions/' + S.id + '/order', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order: ids }) })).session; render(); } catch (e) { toast(e.message, true); } }

/* ── One page: compare, mode, rotate, crop, retake, delete ────────────────── */
let showing = 'enhanced', crop = null;
function renderPage() {
  const p = S.pages.find(x => x.id === cur); if (!p) return go('gallery'); $('#pg-title').textContent = 'Page ' + p.number; const box = $('#pg-img'); box.replaceChildren();
  if (crop) { $('#issues').className = ''; $('#issues').replaceChildren(); $('#pg-note').textContent = ''; renderCrop(p); return; }
  const src = p.state === 'ready' ? imgUrl(p.id, showing, 1400) : imgUrl(p.id, 'original', 900); box.append(el('img', { src, alt: showing, class: 'full' })); 
  $('#modes').replaceChildren(...MODES.map(([k, n]) => el('button', { class: 'chip' + (p.mode === k ? ' on' : ''), onclick: () => adjust(p.id, { mode: k }) }, n))); $('#mode-help').textContent = MODE_HELP[p.mode];
  $('#issues').className = p.issues.length ? 'group' : ''; $('#issues').replaceChildren(...p.issues.map(i => el('div', { class: 'iss ' + i.severity }, i.message)));
  $('#pg-note').textContent = p.state === 'ready' ? (p.note || '') : p.state === 'failed' ? (p.error || 'Processing failed.') : 'Processing this page…';
}
async function adjust(pid, patch) { try { S = (await api('/sessions/' + S.id + '/pages/' + pid, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) })).session; render(); } catch (e) { toast(e.message, true); } }
function renderCrop(p) {
  const box = $('#pg-img'); const img = new Image(); img.src = imgUrl(p.id, 'original', 1600); const cv = el('canvas', { class: 'crop' }); box.append(cv);
  img.onload = () => { const rot = p.rotate; const sw = rot % 180 ? img.height : img.width, sh = rot % 180 ? img.width : img.height; const maxW = Math.min(box.clientWidth || 600, 900); const sc = maxW / sw; cv.width = sw * sc; cv.height = sh * sc; const x = cv.getContext('2d');
    if (!crop.pts) { const c = p.corners || { tl: { x: .08, y: .08 }, tr: { x: .92, y: .08 }, br: { x: .92, y: .92 }, bl: { x: .08, y: .92 } }; crop.pts = [c.tl, c.tr, c.br, c.bl].map(q => ({ x: q.x, y: q.y })); }
    const draw = () => { x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, cv.width, cv.height); x.save(); x.translate(cv.width / 2, cv.height / 2); x.rotate(rot * Math.PI / 180); x.drawImage(img, -img.width * sc / 2, -img.height * sc / 2, img.width * sc, img.height * sc); x.restore();
      x.fillStyle = 'rgba(0,0,0,.45)'; x.beginPath(); x.rect(0, 0, cv.width, cv.height); x.moveTo(crop.pts[0].x * cv.width, crop.pts[0].y * cv.height); crop.pts.slice(1).forEach(q => x.lineTo(q.x * cv.width, q.y * cv.height)); x.closePath(); x.fill('evenodd'); x.strokeStyle = '#0a84ff'; x.lineWidth = 3; x.beginPath(); crop.pts.forEach((q, i) => i ? x.lineTo(q.x * cv.width, q.y * cv.height) : x.moveTo(q.x * cv.width, q.y * cv.height)); x.closePath(); x.stroke(); crop.pts.forEach(q => { x.fillStyle = 'rgba(255,255,255,.92)'; x.shadowColor = 'rgba(0,0,0,.5)'; x.shadowBlur = 8; x.beginPath(); x.arc(q.x * cv.width, q.y * cv.height, 14, 0, 7); x.fill(); x.shadowBlur = 0; x.strokeStyle = '#0a84ff'; x.lineWidth = 3; x.stroke(); }); };
    let drag = -1; const pos = e => { const r = cv.getBoundingClientRect(); return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) }; };
    cv.onpointerdown = e => { const m = pos(e); let b = 1e9; crop.pts.forEach((q, i) => { const d = Math.hypot((q.x - m.x) * cv.width, (q.y - m.y) * cv.height); if (d < b) { b = d; drag = i; } }); if (b > 46) drag = -1; else cv.setPointerCapture(e.pointerId); };
    cv.onpointermove = e => { if (drag < 0) return; crop.pts[drag] = pos(e); draw(); }; cv.onpointerup = () => { drag = -1; }; draw(); };
  $('#crop-bar').hidden = false; $('#normal-bar').hidden = true;
}
/* ── Save ───────────────────────────────────────────────────────────────── */
function renderSave() {
  $('#reg').value = S.registrationNumber || $('#reg').value || ''; const w = S.pages.filter(p => p.issues.some(i => i.severity === 'warn')); const rows = [...(S.incomplete ? [el('div', { class: 'iss warn' }, S.incomplete)] : []), ...w.flatMap(p => p.issues.filter(i => i.severity === 'warn').map(i => el('div', { class: 'iss warn' }, el('span', {}, el('b', {}, 'Page ' + p.number + ' · '), i.message))))]; $('#warnbox').style.display = rows.length ? '' : 'none'; $('#warnbox').replaceChildren(...rows);
  $('#ack-row').hidden = !(w.length || S.incomplete); $('#save-sum').textContent = S.pages.length + ' page' + (S.pages.length === 1 ? '' : 's') + ' will be saved as one script, with the original photos kept beside the enhanced pages.';
}
async function save() {
  const reg = $('#reg').value.trim(); if (!reg) { toast('Enter the student\u2019s registration number first.', true); return; } $('#do-save').disabled = true;
  try { const r = await api('/sessions/' + S.id + '/save', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ registrationNumber: reg, acknowledgeWarnings: $('#ack').checked, acknowledgeIncomplete: $('#ack').checked }) }); localStorage.removeItem('ss:' + T.slice(-24)); $('#app').replaceChildren(el('div', { class: 'card' }, (() => { const t = el('div', { class: 'tick' }); t.innerHTML = '<svg class="ic"><use href="#i-check"/></svg>'; return t; })(), el('h2', {}, 'Saved'), el('p', { class: 'm', style: 'margin-top:8px' }, r.pages + ' page' + (r.pages === 1 ? '' : 's') + ' saved for ' + r.registrationNumber + '. Go back to your AI app to mark it.'), el('button', { class: 'btn', onclick: () => { location.reload(); } }, 'Scan another student'))); stopCamera(); }
  catch (e) { toast(e.message, true); $('#do-save').disabled = false; }
}
/* ── Wiring ─────────────────────────────────────────────────────────────── */
document.addEventListener('DOMContentLoaded', () => {
  $('#shutter').onclick = capture; $('#torch').onclick = async () => { torch = !torch; try { await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ torch }] }); $('#torch').classList.toggle('on', torch); } catch { toast('Flash is not available on this camera.'); } };
  $('#auto').onclick = () => { auto = !auto; $('#auto').classList.toggle('on', auto); toast(auto ? 'Automatic capture on' : 'Automatic capture off: tap the shutter'); };
  $('#pick').onchange = async e => { for (const f of e.target.files) await upload(f, f.name); e.target.value = ''; }; $('#to-gallery').onclick = () => go('gallery'); $('#back-cap').onclick = () => go('capture'); $('#add-more').onclick = () => go('capture');
  $('#toSave').onclick = () => go('save'); $('#back-gal').onclick = () => go('gallery'); $('#pg-back').onclick = () => { crop = null; $('#crop-bar').hidden = true; $('#normal-bar').hidden = false; go('gallery'); };
  $('#do-save').onclick = save; $('#cancel-scan').onclick = async () => { if (confirm('Discard this scan? The photos will not be saved.')) { await api('/sessions/' + S.id + '/cancel', { method: 'POST' }); localStorage.removeItem('ss:' + T.slice(-24)); location.reload(); } };
  const holdOn = () => { showing = 'original'; renderPage(); }, holdOff = () => { showing = 'enhanced'; renderPage(); }; const cmp = $('#cmp'); cmp.onpointerdown = holdOn; cmp.onpointerup = cmp.onpointerleave = cmp.onpointercancel = holdOff;
  $('#rot-l').onclick = () => adjust(cur, { rotate: (S.pages.find(p => p.id === cur).rotate + 90) % 360 });
  $('#crop').onclick = () => { crop = {}; renderPage(); }; $('#auto-crop').onclick = () => adjust(cur, { corners: null, autoCrop: true });
  $('#crop-ok').onclick = async () => { const [tl, tr, br, bl] = crop.pts; crop = null; $('#crop-bar').hidden = true; $('#normal-bar').hidden = false; await adjust(cur, { corners: { tl, tr, br, bl } }); }; $('#crop-cancel').onclick = () => { crop = null; $('#crop-bar').hidden = true; $('#normal-bar').hidden = false; renderPage(); };
  $('#retake').onclick = () => { const id = cur; retakeId = id; go('capture'); toast('Take the new photo: it replaces page ' + S.pages.find(p => p.id === id).number + '.'); };
  $('#del').onclick = async () => { if (!confirm('Delete this page?')) return; try { await api('/sessions/' + S.id + '/pages/' + cur, { method: 'DELETE' }); await refresh(); go('gallery'); } catch (e) { toast(e.message, true); } };
  boot();
});
let retakeId = null; const _upload = upload; upload = async (b, n, r) => { const id = retakeId; retakeId = null; const res = await _upload(b, n, r || id); if (id) go('gallery'); return res; };
})();`;
