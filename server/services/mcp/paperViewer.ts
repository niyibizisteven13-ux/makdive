import type { McpResource } from './protocol.js';
import { SCOPE_EXAMS_MARK } from './examTools.js';

export const VIEWER_URI = 'ui://widget/makdive-marked-paper-v1.html';

/**
 * The marked-paper viewer that ChatGPT shows under an answer. One self-contained page (no libraries): pinch, double-tap and drag to zoom into the
 * student's own writing, jump to a question's page, flip between the marks and the untouched original, and change a mark without leaving the chat.
 * It asks for the right picture size for the screen (small phones get small pictures, zoomed views get the largest).
 * Page text is written with string joins, not template literals, so it can live inside this file.
 */
const HTML = String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Marked paper</title>
<style>
:root{--bg:#fff;--card:#f5f5f7;--ink:#1d1d1f;--mute:#6e6e73;--line:#e5e5ea;--green:#10a37f;--red:#d93025;--amber:#c77700;color-scheme:light dark}
@media(prefers-color-scheme:dark){:root{--bg:#1a1a1c;--card:#2a2a2d;--ink:#f5f5f7;--mute:#a1a1a6;--line:#38383b}}
html[data-theme=dark]{--bg:#1a1a1c;--card:#2a2a2d;--ink:#f5f5f7;--mute:#a1a1a6;--line:#38383b}html[data-theme=light]{--bg:#fff;--card:#f5f5f7;--ink:#1d1d1f;--mute:#6e6e73;--line:#e5e5ea}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.w{padding:14px 14px 16px;display:grid;gap:12px;max-width:760px;margin:0 auto}
.head{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.head .t{flex:1;min-width:150px}.head b{font-size:17px;letter-spacing:-.02em;display:block}.head span{color:var(--mute);font-size:12.5px}
.score{display:flex;align-items:baseline;gap:6px;font-weight:700;font-size:28px;letter-spacing:-.04em}.score small{font-size:13px;color:var(--mute);font-weight:500;letter-spacing:0}
.pill{padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;background:var(--card);color:var(--mute)}.pill.ok{color:var(--green)}
.seg{display:flex;background:var(--card);border-radius:11px;padding:3px;gap:3px}.seg button{flex:1;min-height:34px;border:0;border-radius:9px;background:transparent;color:var(--mute);font:inherit;font-size:13px;font-weight:600;cursor:pointer}.seg button[aria-pressed=true]{background:var(--bg);color:var(--ink);box-shadow:0 1px 3px rgba(0,0,0,.18)}
.chips{display:flex;gap:7px;overflow-x:auto;scrollbar-width:none;padding:1px 0}.chips::-webkit-scrollbar{display:none}
.chip{flex:none;min-height:40px;padding:0 13px;border-radius:12px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font:inherit;font-size:13px;cursor:pointer;display:flex;flex-direction:column;justify-content:center;align-items:flex-start;line-height:1.15}
.chip b{font-size:13px}.chip small{color:var(--mute);font-size:11.5px}.chip[aria-pressed=true]{border-color:var(--green);box-shadow:0 0 0 1px var(--green)}.chip.low small{color:var(--amber)}
.stage{position:relative;height:clamp(380px,112vw,620px);background:var(--card);border-radius:16px;overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none;cursor:grab}
.pan{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform}.pan img{display:block;width:100%;height:auto;pointer-events:none;-webkit-user-drag:none}
.sk{position:absolute;inset:0;display:grid;place-items:center;color:var(--mute);font-size:13px}
.tools{position:absolute;right:10px;bottom:10px;display:flex;gap:6px}.tb{width:38px;height:38px;border-radius:50%;border:0;background:rgba(0,0,0,.62);color:#fff;font-size:18px;line-height:1;cursor:pointer;backdrop-filter:blur(6px)}
.pg{position:absolute;left:10px;bottom:10px;background:rgba(0,0,0,.62);color:#fff;border-radius:999px;padding:5px 11px;font-size:12px;font-weight:600}
.strip{display:flex;gap:7px;overflow-x:auto;scrollbar-width:none}.strip::-webkit-scrollbar{display:none}.th{flex:none;width:46px;height:62px;border-radius:8px;border:2px solid transparent;background:var(--card);padding:0;overflow:hidden;cursor:pointer}.th[aria-current=true]{border-color:var(--green)}.th img{width:100%;height:100%;object-fit:cover;display:block}
.bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.btn{min-height:38px;padding:0 15px;border-radius:999px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font:inherit;font-size:13px;font-weight:600;cursor:pointer}.btn.p{background:var(--ink);color:var(--bg);border-color:var(--ink)}.btn:disabled{opacity:.5}
.hint{color:var(--mute);font-size:12px;margin:0}
.sheet{display:grid;gap:10px;background:var(--card);border-radius:16px;padding:14px}.sheet h4{margin:0;font-size:15px}.row{display:flex;align-items:center;gap:10px}.step{width:42px;height:42px;border-radius:50%;border:1px solid var(--line);background:var(--bg);color:var(--ink);font-size:20px;cursor:pointer}.val{font-size:26px;font-weight:700;min-width:70px;text-align:center;letter-spacing:-.03em}
.sheet input{min-height:40px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--ink);padding:0 12px;font:inherit;width:100%}.msg{font-size:13px;color:var(--mute)}.msg.err{color:var(--red)}
.empty{padding:28px 10px;text-align:center;color:var(--mute)}
</style></head><body><div class="w" id="app" aria-live="polite"><div class="empty">Loading the marked paper…</div></div>
<script>
(function(){
var W=[640,1100,1800,2600],S={d:null,which:'marked',page:1,q:null,scale:1,x:0,y:0,nat:{w:1,h:1},sheet:false,busy:'',msg:'',err:false,ver:''},app=document.getElementById('app'),stage=null,pan=null,img=null;
function g(){return window.openai||{}}
function out(){var o=g().toolOutput;return o&&typeof o==='object'?(o.structuredContent||o):null}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function pick(css){var need=css*Math.min(3,(window.devicePixelRatio||1)),i;for(i=0;i<W.length;i++)if(W[i]>=need)return W[i];return W[W.length-1]}
function src(which,n,w){var d=S.d;return d.pagesUrl+'/'+which+'/'+n+'?w='+w+'&e=1&v='+encodeURIComponent(S.ver||d.version||'')}
function pages(){var d=S.d;return S.which==='marked'?d.markedPages:d.originalPages}
function size(){return stage?stage.clientWidth:360}
function clamp(){var w=size(),h=stage.clientHeight,iw=w*S.scale,ih=w*(S.nat.h/S.nat.w)*S.scale;
  S.x=iw<=w?(w-iw)/2:Math.min(0,Math.max(w-iw,S.x));S.y=ih<=h?0:Math.min(0,Math.max(h-ih,S.y))}
function apply(){if(!pan)return;clamp();pan.style.width=size()+'px';pan.style.transform='translate('+S.x+'px,'+S.y+'px) scale('+S.scale+')'}
function sharp(){var w=pick(size()*Math.max(1,S.scale));if(img&&img.dataset.w!=String(w)){var n=new Image();n.onload=function(){if(img){img.src=n.src;img.dataset.w=String(w)}};n.src=src(S.which,S.page,w)}}
function zoomAt(f,cx,cy){var o=S.scale,n=Math.max(1,Math.min(6,o*f));if(n===o)return;S.x=cx-(cx-S.x)*(n/o);S.y=cy-(cy-S.y)*(n/o);S.scale=n;apply();sharp()}
function reset(){S.scale=1;S.x=0;S.y=0;apply()}
function load(){if(!stage)return;var w=pick(size());pan.innerHTML='<img alt="Page '+S.page+' of the '+S.which+' paper" decoding="async">';img=pan.firstChild;img.dataset.w=String(w);
  img.onload=function(){S.nat={w:img.naturalWidth||1,h:img.naturalHeight||1};var sk=stage.querySelector('.sk');if(sk)sk.remove();reset();sharp()};
  img.onerror=function(){var sk=stage.querySelector('.sk');if(sk)sk.textContent='This page could not be loaded.'};img.src=src(S.which,S.page,w);reset();
  var pg=stage.querySelector('.pg');if(pg)pg.textContent='Page '+S.page+' of '+pages()}
function go(n,which){var d=S.d;if(which&&which!==S.which){if(which==='original'&&!d.originalPages)return;S.which=which}n=Math.max(1,Math.min(pages(),n));S.page=n;draw(false);}
function qPage(q){return q.pages&&q.pages.length?Math.min(q.pages[0],S.d.markedPages):null}
function draw(full){
  var d=S.d;if(!d){return}if(!d.ready){app.innerHTML='<div class="empty">'+esc(d.message||'Not ready yet.')+'</div>';return}
  var hasO=d.originalPages>0,qs=d.questions||[];
  var head='<div class="head"><div class="t"><b>'+esc(d.student.registrationNumber)+'</b><span>'+esc((d.exam.course?d.exam.course+' · ':'')+d.exam.title)+'</span></div><div class="score">'+esc(d.total)+'<small>/ '+esc(d.maxTotal)+' · '+esc(d.grade)+'</small></div><span class="pill '+(d.released?'ok':'')+'">'+(d.released?'Released':d.approved?'Approved':'Not approved')+'</span></div>';
  var chips='<div class="chips" role="group" aria-label="Questions">'+qs.map(function(q){var p=qPage(q);return '<button class="chip'+(q.marks!=null&&q.marks<q.maxMarks?' low':'')+'" data-q="'+esc(q.number)+'" aria-pressed="'+(S.q===q.number)+'"><b>Q'+esc(q.number)+'</b><small>'+(q.marks==null?'–':esc(q.marks))+' / '+esc(q.maxMarks)+(p?' · p'+p:'')+'</small></button>'}).join('')+'</div>';
  var toggle=hasO?'<div class="seg" role="group" aria-label="Paper"><button data-w="marked" aria-pressed="'+(S.which==='marked')+'">With marks</button><button data-w="original" aria-pressed="'+(S.which==='original')+'">Original writing</button></div>':'';
  var strip='';if(pages()>1){strip='<div class="strip" role="tablist" aria-label="Pages">';for(var i=1;i<=pages();i++)strip+='<button class="th" role="tab" data-p="'+i+'" aria-current="'+(i===S.page)+'" aria-label="Page '+i+'"><img loading="lazy" alt="" src="'+src(S.which,i,640)+'"></button>';strip+='</div>'}
  var sheet='';
  if(S.sheet){var q=qs.filter(function(x){return x.number===S.q})[0];if(q){sheet='<div class="sheet"><h4>Change the mark for question '+esc(q.number)+'</h4><div class="row"><button class="step" data-s="-1" aria-label="Less">−</button><div class="val" id="val">'+esc(S.val==null?q.marks:S.val)+'</div><button class="step" data-s="1" aria-label="More">+</button><span class="msg">out of '+esc(q.maxMarks)+'</span></div><input id="why" placeholder="Reason (kept in the audit trail)" maxlength="200" value="'+esc(S.why||'')+'"><div class="bar"><button class="btn p" data-a="apply"'+(S.busy?' disabled':'')+'>'+(S.busy?'Saving…':'Save and redraw')+'</button><button class="btn" data-a="cancel">Cancel</button></div></div>'}}
  var bar='<div class="bar">'+(S.q&&d.canChange&&!S.sheet?'<button class="btn" data-a="change">Change Q'+esc(S.q)+' mark</button>':'')+'<button class="btn" data-a="reload">Refresh</button>'+(S.msg?'<span class="msg'+(S.err?' err':'')+'">'+esc(S.msg)+'</span>':'')+'</div>';
  app.innerHTML=head+chips+toggle+'<div class="stage" id="stage" aria-label="Paper. Pinch or double-tap to zoom, drag to move."><div class="pan" id="pan"></div><div class="sk">Loading page…</div><div class="pg"></div><div class="tools"><button class="tb" data-z="0.7" aria-label="Zoom out">−</button><button class="tb" data-z="1.5" aria-label="Zoom in">+</button></div></div>'+strip+sheet+bar+'<p class="hint">Pinch or double-tap to zoom into the writing. Tap a question to jump to its page.</p>';
  stage=document.getElementById('stage');pan=document.getElementById('pan');bind();load();notify()}
var ptrs={},last=0,startD=0,startS=1;
function bind(){
  stage.addEventListener('pointerdown',function(e){stage.setPointerCapture(e.pointerId);ptrs[e.pointerId]={x:e.clientX,y:e.clientY};var ks=Object.keys(ptrs);if(ks.length===2){var a=ptrs[ks[0]],b=ptrs[ks[1]];startD=Math.hypot(a.x-b.x,a.y-b.y);startS=S.scale}
    var now=Date.now();if(ks.length===1&&now-last<300){var r=stage.getBoundingClientRect();if(S.scale>1.2){reset();sharp()}else zoomAt(2.6,e.clientX-r.left,e.clientY-r.top)}last=now});
  stage.addEventListener('pointermove',function(e){var p=ptrs[e.pointerId];if(!p)return;var ks=Object.keys(ptrs),r=stage.getBoundingClientRect();
    if(ks.length===2){ptrs[e.pointerId]={x:e.clientX,y:e.clientY};var a=ptrs[ks[0]],b=ptrs[ks[1]],dd=Math.hypot(a.x-b.x,a.y-b.y);if(startD>0)zoomAt((startS*dd/startD)/S.scale,(a.x+b.x)/2-r.left,(a.y+b.y)/2-r.top)}
    else{S.x+=e.clientX-p.x;S.y+=e.clientY-p.y;ptrs[e.pointerId]={x:e.clientX,y:e.clientY};apply()}});
  function up(e){delete ptrs[e.pointerId];startD=0}stage.addEventListener('pointerup',up);stage.addEventListener('pointercancel',up);
  stage.addEventListener('wheel',function(e){if(!e.ctrlKey&&!e.metaKey&&S.scale<=1)return;e.preventDefault();var r=stage.getBoundingClientRect();zoomAt(e.deltaY<0?1.15:0.87,e.clientX-r.left,e.clientY-r.top)},{passive:false});
}
function notify(){try{var h=document.documentElement.scrollHeight;if(g().notifyIntrinsicHeight)g().notifyIntrinsicHeight(h)}catch(x){}}
function call(name,args){var o=g();if(o.callTool)return o.callTool(name,args).then(function(r){if(r&&r.structuredContent)return r.structuredContent;if(r&&r.content&&r.content[0]&&r.content[0].text){try{return JSON.parse(r.content[0].text)}catch(x){}}return r});return Promise.reject(new Error('This chat cannot run Makdive actions from here. Ask in the chat instead.'))}
function refresh(wait){var d=S.d,old=S.ver||d.version,tries=0;function once(){return call('makdive_show_marked_paper',{examId:d.examId,registrationNumber:d.student.registrationNumber}).then(function(n){if(n&&n.ready){if(!wait||n.version!==old||tries>22){S.d=n;S.ver=n.version;S.busy='';S.msg=wait&&n.version===old?'Saved. The marked paper is still being redrawn: press Refresh in a minute.':wait?'Marked paper updated.':'';S.err=false;S.sheet=false;draw();return}}
    if(++tries<=22&&wait)return new Promise(function(r){setTimeout(r,4000)}).then(once);S.busy='';S.msg=(n&&n.message)||'Not ready yet.';draw()})}
  return once().catch(function(e){S.busy='';S.msg=e.message||'Could not refresh.';S.err=true;draw()})}
app.addEventListener('click',function(e){var t=e.target.closest('[data-q],[data-w],[data-p],[data-z],[data-a],[data-s]');if(!t)return;var d=S.d;
  if(t.dataset.q){S.q=S.q===t.dataset.q?null:t.dataset.q;var q=(d.questions||[]).filter(function(x){return x.number===t.dataset.q})[0],p=q&&qPage(q);S.sheet=false;if(S.q&&p)S.page=p;draw()}
  else if(t.dataset.w){S.which=t.dataset.w;S.page=Math.min(S.page,pages());draw()}
  else if(t.dataset.p){S.page=+t.dataset.p;draw()}
  else if(t.dataset.z){var r=stage.getBoundingClientRect();zoomAt(+t.dataset.z,r.width/2,r.height/2)}
  else if(t.dataset.s){var q2=(d.questions||[]).filter(function(x){return x.number===S.q})[0];if(!q2)return;var cur=S.val==null?q2.marks:S.val,step=0.5;cur=Math.max(0,Math.min(q2.maxMarks,(cur||0)+(+t.dataset.s)*1));S.val=cur;document.getElementById('val').textContent=cur}
  else if(t.dataset.a==='change'){S.sheet=true;S.val=null;S.msg='';draw()}
  else if(t.dataset.a==='cancel'){S.sheet=false;draw()}
  else if(t.dataset.a==='reload'){S.msg='';refresh(false)}
  else if(t.dataset.a==='apply'){var q3=(d.questions||[]).filter(function(x){return x.number===S.q})[0],why=document.getElementById('why').value.trim()||'Adjusted after review',v=S.val==null?q3.marks:S.val;S.why=why;S.busy='1';S.msg='';draw();
    call('makdive_adjust_mark',{examId:d.examId,registrationNumber:d.student.registrationNumber,question:S.q,marks:v,reason:why}).then(function(r){if(r&&r.error){S.busy='';S.msg=r.error;S.err=true;draw();return}S.msg='Saved. Redrawing the marked paper…';S.err=false;refresh(true)}).catch(function(x){S.busy='';S.msg=x.message||'The mark could not be changed.';S.err=true;draw()})}});
function start(){var o=out();if(o&&o.ready!==undefined){if(!S.d||S.d.student&&o.student&&(S.d.student.registrationNumber!==o.student.registrationNumber||S.d.examId!==o.examId)){S.page=1;S.q=null;S.which='marked'}S.d=o;S.ver=o.version||'';draw()}}
window.addEventListener('openai:set_globals',start);
window.addEventListener('message',function(e){var m=e.data;if(m&&m.jsonrpc==='2.0'&&m.method==='ui/notifications/tool-result'&&m.params&&m.params.structuredContent){S.d=m.params.structuredContent;S.ver=S.d.version||'';draw()}});
var th=g().theme;if(th)document.documentElement.dataset.theme=th;window.addEventListener('resize',function(){if(stage){apply();sharp()}});
start();setTimeout(start,400);
})();
</script></body></html>`;

/** The page ChatGPT shows. Pictures load from this site, so it is named as the only outside place the page may load from. */
export function paperViewerResource(origin: () => string): McpResource {
  const csp = () => ({ resourceDomains: [origin()], connectDomains: [] as string[] });
  return {
    uri: VIEWER_URI, name: 'makdive-marked-paper', title: 'Marked paper viewer', description: 'Shows one student\u2019s marked paper with ticks, crosses and marks, zoomable, with a switch to the original writing.',
    mimeType: 'text/html;profile=mcp-app', scope: SCOPE_EXAMS_MARK, text: () => HTML,
    get meta() { const c = csp(); return { ui: { csp: c, prefersBorder: true }, 'openai/widgetCSP': { resource_domains: c.resourceDomains, connect_domains: c.connectDomains }, 'openai/widgetPrefersBorder': true, 'openai/widgetDescription': 'The marked paper with ticks, crosses and marks. Zoom in to read the student\u2019s writing, jump to a question, or change a mark.' }; },
  };
}
