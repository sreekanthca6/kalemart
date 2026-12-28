const MailComposer = require('nodemailer/lib/mail-composer');
const { currentTenantId } = require('../db/tenantQuery');
const gmail = require('./gmail');
const { logEvent } = require('../observability/log');

// MAIL_MODE=log  (default) — record emails, never send them. Safe for dev.
// MAIL_MODE=live           — send from the store Gmail connected under Purchasing → Settings.
// MAIL_BLOCKED_TENANTS     — stores that may never connect a mailbox (the public demo login).
// MAIL_REDIRECT_TO         — send every email to this address instead (testing).
const MODE        = process.env.MAIL_MODE === 'live' || process.env.MAIL_MODE === 'smtp' ? 'live' : 'log';
const REDIRECT_TO = process.env.MAIL_REDIRECT_TO || '';
const BLOCKED     = new Set((process.env.MAIL_BLOCKED_TENANTS ?? 'tenant_default').split(',').map(s => s.trim()).filter(Boolean));

const blocked = () => BLOCKED.has(currentTenantId());

// Mail status for the current store
async function status() {
  const account = blocked() ? null : await gmail.account();
  const live = MODE === 'live' && account?.status === 'connected';
  let reason = null;
  if (!live) {
    reason = blocked() ? 'The demo account can’t send email'
      : !account ? 'Gmail is not connected'
      : account.status === 'reconnect' ? 'Gmail access expired — reconnect it in Purchasing → Settings'
      : 'Email sending is turned off on this server (test mode)';
  }
  return {
    mode: live ? 'gmail' : 'log',
    from: account?.email || null,
    connected: account ? { email: account.email, status: account.status, since: account.connected_at } : null,
    canConnect: gmail.configured() && !blocked(),
    redirectTo: live && REDIRECT_TO ? REDIRECT_TO : null,
    reason,
  };
}

// attachments: [{ filename, content: Buffer, contentType }]; threadId keeps a reply in the same conversation
async function send({ to, cc, subject, text, replyTo, attachments, inReplyTo, references, threadId }) {
  if (!to) throw Object.assign(new Error('No email address for this supplier'), { status: 400 });
  const st = await status();
  const realTo = REDIRECT_TO || to;
  const realCc = REDIRECT_TO ? undefined : (cc || undefined);

  if (st.mode !== 'gmail') {
    logEvent('mail_logged', { to: realTo, cc: realCc, subject, attachments: (attachments || []).length });
    return { mode: 'log', messageId: null, threadId: null, to: realTo };
  }

  const raw = await new MailComposer({
    from: st.from, to: realTo, cc: realCc, subject, text,
    replyTo: replyTo || undefined, attachments, inReplyTo, references,
  }).compile().build();
  const sent = await gmail.send(raw, threadId);
  logEvent('mail_sent', { to: realTo, cc: realCc, subject, gmailId: sent.id });
  return { mode: 'gmail', messageId: sent.messageId, threadId: sent.threadId, to: realTo };
}

module.exports = { send, status, MODE };
