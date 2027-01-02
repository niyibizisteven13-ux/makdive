import { createContext, useContext, type ReactNode } from 'react';
import { useLive } from '../live/live';
import { clearCache } from '../live/cache';
import { stopLive } from '../live/live';
import { lockVault } from '../vault/session';
import SecurityNotice from './SecurityNotice';
import { authService, type User } from '../auth/authService';

/** The signed-in layout every Makdive page shares: sidebar on a laptop, tab bar on a phone, light or dark by the device. */
export const ICONS: Record<string, ReactNode> = {
  grid: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /></>,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>,
  archive: <><rect x="3" y="3" width="18" height="5" rx="1" /><path d="M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4" /></>,
  file: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6M9 13h6M9 17h6" /></>,
  users: <><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8" /></>,
  book: <><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></>,
  plug: <><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" /></>,
  out: <><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><path d="M16 17l5-5-5-5M21 12H9" /></>,
  lock: <><rect x="4.5" y="10.5" width="15" height="10" rx="2.5" /><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" /></>,
  plus: <path d="M12 5v14M5 12h14" />, right: <path d="M9 18l6-6-6-6" />,
};
export const Ic = ({ n, s = 18 }: { n: keyof typeof ICONS; s?: number }) => <svg aria-hidden width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{ICONS[n]}</svg>;
export const Logo = ({ s = 26 }: { s?: number }) => <svg role="img" aria-label="Makdive" width={s} height={s} viewBox="0 0 64 64" fill="none"><path d="M11 42V12L32 54 53 12v30" stroke="currentColor" strokeWidth="7" strokeLinejoin="miter" /></svg>;

export const NAV: Array<{ k: string; label: string; href: string; icon: keyof typeof ICONS; tab?: boolean }> = [
  { k: 'dash', label: 'Dashboard', href: '/dashboard', icon: 'grid' },
  { k: 'exams', label: 'Exams', href: '/exams', icon: 'file' },
  { k: 'records', label: 'Records', href: '/records', icon: 'users' },
  { k: 'vault', label: 'Sealed archive', href: '/sealed', icon: 'lock', tab: false },
  { k: 'archive', label: 'Archive', href: '/archive', icon: 'archive', tab: false },
  { k: 'nb', label: 'Notebooks', href: '/notebooks', icon: 'book' },
  { k: 'connect', label: 'Connect', href: '/connect', icon: 'plug' },
];

export const SHELL_CSS = `
.dz{--bg:#f5f5f7;--card:#fff;--ink:#1d1d1f;--mute:#6e6e73;--line:#e5e5ea;--fill:#ececf0;--green:#10a37f;--amber:#c77700;--red:#d93025;--ring:#e5e5ea;
position:fixed;inset:0;z-index:40;overflow-y:auto;overflow-x:hidden;background:var(--bg);color:var(--ink);font:15px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
@media(prefers-color-scheme:dark){.dz{--bg:#000;--card:#111113;--ink:#f5f5f7;--mute:#98989d;--line:#232326;--fill:#1c1c1e;--ring:#2c2c2e}}
.dz *{box-sizing:border-box}
.dz,.dz *{scrollbar-width:none;-ms-overflow-style:none}.dz::-webkit-scrollbar,.dz *::-webkit-scrollbar{display:none}.dz a{color:inherit;text-decoration:none}
.dz a.dz-btn{color:var(--bg)}.dz a.dz-btn.ghost{color:var(--ink)}
.dz-side{display:none}
.dz-main{max-width:1040px;margin:0 auto;padding:24px 20px calc(96px + env(safe-area-inset-bottom))}
.dz-top{display:flex;align-items:center;gap:12px;margin-bottom:22px}
.dz-top h1{font-size:30px;letter-spacing:-.04em;margin:0;font-weight:700}
.dz-top .r{margin-left:auto}
.dz-btn{width:fit-content;display:inline-flex;align-items:center;gap:8px;min-height:40px;padding:0 18px;border-radius:999px;background:var(--ink);color:var(--bg);font-weight:600;font-size:14px;border:0;cursor:pointer}
.dz-btn.ghost{background:transparent;color:var(--ink);border:1px solid var(--line)}
.dz-card{background:var(--card);border-radius:22px;padding:22px;border:1px solid transparent}
@media(prefers-color-scheme:dark){.dz-card{border-color:var(--line)}}
.dz-hero{display:flex;gap:22px;align-items:center;flex-wrap:wrap}
.dz-hero .t{flex:1;min-width:230px}
.dz-hero .n{font-size:clamp(40px,8vw,64px);line-height:1;letter-spacing:-.05em;font-weight:700}
.dz-hero .s{color:var(--mute);margin-top:8px;font-size:17px}
.dz-tiles{display:grid;gap:12px;grid-template-columns:repeat(2,1fr);margin:12px 0}
.dz-tile{background:var(--card);border-radius:18px;padding:16px 18px}
@media(prefers-color-scheme:dark){.dz-tile{border:1px solid var(--line)}}
.dz-tile b{display:block;font-size:30px;letter-spacing:-.04em;line-height:1.1}.dz-tile span{color:var(--mute);font-size:13px}
.dz h2{font-size:19px;letter-spacing:-.02em;margin:0 0 14px;font-weight:650}
.dz-sec{margin-top:26px}
.dz-list{list-style:none;margin:0;padding:0}
.dz-list li+li{border-top:1px solid var(--line)}
.dz-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px;padding:14px 4px;min-height:56px}
.dz-row .m{flex:1 1 160px;min-width:0}.dz-row .m b{display:block;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dz-row .m span{color:var(--mute);font-size:13px}
.dz-chip{display:inline-block;border-radius:999px;padding:3px 10px;font-size:12px;font-weight:600;white-space:nowrap}
.dz-chip.a{background:color-mix(in srgb,var(--amber) 15%,transparent);color:var(--amber)}
.dz-chip.g{background:color-mix(in srgb,var(--green) 15%,transparent);color:var(--green)}
.dz-chip.n{background:var(--fill);color:var(--mute)}
.dz-bar{height:6px;border-radius:99px;background:var(--fill);overflow:hidden;min-width:70px}.dz-bar i{display:block;height:100%;background:var(--green);border-radius:99px}
.dz-cols{display:grid;gap:12px;grid-template-columns:minmax(0,1fr)}
.dz-dist{display:flex;align-items:flex-end;gap:6px;height:130px;margin:6px 0 8px}
.dz-dist div{flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;height:100%;gap:4px;font-size:11px;color:var(--mute)}
.dz-dist i{display:block;width:100%;border-radius:6px 6px 2px 2px;background:var(--green);min-height:3px}
.dz-dist i.z{background:var(--fill)}
.dz-axis{display:flex;justify-content:space-between;color:var(--mute);font-size:12px}
.dz-kv{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:16px}
.dz-kv b{display:block;font-size:20px;letter-spacing:-.03em}.dz-kv span{color:var(--mute);font-size:12px}
.dz-empty{text-align:center;padding:34px 12px;color:var(--mute)}.dz-empty b{display:block;color:var(--ink);font-size:19px;margin-bottom:6px;letter-spacing:-.02em}
.dz-skel{height:96px;border-radius:22px;background:var(--fill);animation:dzp 1.2s infinite alternate}
@keyframes dzp{to{opacity:.55}}
.dz-foot{max-width:1040px;margin:0 auto;padding:0 20px 120px;color:var(--mute);font-size:13px}.dz-link{background:none;border:0;color:inherit;font:inherit;text-decoration:underline;cursor:pointer;padding:0}
@media(min-width:900px){.dz-foot{display:none}}
.dz-tabs{position:fixed;left:0;right:0;bottom:0;display:flex;justify-content:space-around;background:color-mix(in srgb,var(--bg) 85%,transparent);backdrop-filter:saturate(180%) blur(20px);-webkit-backdrop-filter:saturate(180%) blur(20px);border-top:1px solid var(--line);padding:8px 6px calc(8px + env(safe-area-inset-bottom));z-index:3}
.dz-tabs a{display:flex;flex-direction:column;align-items:center;gap:3px;font-size:11px;color:var(--mute);min-width:64px;min-height:44px;justify-content:center}
.dz-tabs a.on{color:var(--ink)}
.dz a:focus-visible,.dz button:focus-visible{outline:2px solid var(--green);outline-offset:2px}
@media(min-width:900px){
 .dz-side{display:flex;position:fixed;top:0;bottom:0;left:0;width:236px;flex-direction:column;padding:26px 14px;gap:4px;border-right:1px solid var(--line);background:var(--bg)}
 .dz-side a.dz-brand{display:flex;align-items:center;gap:9px;font-weight:600;font-size:19px;letter-spacing:-.03em;padding:0 12px 22px}
 .dz-side a{display:flex;align-items:center;gap:12px;padding:10px 12px;border-radius:12px;color:var(--mute);font-weight:500}
 .dz-side a.dz-brand{color:var(--ink);background:none;border:0;border-radius:0}.dz-side a.dz-brand svg{border:0;background:none;padding:0;border-radius:0;box-shadow:none}
 .dz-side a:hover{background:var(--fill);color:var(--ink)}.dz-side a.on{background:var(--fill);color:var(--ink)}
 .dz-side .sp{flex:1}
 .dz-out{display:flex;align-items:center;gap:12px;padding:10px 12px;border-radius:12px;color:var(--mute);font:inherit;font-weight:500;background:none;border:0;cursor:pointer;text-align:left}.dz-out:hover{background:var(--fill);color:var(--ink)}
 .dz-main{margin-left:236px;max-width:none;padding:36px 40px 60px}.dz-main>*{max-width:980px}
 .dz-tabs{display:none}
 .dz-tiles{grid-template-columns:repeat(4,1fr)}
 .dz-cols{grid-template-columns:minmax(0,1.25fr) minmax(0,1fr)}
}
@media(prefers-reduced-motion:reduce){.dz-skel{animation:none}}
`;

/** True inside the persistent shell: pages then render only their content and the sidebar and tab bar stay mounted while you move around. */
export const ShellContext = createContext(false);
/** Pages keep writing <AppShell active=…>; when the app already provides the shell this is just the content, otherwise it is the full layout as before. */
export default function AppShell(props: { active: string; user?: User | null; children: ReactNode }) {
  return useContext(ShellContext) ? <>{props.children}</> : <ShellFrame {...props} />;
}

/** A calm, honest connection note: shown only when live updates are down, so nobody trusts stale numbers without knowing. */
function LiveNote() {
  const s = useLive(); if (s !== 'offline') return null;
  return <div role="status" style={{ position: 'fixed', top: 10, left: '50%', transform: 'translateX(-50%)', zIndex: 60, background: 'var(--ink)', color: 'var(--bg)', padding: '8px 16px', borderRadius: 999, fontSize: 13, fontWeight: 600 }}>Offline. Showing what was last loaded. Reconnecting…</div>;
}

export function ShellFrame({ active, user, children }: { active: string; user?: User | null; children: ReactNode }) {
  const signOut = () => void authService.logout().finally(() => { stopLive(); lockVault(); clearCache(); window.location.href = '/'; });
  return (
    <div className="dz">
      <style>{SHELL_CSS}</style>
      <LiveNote />
      <aside className="dz-side" aria-label="Main">
        <a className="dz-brand" href="/dashboard"><Logo />makdive</a>
        {NAV.map((n) => <a key={n.k} href={n.href} className={n.k === active ? 'on' : ''} aria-current={n.k === active ? 'page' : undefined}><Ic n={n.icon} />{n.label}</a>)}
        <span className="sp" />
        <a href="/account" className={active === 'account' ? 'on' : ''} aria-current={active === 'account' ? 'page' : undefined}><Ic n="user" />Account</a>
        <button type="button" onClick={signOut} className="dz-out"><Ic n="out" />Sign out</button>
      </aside>
      <main className="dz-main">
        <SecurityNotice />
        {children}
      </main>
      <p className="dz-foot">{user?.email ? <>Signed in as {user.email} · </> : null}<a href="/account" className="dz-link">Account</a> · <button type="button" className="dz-link" onClick={signOut}>Sign out</button></p>
      <nav className="dz-tabs" aria-label="Main">
        {NAV.filter((n) => n.tab !== false).map((n) => <a key={n.k} href={n.href} className={n.k === active ? 'on' : ''} aria-current={n.k === active ? 'page' : undefined}><Ic n={n.icon} s={22} />{n.label}</a>)}
      </nav>
    </div>
  );
}
