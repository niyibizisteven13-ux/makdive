const siteUrl = (process.env.APP_BASE_URL || 'https://makdive.com').replace(/\/$/, '');
const logoUrl = `${siteUrl}/icons-192.png`;

export function escapeEmailHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character] ?? character);
}

/** Makdive's email frame: white card on light grey, the M icon, plain text colours that survive any mail app. */
export function renderMakdiveEmail(content: string): string {
  return `<!doctype html>
<html>
<body style="margin:0;padding:0;background:#f5f5f7;color:#1d1d1f;font:16px/1.55 -apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#f5f5f7">
    <tr><td align="center" style="padding:28px 12px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:20px;">
        <tr><td style="padding:24px 28px 8px 28px;">
          <table role="presentation" cellspacing="0" cellpadding="0"><tr>
            <td><img src="${logoUrl}" width="40" height="40" alt="" style="display:block;border-radius:9px;"></td>
            <td style="padding-left:10px;font-size:20px;font-weight:600;letter-spacing:-0.02em;color:#000000;">makdive</td>
          </tr></table>
        </td></tr>
        <tr><td style="padding:12px 28px 28px 28px;color:#1d1d1f;">${content}</td></tr>
        <tr><td style="padding:16px 28px;border-top:1px solid #e5e5ea;font-size:13px;color:#6e6e73;">
          <a href="${siteUrl}" style="color:#6e6e73;">${siteUrl.replace(/^https?:\/\//, '')}</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

/** A sign-in code: large, centred, black on light grey. */
export function renderMakdiveCode(code: string): string {
  return `<div style="padding:18px;background:#f5f5f7;border-radius:14px;color:#000000;text-align:center;font-size:34px;font-weight:700;letter-spacing:8px;">${escapeEmailHtml(code)}</div>`;
}
