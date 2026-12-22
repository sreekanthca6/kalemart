const { logEvent } = require('../observability/log');

// MAIL_MODE=log  (default) — record the email, never send it. Safe for dev/demo.
// MAIL_MODE=smtp           — send through SMTP_HOST/SMTP_USER/SMTP_PASS.
// MAIL_REDIRECT_TO         — send every email to this address instead (testing).
const MODE        = process.env.MAIL_MODE || 'log';
const REDIRECT_TO = process.env.MAIL_REDIRECT_TO || '';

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

function status() {
  const configured = MODE === 'smtp' && !!process.env.SMTP_USER && !!process.env.SMTP_PASS;
  return { mode: configured ? 'smtp' : 'log', from: process.env.MAIL_FROM || process.env.SMTP_USER || null, redirectTo: REDIRECT_TO || null };
}

async function send({ to, cc, subject, text, replyTo }) {
  if (!to) throw Object.assign(new Error('No email address for this supplier'), { status: 400 });
  const realTo = REDIRECT_TO || to;
  const realCc = REDIRECT_TO ? undefined : (cc || undefined);

  if (status().mode !== 'smtp') {
    logEvent('mail_logged', { to: realTo, cc: realCc, subject });
    return { mode: 'log', messageId: null, to: realTo };
  }

  const info = await getTransport().sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    to: realTo, cc: realCc, subject, text,
    replyTo: replyTo || undefined,
  });
  logEvent('mail_sent', { to: realTo, cc: realCc, subject, messageId: info.messageId });
  return { mode: 'smtp', messageId: info.messageId, to: realTo };
}

module.exports = { send, status };
