import { useEffect, useState } from 'react';
import { AuthFlow } from '../components/AuthFlow';
import MarkingBackdrop from '../components/MarkingBackdrop';
import { useLang } from '../i18n/useLang';
import type { User } from '../auth/authService';
import { MAKDIVE_HOME } from '../auth/makdiveHost';

/**
 * Shown when someone is not signed in and arrives at /connect (from Claude or ChatGPT, or by hand). They sign in first,
 * then come straight back to the same address, including the pending connection request, to read what the app asks for
 * and choose Allow or Deny. Nothing is connected before that.
 */
export default function ConnectSignIn({ onLoginSuccess, mode = 'connect' }: { onLoginSuccess: (user: User) => void; mode?: 'connect' | 'login' | 'signup' }) {
  const { t, lang } = useLang();
  const [google, setGoogle] = useState(false);
  const [googleClientId, setGoogleClientId] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetch('/api/auth/providers').then((r) => (r.ok ? r.json() : null)).then((j) => { if (live && j) { setGoogle(!!j.google); setGoogleClientId(typeof j.googleClientId === 'string' ? j.googleClientId : null); } }).catch(() => undefined);
    return () => { live = false; };
  }, []);
  // On the site's own /login and /signup there is no pending request: go to the dashboard afterwards.
  const here = mode === 'connect' ? `${window.location.pathname}${window.location.search}` : MAKDIVE_HOME;
  const asking = new URLSearchParams(window.location.search).has('request');
  const title = mode === 'signup' ? 'Create your account' : mode === 'login' ? 'Sign in to Makdive' : 'Sign in first';
  const sub = mode !== 'connect' ? 'Mark, review, approve.' : asking ? 'Then you can review what the app asks for and choose Allow or Deny.' : 'Then set up marking with your own AI.';
  return (
    <main className="fixed inset-0 z-50 overflow-y-auto overflow-x-hidden overscroll-contain bg-black text-white antialiased">
      <MarkingBackdrop />
      <div className="relative z-10 flex min-h-full flex-col">
        <header className="flex items-center gap-2.5 px-6 pb-2 pt-[max(1.5rem,env(safe-area-inset-top))] sm:px-10">
          <svg role="img" aria-label="Makdive" width="26" height="26" viewBox="0 0 64 64" fill="none" className="text-white"><path d="M11 42V12L32 54 53 12v30" stroke="currentColor" strokeWidth="7" strokeLinejoin="miter" /></svg>
          <span className="text-[19px] font-semibold tracking-[-0.03em]">makdive</span>
        </header>
        <div className="flex flex-1 items-end justify-center sm:items-center sm:px-6">
          <section aria-label="Sign in" className="w-full rounded-t-[28px] border border-b-0 border-white/10 bg-black/55 px-6 pb-[max(1.75rem,env(safe-area-inset-bottom))] pt-7 shadow-[0_-30px_80px_-20px_rgba(0,0,0,.9)] backdrop-blur-2xl sm:max-w-[420px] sm:rounded-[28px] sm:border-b sm:pb-7 sm:shadow-[0_40px_120px_-30px_rgba(0,0,0,.95)] [--accent:#fff] [--accent-text:#fff] [--border:#3a3a3d] [--field:#0b0b0c] [--muted:#a1a1aa] [--text:#fff] [--btn-bg:#fff] [--btn-text:#000] [--btn-hover:#e5e5e5] [--btn-border:transparent]">
            <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.035em]">{title}</h1>
            <p className="mb-6 mt-1 text-[15px] leading-snug text-neutral-400">{sub}</p>
            <AuthFlow t={t} locale={lang} googleEnabled={google} googleClientId={googleClientId} destination={here} onLoginSuccess={onLoginSuccess} onTerms={() => { window.location.href = '/terms'; }} onPrivacy={() => { window.location.href = '/privacy'; }} />
            {mode === 'connect' && <p className="mt-4 text-[13px] leading-5 text-neutral-500">Nothing is connected until you choose Allow.</p>}
          </section>
        </div>
        <footer className="hidden items-center justify-center gap-5 pb-6 pt-5 text-[12.5px] text-neutral-500 sm:flex">
          <a href="/privacy" className="hover:text-neutral-300">Privacy</a><a href="/terms" className="hover:text-neutral-300">Terms</a>
        </footer>
      </div>
    </main>
  );
}
