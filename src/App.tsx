import { Suspense, lazy, useEffect, useState, type ReactElement } from 'react';
import { authService, type User } from './auth/authService';

const lazyPage = <P extends object>(load: () => Promise<{ default: React.ComponentType<P> }>) => lazy(load);
const ConnectSignIn = lazyPage(() => import('./pages/ConnectSignIn'));
const DashboardPage = lazyPage(() => import('./pages/DashboardPage'));
const ExamReviewPage = lazyPage(() => import('./pages/ExamReviewPage'));
const NotebooksPage = lazyPage(() => import('./pages/NotebooksPage'));
const ConnectClaudePage = lazyPage(() => import('./pages/ConnectClaudePage'));
const NewExamPage = lazyPage(() => import('./pages/NewExamPage'));
const RecordsPage = lazyPage(() => import('./pages/RecordsPage'));
const ArchivePage = lazyPage(() => import('./pages/ArchivePage'));
const AccountPage = lazyPage(() => import('./pages/AccountPage'));
const ProcessingPage = lazyPage(() => import('./pages/ProcessingPage'));
const SharePage = lazyPage(() => import('./pages/SharePage'));
const SharesPage = lazyPage(() => import('./pages/SharesPage'));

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

  const path = window.location.pathname;
  const signedIn = (u: User | null) => { if (u) { setUser(u); setStatus('authenticated'); } else void authService.me().then((m) => { setUser(m); setStatus(m ? 'authenticated' : 'anonymous'); }); };

  if (status === 'loading') return <div aria-busy="true" style={{ position: 'fixed', inset: 0, background: '#000' }} />;

  let page: ReactElement;
  if (status === 'anonymous') {
    const connecting = /^\/(connect|connect-claude)\/?$/.test(path);
    page = <ConnectSignIn mode={connecting ? 'connect' : path.startsWith('/signup') ? 'signup' : 'login'} onLoginSuccess={signedIn} />;
  } else if (/^\/(login|signup)\/?$/.test(path)) {
    window.location.replace('/dashboard'); return null;
  } else if (/^\/exams\/new\/?$/.test(path)) page = <NewExamPage />;
  else if (/^\/records(\/|$)/.test(path)) page = <RecordsPage user={user} />;
  else if (/^\/archive\/?$/.test(path)) page = <ArchivePage user={user} />;
  else if (/^\/account\/?$/.test(path)) page = <AccountPage user={user} />;
  else if (/^\/shares\/?$/.test(path)) page = <SharesPage user={user} />;
  else if (/^\/exams\/[^/]+\/processing\/?$/.test(path)) page = <ProcessingPage user={user} />;
  else if (/^\/exams(\/|$)/.test(path)) page = <ExamReviewPage onBack={() => { window.location.href = '/dashboard'; }} />;
  else if (/^\/notebooks(\/|$)/.test(path)) page = <NotebooksPage onBack={() => { window.location.href = '/dashboard'; }} />;
  else if (/^\/(connect|connect-claude)\/?$/.test(path)) page = <ConnectClaudePage onBack={() => { window.location.href = '/dashboard'; }} />;
  else page = <DashboardPage user={user} />;
  return <Suspense fallback={<div aria-busy="true" style={{ position: 'fixed', inset: 0, background: '#000' }} />}>{page}</Suspense>;
}
