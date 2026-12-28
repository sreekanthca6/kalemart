// Reads the store's Gmail inbox (read-only, IMAP) for supplier replies and invoices.
// Only mail from known supplier addresses is looked at; everything else is skipped.
const { queryAsTenant } = require('../../db/tenantQuery');
const mailer = require('../mailer');
const ai = require('./ai');
const { newId, money } = require('./orders');
const { localDate } = require('./schedule');
const { logEvent } = require('../../observability/log');

const FIRST_SYNC_DAYS = 14;
const MAX_PER_SYNC = 200;
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const FREE_MAIL = new Set(['gmail.com', 'hotmail.com', 'outlook.com', 'yahoo.com', 'yahoo.ca', 'icloud.com', 'live.com', 'videotron.ca', 'bell.net']);
const PO_RE = /\bPO-\d{4,}\b/i;
// An email that failed (e.g. the AI was unavailable) is retried on later syncs
const MAX_ATTEMPTS = 5;
const RETRY_WINDOW = "interval '3 days'";

const domainOf = addr => String(addr || '').toLowerCase().split('@')[1] || '';

// email address (and company domain) → supplier
async function supplierDirectory() {
  const { rows } = await queryAsTenant('SELECT id, name, order_email, order_cc, contacts FROM suppliers');
  const byEmail = new Map(), byDomain = new Map();
  for (const s of rows) {
    const emails = [s.order_email, ...(s.order_cc || '').split(','), ...(s.contacts || []).map(c => c.email)]
      .map(e => String(e || '').trim().toLowerCase()).filter(e => e.includes('@'));
    for (const e of emails) {
      byEmail.set(e, s);
      const d = domainOf(e);
      if (d && !FREE_MAIL.has(d) && !byDomain.has(d)) byDomain.set(d, s);
    }
  }
  return addr => byEmail.get(String(addr || '').toLowerCase()) || byDomain.get(domainOf(addr)) || null;
}

// Drop the quoted original order so the AI reads only what the supplier wrote
function stripQuoted(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    if (/^(On .+ wrote:|Le .+ a écrit\s?:|-----\s*Original Message|De\s?:.+|From:.+)$/i.test(line.trim())) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

async function findOrder(supplierId, mail) {
  const refs = [mail.inReplyTo, ...(Array.isArray(mail.references) ? mail.references : [mail.references])].filter(Boolean);
  if (refs.length) {
    const { rows } = await queryAsTenant('SELECT * FROM purchase_orders WHERE supplier_id = $1 AND message_id = ANY($2) LIMIT 1', [supplierId, refs]);
    if (rows.length) return rows[0];
  }
  const po = `${mail.subject || ''}\n${mail.text || ''}`.match(PO_RE)?.[0]?.toUpperCase();
  if (po) {
    const { rows } = await queryAsTenant('SELECT * FROM purchase_orders WHERE supplier_id = $1 AND po_number = $2', [supplierId, po]);
    if (rows.length) return rows[0];
  }
  return null;
}

async function record(fields) {
  // A retry overwrites the earlier error; a processed email is never overwritten
  await queryAsTenant(`
    INSERT INTO mail_messages (tenant_id, message_id, supplier_id, po_id, invoice_id, from_addr, subject, received_at, kind, summary)
    VALUES (current_setting('app.current_tenant_id'), $1, $2, $3, $4, $5, $6, $7, $8, $9)
    ON CONFLICT (tenant_id, message_id) DO UPDATE
      SET kind = EXCLUDED.kind, summary = EXCLUDED.summary, po_id = EXCLUDED.po_id, invoice_id = EXCLUDED.invoice_id,
          attempts = mail_messages.attempts + 1
      WHERE mail_messages.kind = 'error'`,
    [fields.messageId, fields.supplierId || null, fields.poId || null, fields.invoiceId || null, fields.from || null,
      fields.subject || null, fields.receivedAt || null, fields.kind, fields.summary || null]);
}

async function orderLines(poId) {
  const { rows } = await queryAsTenant('SELECT description, qty FROM purchase_order_lines WHERE po_id = $1 ORDER BY id', [poId]);
  return rows;
}

async function handleInvoice({ supplier, mail, attachment, order, alerts }) {
  const x = await ai.extractInvoice({ pdf: attachment.content, supplierName: supplier.name });
  if (!x.is_invoice || !x.invoice_number || x.subtotal == null) return null;

  // Link to the order printed on the invoice, else the order this email is about,
  // else the supplier's only open/received order without an invoice
  let po = order;
  if (x.po_number) {
    const { rows } = await queryAsTenant('SELECT * FROM purchase_orders WHERE supplier_id = $1 AND po_number = $2', [supplier.id, x.po_number.toUpperCase()]);
    po = rows[0] || po;
  }
  if (!po) {
    const { rows } = await queryAsTenant(`
      SELECT o.* FROM purchase_orders o
      WHERE o.supplier_id = $1 AND o.status IN ('sent','to_place','received')
        AND NOT EXISTS (SELECT 1 FROM supplier_invoices i WHERE i.po_id = o.id)`, [supplier.id]);
    if (rows.length === 1) po = rows[0];
  }

  const id = newId('inv');
  const { rowCount } = await queryAsTenant(`
    INSERT INTO supplier_invoices (id, tenant_id, supplier_id, po_id, invoice_no, invoice_date, subtotal, gst, qst, due_date,
                                   status, source, source_message_id, pdf_name, pdf, extracted, note)
    VALUES ($1, current_setting('app.current_tenant_id'), $2, $3, $4, COALESCE($5::date, CURRENT_DATE), $6, $7, $8, $9::date,
            'to_check', 'email', $10, $11, $12, $13, $14)
    ON CONFLICT (tenant_id, supplier_id, invoice_no) DO NOTHING`,
    [id, supplier.id, po?.id || null, x.invoice_number, x.invoice_date, x.subtotal, x.gst || 0, x.qst || 0, x.due_date,
      mail.messageId, attachment.filename || 'invoice.pdf', attachment.content, JSON.stringify(x),
      x.total != null ? `Total on invoice ${money(x.total)} · read from email by AI` : 'Read from email by AI']);
  if (!rowCount) return { duplicate: true, invoiceNo: x.invoice_number };

  // Keep the supplier's tax numbers (needed to claim the GST/QST back)
  await queryAsTenant(`
    UPDATE suppliers SET gst_number = COALESCE(gst_number, $2), qst_number = COALESCE(qst_number, $3) WHERE id = $1`,
    [supplier.id, x.supplier_gst_number, x.supplier_qst_number]);

  let summary = `Invoice ${x.invoice_number}: ${money(x.subtotal)} before tax`;
  if (po?.received_at) {
    const { rows: [r] } = await queryAsTenant(`
      SELECT SUM(GREATEST(COALESCE(received_qty,0) - damaged_qty, 0) * unit_cost)::float AS value
      FROM purchase_order_lines WHERE po_id = $1`, [po.id]);
    const diff = +(x.subtotal - (r.value || 0)).toFixed(2);
    if (Math.abs(diff) < 0.01) {
      await queryAsTenant("UPDATE supplier_invoices SET status = 'matched' WHERE id = $1", [id]);
      summary += ` — matches what was received on ${po.po_number}`;
    } else {
      summary += ` — ${diff > 0 ? `billed ${money(diff)} more` : `billed ${money(-diff)} less`} than received on ${po.po_number}`;
      if (diff > 0) alerts.push(`${supplier.name} invoice ${x.invoice_number} bills ${money(diff)} more than what arrived on ${po.po_number}.`);
    }
  } else if (po) {
    summary += ` — for ${po.po_number}; checked once the delivery is counted`;
  } else {
    summary += ' — no matching order found';
  }
  return { invoiceId: id, poId: po?.id, summary };
}

async function handleReply({ supplier, mail, order, alerts }) {
  if (order.status === 'cancelled' || order.sent_via !== 'email') return { summary: 'Reply to an order that is no longer open' };
  let result;
  if (ai.available()) {
    result = await ai.classifyReply({
      order: { poNumber: order.po_number, expectedDate: order.expected_date && localDate(order.expected_date), lines: await orderLines(order.id) },
      from: mail.from, subject: mail.subject, body: stripQuoted(mail.text),
    });
  } else {
    result = { status: 'needs_attention', summary: 'Supplier replied — read it in Gmail (AI reading is not set up)', delivery_date: null };
  }

  if (result.status === 'no_action') {
    await queryAsTenant('UPDATE purchase_orders SET last_reply_at = $2 WHERE id = $1', [order.id, mail.date]);
  } else {
    // A later "confirmed" never hides an earlier problem the owner hasn't cleared
    await queryAsTenant(`
      UPDATE purchase_orders SET last_reply_at = $2,
             confirmation = CASE WHEN confirmation = 'needs_attention' AND $3 = 'confirmed' THEN confirmation ELSE $3 END,
             confirmation_note = $4
      WHERE id = $1`, [order.id, mail.date, result.status, result.summary]);
    if (result.status === 'needs_attention') alerts.push(`${supplier.name} (${order.po_number}): ${result.summary}`);
  }
  return { summary: `${result.status.replace('_', ' ')}: ${result.summary}` };
}

// Process one parsed email. mail: { messageId, from, subject, date, text, inReplyTo, references, attachments }
async function processMessage(mail, lookup, alerts) {
  const supplier = lookup(mail.from);
  const base = { messageId: mail.messageId, receivedAt: mail.date };
  if (!supplier) { await record({ ...base, kind: 'ignored' }); return 'ignored'; }

  const info = { ...base, supplierId: supplier.id, from: mail.from, subject: mail.subject };
  try {
    const order = await findOrder(supplier.id, mail);
    const pdfs = (mail.attachments || []).filter(a => /pdf/i.test(a.contentType || '') && a.content?.length <= MAX_PDF_BYTES).slice(0, 3);
    const invoices = [];
    if (pdfs.length && ai.available()) {
      for (const attachment of pdfs) {
        const inv = await handleInvoice({ supplier, mail, attachment, order, alerts });
        if (inv && !inv.duplicate) invoices.push(inv);
      }
    }
    if (invoices.length) {
      await record({ ...info, kind: 'invoice', poId: invoices[0].poId || order?.id, invoiceId: invoices[0].invoiceId, summary: invoices.map(i => i.summary).join(' · ') });
      return 'invoice';
    }
    if (order) {
      const r = await handleReply({ supplier, mail, order, alerts });
      await record({ ...info, kind: 'order_reply', poId: order.id, summary: r.summary });
      return 'order_reply';
    }
    await record({ ...info, kind: 'ignored', summary: 'Supplier email not about an order or invoice' });
    return 'ignored';
  } catch (err) {
    logEvent('mailbox_message_error', { messageId: mail.messageId, error: err.message });
    await record({ ...info, kind: 'error', summary: `Could not process: ${err.message}` });
    return 'error';
  }
}

// Pull new INBOX messages over IMAP (read-only: nothing is marked read or moved)
async function* imapMessages(since, isKnown) {
  const { ImapFlow } = require('imapflow');
  const { simpleParser } = require('mailparser');
  const client = new ImapFlow(mailer.imapConfig());
  await client.connect();
  try {
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    try {
      const uids = (await client.search({ since }, { uid: true })) || [];
      const recent = uids.slice(-MAX_PER_SYNC);
      if (!recent.length) return;
      const envelopes = [];
      for await (const m of client.fetch(recent, { uid: true, envelope: true }, { uid: true })) envelopes.push(m);
      for (const m of envelopes) {
        const messageId = m.envelope?.messageId || `uid-${m.uid}`;
        if (await isKnown(messageId)) continue;
        const from = m.envelope?.from?.[0]?.address || '';
        if (!(await isKnown.supplier(from))) { yield { messageId, from, date: m.envelope?.date, skip: true }; continue; }
        const full = await client.fetchOne(m.uid, { source: true }, { uid: true });
        const p = await simpleParser(full.source);
        yield {
          messageId, from, date: p.date || m.envelope?.date, subject: p.subject || '', text: p.text || '',
          inReplyTo: p.inReplyTo, references: p.references,
          attachments: (p.attachments || []).map(a => ({ filename: a.filename, contentType: a.contentType, content: a.content })),
        };
      }
    } finally { lock.release(); }
  } finally {
    await client.logout().catch(() => {});
  }
}

async function sync(source = imapMessages) {
  const lookup = await supplierDirectory();
  // Look back far enough to re-read recent failures as well as new mail
  const { rows: [{ last, retry }] } = await queryAsTenant(`
    SELECT MAX(received_at) AS last,
           MIN(received_at) FILTER (WHERE kind = 'error' AND attempts < ${MAX_ATTEMPTS} AND created_at > NOW() - ${RETRY_WINDOW}) AS retry
    FROM mail_messages`);
  const sinceMs = Math.min(...[last && new Date(last).getTime() - 86400000, retry && new Date(retry).getTime()].filter(Boolean));
  const since = Number.isFinite(sinceMs) ? new Date(sinceMs) : new Date(Date.now() - FIRST_SYNC_DAYS * 86400000);

  const isKnown = async messageId => (await queryAsTenant(`
    SELECT 1 FROM mail_messages WHERE message_id = $1
      AND NOT (kind = 'error' AND attempts < ${MAX_ATTEMPTS} AND created_at > NOW() - ${RETRY_WINDOW})`, [messageId])).rowCount > 0;
  isKnown.supplier = async from => !!lookup(from);

  const counts = { order_reply: 0, invoice: 0, ignored: 0, error: 0 };
  const alerts = [];
  for await (const mail of source(since, isKnown)) {
    if (mail.skip) { await record({ messageId: mail.messageId, receivedAt: mail.date, kind: 'ignored' }); counts.ignored++; continue; }
    counts[await processMessage(mail, lookup, alerts)]++;
  }
  if (counts.order_reply || counts.invoice || counts.error) logEvent('mailbox_synced', counts);
  return { counts, alerts };
}

module.exports = { sync, processMessage, supplierDirectory, stripQuoted };
