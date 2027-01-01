import { renderMakdiveEmail } from './MakdiveEmailLayout.js';
import type { BroadcastSender } from '../../shared/makdiveBroadcast.js';
import type { SendEmailOptions } from './EmailSender.js';

type ResendEmailOptions = Omit<SendEmailOptions, 'text'> & { text?: string };

export function usesResend(): boolean {
  const provider = process.env.EMAIL_PROVIDER;
  return provider ? provider === 'resend' : Boolean(process.env.RESEND_API_KEY?.trim());
}

export function hasResendConfiguration(): boolean {
  return Boolean(process.env.RESEND_API_KEY?.trim());
}

/**
 * The domain emails are sent from. Resend only sends from a domain that has been verified in the Resend dashboard, so the default is the
 * site's own host (from APP_BASE_URL), never a domain the operator does not own. Set RESEND_FROM to choose another verified address.
 */
export function defaultSenderDomain(): string {
  try { return new URL(process.env.APP_BASE_URL || '').hostname || 'localhost'; } catch { return 'localhost'; }
}

export function getResendFrom(sender: BroadcastSender = 'notifications'): string {
  const fallback = `Makdive <login@${defaultSenderDomain()}>`;
  const addresses: Record<BroadcastSender, string> = {
    notifications: process.env.RESEND_FROM?.trim() || process.env.EMAIL_FROM?.trim() || fallback,
    billing: process.env.RESEND_BILLING_FROM?.trim() || process.env.RESEND_FROM?.trim() || fallback,
    support: process.env.RESEND_FROM?.trim() || fallback,
    hello: process.env.RESEND_FROM?.trim() || fallback,
    partners: process.env.RESEND_FROM?.trim() || fallback,
  };
  return addresses[sender];
}

/** What Resend said, in words a person can act on (never includes the key or the recipient). */
export function explainResendFailure(status: number, body: string, from: string): string {
  let message = ''; try { message = String((JSON.parse(body) as { message?: unknown }).message ?? ''); } catch { message = body.slice(0, 200); }
  const domain = from.replace(/^.*@/, '').replace(/>.*$/, '');
  if (status === 401) return 'Resend refused the key (401). RESEND_API_KEY is wrong or was deleted: make a new key in the Resend dashboard.';
  if (status === 403 || /verif/i.test(message)) return `Resend refused to send from ${domain} (${status}): ${message || 'the domain is not verified'}. Verify ${domain} in Resend, Domains, or set RESEND_FROM to an address on a domain that is already verified.`;
  if (status === 422) return `Resend rejected the message (422): ${message}. Check RESEND_FROM looks like "Makdive <login@your-domain>".`;
  if (status === 429) return 'Resend is rate limiting this account (429). Wait a minute or raise the plan limit.';
  return `Resend rejected email delivery (HTTP ${status})${message ? `: ${message}` : ''}`;
}

export async function sendResendEmail(options: ResendEmailOptions, category?: BroadcastSender): Promise<string> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) throw new Error('Resend email delivery requires RESEND_API_KEY');

  const from = getResendFrom(category);
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ...options,
      html: renderMakdiveEmail(options.html),
      from,
      ...(process.env.RESEND_REPLY_TO?.trim() ? { reply_to: process.env.RESEND_REPLY_TO.trim() } : {}),
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const why = explainResendFailure(response.status, body, from);
    console.error(`[email] ${why}`);
    throw new Error(why);
  }

  const result = await response.json() as { id?: string };
  if (typeof result?.id !== 'string' || !result.id) {
    throw new Error('Resend returned no email ID');
  }
  return result.id;
}
