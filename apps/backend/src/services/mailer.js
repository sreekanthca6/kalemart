const pool = require('../db/pool');
const { currentTenantId } = require('../db/tenantQuery');
const { logEvent } = require('../observability/log');

// MAIL_MODE=log  (default) — record the email, never send it. Safe for dev/demo.
// MAIL_MODE=smtp           — send through SMTP_HOST/SMTP_USER/SMTP_PASS (a Gmail app password).
// MAIL_ACCOUNT_EMAIL       — only the store account that logs in with this email may use the
//                            mailbox; every other tenant (e.g. the public demo) stays in log mode.
// MAIL_REDIRECT_TO         — send every email to this address instead (testing).
const MODE          = process.env.MAIL_MODE || 'log';
const REDIRECT_TO   = process.env.MAIL_REDIRECT_TO || '';
const ACCOUNT_EMAIL = (process.env.MAIL_ACCOUNT_EMAIL || '').toLowerCase();

let transport = null;
function getTransport() {
  if (!transport) {
    const nodemailer = require('nodemailer');
    const port = parseInt(process.env.SMTP_PORT || '465', 10);
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transport;
}

const credentialsSet = () => MODE === 'smtp' && !!process.env.SMTP_USER && !!process.env.SMTP_PASS && !!ACCOUNT_EMAIL;

let ownerTenant; // resolved once: the tenant whose user is MAIL_ACCOUNT_EMAIL
async function mailboxTenant() {
  if (!credentialsSet()) return null;
  if (ownerTenant === undefined) {
    const { rows } = await pool.query('SELECT tenant_id FROM users WHERE email = $1', [ACCOUNT_EMAIL]);
    if (!rows.length) return null; // account not created yet — try again next time
    ownerTenant = rows[0].tenant_id;
  }
  return ownerTenant;
}

// Mail status for the current tenant
async function status() {
  const tenant = await mailboxTenant();
  const live = !!tenant && tenant === currentTenantId();
  return {
    mode: live ? 'smtp' : 'log',
    from: live ? process.env.SMTP_USER : null,
    redirectTo: live && REDIRECT_TO ? REDIRECT_TO : null,
    reason: live ? null : credentialsSet() ? 'This account is not the one connected to the store mailbox' : 'Gmail is not connected',
  };
}

// attachments: [{ filename, content: Buffer, contentType }]
async function send({ to, cc, subject, text, replyTo, attachments, inReplyTo, references }) {
  if (!to) throw Object.assign(new Error('No email address for this supplier'), { status: 400 });
  const live = (await status()).mode === 'smtp';
  const realTo = REDIRECT_TO || to;
  const realCc = REDIRECT_TO ? undefined : (cc || undefined);

  if (!live) {
    logEvent('mail_logged', { to: realTo, cc: realCc, subject, attachments: (attachments || []).length });
    return { mode: 'log', messageId: null, to: realTo };
  }

  const info = await getTransport().sendMail({
    from: process.env.SMTP_USER,
    to: realTo, cc: realCc, subject, text,
    replyTo: replyTo || undefined,
    attachments, inReplyTo, references,
  });
  logEvent('mail_sent', { to: realTo, cc: realCc, subject, messageId: info.messageId });
  return { mode: 'smtp', messageId: info.messageId, to: realTo };
}

// IMAP login for reading supplier replies (same Gmail app password)
function imapConfig() {
  return {
    host: process.env.IMAP_HOST || 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    logger: false,
  };
}

module.exports = { send, status, mailboxTenant, imapConfig };
