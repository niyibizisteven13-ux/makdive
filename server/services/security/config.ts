import { parseKeyring, type Keyring } from './crypto.js';

/** The process-wide keyring, read once from MAKDIVE_MASTER_KEYS. Unset means "not encrypting yet": stores keep working as they did, and the Security Centre says so plainly. */
let ring: Keyring | null = null; let spec: string | undefined;
export function keyring(): Keyring { const now = process.env.MAKDIVE_MASTER_KEYS; if (!ring || spec !== now) { ring = parseKeyring(now); spec = now; } return ring; }
export const encryptionEnabled = () => !!keyring().current;
