import { Suspense, lazy, useEffect, useState, type ReactElement } from 'react';
import { authService, type User } from './auth/authService';
import { installLinkHandling, navigate, prefetchAllWhenIdle, registerRoute, usePath } from './app/router';
import { ShellContext, ShellFrame } from './components/AppShell';
import { startLive } from './live/live';

const lazyPage = <P extends object>(load: () => Promise<{ default: React.ComponentType<P> }>) => lazy(load);
const loaders = {
  dash: () => import('./pages/DashboardPage'), exams: () => import('./pages/ExamReviewPage'), nb: () => import('./pages/NotebooksPage'), connect: () => import('./pages/ConnectClaudePage'),
  newExam: () => import('./pages/NewExamPage'), records: () => import('./pages/RecordsPage'), archive: () => import('./pages/ArchivePage'), vault: () => import('./pages/VaultPage'), account: () => import('./pages/AccountPage'), processing: () => import('./pages/ProcessingPage'),
};
registerRoute(/^\/dashboard/, loaders.dash); registerRoute(/^\/exams\/[^/]+\/processing/, loaders.processing); registerRoute(/^\/exams\/new/, loaders.newExam); registerRoute(/^\/exams/, loaders.exams); registerRoute(/^\/records/, loaders.records);
registerRoute(/^\/archive/, loaders.archive); registerRoute(/^\/sealed/, loaders.vault); registerRoute(/^\/account/, loaders.account); registerRoute(/^\/notebooks/, loaders.nb); registerRoute(/^\/connect/, loaders.connect);
const ConnectSignIn = lazyPage(() => import('./pages/ConnectSignIn'));
const DashboardPage = lazyPage(loaders.dash);
const ExamReviewPage = lazyPage(loaders.exams);
const NotebooksPage = lazyPage(loaders.nb);
const ConnectClaudePage = lazyPage(loaders.connect);
const NewExamPage = lazyPage(loaders.newExam);
const RecordsPage = lazyPage(loaders.records);
const ArchivePage = lazyPage(loaders.archive);
const VaultPage = lazyPage(loaders.vault);
const AccountPage = lazyPage(loaders.account);
const ProcessingPage = lazyPage(loaders.processing);
const SharePage = lazyPage(() => import('./pages/SharePage'));

type Status = 'loading' | 'anonymous' | 'authenticated';

/** A student's link is public: no sign-in, and none of the lecturer's app is loaded or asked for. */
export default function Root() {
  if (/^\/s\/[^/]+\/?$/.test(window.location.pathname)) return <Suspense fallback={<div aria-busy="true" style={{ position: 'fixed', inset: 0, background: '#f5f5f7' }} />}><SharePage /></Suspense>;
  return <App />;
}

/** Makdive's web app: sign in, then the dashboard, exams, notebooks and the connector. */
function App() {
  const [user, setUser] = useState<User | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  useEffect(() => { let live = true; void authService.me().then((u) => { if (!live) return; setUser(u); setStatus(u ? 'authenticated' : 'anonymous'); }); return () => { live = false; }; }, []);

  const path = usePath();
  useEffect(() => { installLinkHandling(); }, []);
  useEffect(() => { if (status === 'authenticated') { startLive(); prefetchAllWhenIdle(); } }, [status]);
  const signedIn = (u: User | null) => { if (u) { setUser(u); setStatus('authenticated'); } else void authService.me().then((m) => { setUser(m); setStatus(m ? 'authenticated' : 'anonymous'); }); };

  if (status === 'loading') return <div aria-busy="true" style={{ position: 'fixed', inset: 0, background: '#000' }} />;
  const home = () => navigate('/dashboard');

  // Screens that live inside the persistent shell (sidebar, tab bar and the live connection stay mounted while the content changes).
  let active = ''; let page: ReactElement | null = null;
  if (status === 'authenticated') {
    if (/^\/exams\/[^/]+\/processing\/?$/.test(path)) { active = 'exams'; page = <ProcessingPage user={user} />; }
    else if (/^\/records(\/|$)/.test(path)) { active = 'records'; page = <RecordsPage user={user} />; }
    else if (/^\/sealed\/?$/.test(path)) { active = 'vault'; page = <VaultPage user={user} />; }
    else if (/^\/archive\/?$/.test(path)) { active = 'archive'; page = <ArchivePage user={user} />; }
    else if (/^\/account\/?$/.test(path)) { active = 'account'; page = <AccountPage user={user} />; }
    else if (/^\/(dashboard)?\/?$/.test(path) || !/^\/(exams|notebooks|connect|connect-claude|login|signup)(\/|$)/.test(path)) { active = 'dash'; page = <DashboardPage user={user} />; }
  }
  if (status === 'anonymous') {
    const connecting = /^\/(connect|connect-claude)\/?$/.test(path);
    return <Suspense fallback={<Blank />}><ConnectSignIn mode={connecting ? 'connect' : path.startsWith('/signup') ? 'signup' : 'login'} onLoginSuccess={signedIn} /></Suspense>;
  }
  if (/^\/(login|signup)\/?$/.test(path)) { navigate('/dashboard', { replace: true }); return null; }
  if (page) return (
    <ShellContext.Provider value>
      <ShellFrame active={active} user={user}><Suspense fallback={<ContentSkeleton />}><div key={path}>{page}</div></Suspense></ShellFrame>
    </ShellContext.Provider>
  );
  let other: ReactElement;
  if (/^\/exams\/new\/?$/.test(path)) other = <NewExamPage />;
  else if (/^\/exams(\/|$)/.test(path)) other = <ExamReviewPage key={path} onBack={home} />;
  else if (/^\/notebooks(\/|$)/.test(path)) other = <NotebooksPage onBack={home} />;
  else other = <ConnectClaudePage onBack={home} />;
  return <Suspense fallback={<Blank />}>{other}</Suspense>;
}

const Blank = () => <div aria-busy="true" style={{ position: 'fixed', inset: 0, background: '#000' }} />;
/** Shown inside the already-visible shell while a screen's code loads: the app feels open instantly, and is honest that content is still arriving. */
const ContentSkeleton = () => <div aria-busy="true" aria-label="Loading" style={{ display: 'grid', gap: 12 }}>{[120, 72, 72, 72].map((h, i) => <div key={i} className="dz-skel" style={{ height: h, borderRadius: 18 }} />)}</div>;
