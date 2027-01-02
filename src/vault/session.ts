import { useEffect, useState } from 'react';

/** The unlocked vault key lives only here, in this tab's memory, as a non-exportable key. Never written to storage. It locks itself after 10 idle minutes and on sign-out. */
let key: CryptoKey | null = null; const subs = new Set<() => void>(); let timer: ReturnType<typeof setTimeout> | undefined; const IDLE_MS = 10 * 60 * 1000;
const emit = () => subs.forEach((s) => s());
export const vaultKey = () => key;
export function unlockSession(k: CryptoKey) { key = k; bump(); emit(); }
export function lockVault() { key = null; if (timer) clearTimeout(timer); timer = undefined; emit(); }
function bump() { if (timer) clearTimeout(timer); if (key) timer = setTimeout(lockVault, IDLE_MS); }
export function touchVault() { if (key) bump(); }
export const useVaultUnlocked = () => { const [, t] = useState(0); useEffect(() => { const s = () => t((n) => n + 1); subs.add(s); const act = () => touchVault(); window.addEventListener('pointerdown', act); window.addEventListener('keydown', act); return () => { subs.delete(s); window.removeEventListener('pointerdown', act); window.removeEventListener('keydown', act); }; }, []); return !!key; };
