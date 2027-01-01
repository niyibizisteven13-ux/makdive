import { prisma } from '../db.js';

/**
 * A daily cap on scripts marked per account, so opening sign-up cannot run up an unbounded AI bill. Counts live in the database
 * (one small row per account per day) and reset at midnight UTC. MARKING_DAILY_SCRIPTS changes the cap.
 */
export const dailyCap = (): number => (/^\s*(unlimited|none|off)\s*$/i.test(process.env.MARKING_DAILY_SCRIPTS ?? '') ? Number.MAX_SAFE_INTEGER : Number(process.env.MARKING_DAILY_SCRIPTS) > 0 ? Math.floor(Number(process.env.MARKING_DAILY_SCRIPTS)) : 100);
const day = (now = new Date()) => now.toISOString().slice(0, 10);
const keyOf = (userId: string, now?: Date) => `usage:marking:${userId}:${day(now)}`;

export async function scriptsMarkedToday(userId: string, now?: Date): Promise<number> {
  const row = await (prisma as any).appSetting.findUnique({ where: { key: keyOf(userId, now) } }).catch(() => null);
  const n = Number((row?.value as { n?: unknown } | null)?.n ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export async function addScriptsMarked(userId: string, n = 1, now?: Date): Promise<void> {
  const key = keyOf(userId, now); const total = (await scriptsMarkedToday(userId, now)) + n;
  await (prisma as any).appSetting.upsert({ where: { key }, create: { key, value: { n: total }, updatedBy: 'usage' }, update: { value: { n: total }, updatedBy: 'usage' } });
}

/** Whether this account may start more AI work today. */
export async function markingAllowance(userId: string, now?: Date): Promise<{ allowed: boolean; used: number; cap: number; message?: string }> {
  const used = await scriptsMarkedToday(userId, now), cap = dailyCap();
  return used < cap ? { allowed: true, used, cap } : { allowed: false, used, cap, message: `You have marked ${used} scripts today, which is the daily limit while Makdive is in early access. It resets at midnight UTC.` };
}
