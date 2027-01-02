import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './index.css';

// Offline-ready shell (app code only, never student data). Registered after load so it never slows the first screen.
if ('serviceWorker' in navigator && (import.meta as unknown as { env?: { PROD?: boolean } }).env?.PROD) window.addEventListener('load', () => { void navigator.serviceWorker.register('/sw.js').catch(() => undefined); });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
