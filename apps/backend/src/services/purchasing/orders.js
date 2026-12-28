// Creating, sending and following up purchase orders.
const { randomUUID } = require('crypto');
const { queryAsTenant } = require('../../db/tenantQuery');
const mailer = require('../mailer');
const { blockersFor } = require('./plan');
const { schedule, localDate } = require('./schedule');
const { buildPoPdf } = require('./pdf');
const { purchaseOrdersTotal } = require('../../metrics');

const newId = prefix => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const money = n => `$${Number(n || 0).toFixed(2)}`;
function badRequest(msg) { return Object.assign(new Error(msg), { status: 400 }); }

// Per-store settings (Purchasing → Settings): company details and automation options
const PROFILE_KEYS = [
  'store_name', 'store_address', 'company_legal_name', 'company_mailing_address', 'company_phone',
  'tax_gst_number', 'tax_qst_number', 'purchasing_signature', 'purchasing_reply_to',
  'purchasing_notify_email', 'purchasing_auto_draft', 'purchasing_draft_time',
];

async function companyProfile() {
  const { rows } = await queryAsTenant(`
    SELECT (SELECT name FROM tenants WHERE id = current_setting('app.current_tenant_id')) AS tenant_name,
           (SELECT json_object_agg(key, value) FROM app_settings WHERE key = ANY($1)) AS settings`, [PROFILE_KEYS]);
  const s = rows[0].settings || {};
  const storeName = s.store_name || rows[0].tenant_name || 'KaleMart';
  return {
    storeName,
    legalName: s.company_legal_name || null,
    storeAddress: s.store_address || '',
    mailingAddress: s.company_mailing_address || s.store_address || '',
    phone: s.company_phone || null,
    gstNumber: s.tax_gst_number || null,
    qstNumber: s.tax_qst_number || null,
    signature: s.purchasing_signature || storeName,
    replyTo: s.purchasing_reply_to || null,
    notifyEmail: s.purchasing_notify_email || null,
    autoDraft: s.purchasing_auto_draft === 'on',
    draftTime: /^\d{2}:\d{2}$/.test(s.purchasing_draft_time || '') ? s.purchasing_draft_time : '07:00',
  };
}

const orderSubject = (po, company) => `Commande / Order ${po.po_number} — ${company.storeName}`;

function orderEmail(po, supplier, lines, company) {
  const total = lines.every(l => l.unit_cost > 0) ? lines.reduce((s, l) => s + l.qty * Number(l.unit_cost), 0) : null;
  const body = [
    'Bonjour,',
    '',
    `Voici notre commande / Here is our order ${po.po_number}` +
      (po.expected_date ? ` — livraison souhaitée / requested delivery: ${localDate(po.expected_date)}` : ''),
    supplier.account_number ? `Compte / Account: ${supplier.account_number}` : null,
    'Le bon de commande est en pièce jointe (PDF). / The purchase order is attached (PDF).',
    '',
    ...lines.map(l => `- ${l.qty} × ${l.description}${l.supplier_sku ? ` [${l.supplier_sku}]` : ''}` +
      (l.case_pack > 1 ? ` (caisse de / case of ${l.case_pack})` : '') +
      (Number(l.unit_cost) > 0 ? ` @ ${money(l.unit_cost)}` : '')),
    '',
    total != null ? `Total (avant taxes / before tax): ${money(total)}` : null,
    company.storeAddress ? `Livraison / Delivery: ${company.storeAddress}` : null,
    po.note ? `Note: ${po.note}` : null,
    '',
    'Merci de confirmer en répondant à ce courriel. / Please confirm by replying to this email.',
    '',
    company.signature,
  ].filter(l => l !== null).join('\n');
  return { subject: orderSubject(po, company), body };
}

async function loadOrder(poId) {
  const { rows: [po] } = await queryAsTenant('SELECT * FROM purchase_orders WHERE id = $1', [poId]);
  if (!po) throw Object.assign(new Error('Order not found'), { status: 404 });
  const [{ rows: [supplier] }, { rows: lines }] = await Promise.all([
    queryAsTenant('SELECT * FROM suppliers WHERE id = $1', [po.supplier_id]),
    queryAsTenant('SELECT * FROM purchase_order_lines WHERE po_id = $1 ORDER BY id', [poId]),
  ]);
  return { po, supplier, lines };
}

async function orderPdf(poId) {
  const { po, supplier, lines } = await loadOrder(poId);
  return { po, pdf: await buildPoPdf({ po, supplier, lines, company: await companyProfile() }) };
}

// opts: { note, autoDrafted, expiresAt }
async function createPO(client, supplier, lines, opts = {}) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext(current_setting('app.current_tenant_id') || ':po'))");
  const { rows: [{ n }] } = await client.query(
    "SELECT COALESCE(MAX(NULLIF(regexp_replace(po_number, '\\D', '', 'g'), '')::int), 0) + 1 AS n FROM purchase_orders");
  const id = newId('po');
  const poNumber = `PO-${String(n).padStart(4, '0')}`;
  const { rows: [po] } = await client.query(`
    INSERT INTO purchase_orders (id, tenant_id, po_number, supplier_id, status, expected_date, note, auto_drafted, draft_expires_at)
    VALUES ($1, current_setting('app.current_tenant_id'), $2, $3, 'draft', $4, $5, $6, $7) RETURNING *`,
    [id, poNumber, supplier.id, schedule(supplier).expectedDate, opts.note || null, !!opts.autoDrafted, opts.expiresAt || null]);
  for (const l of lines) {
    const qty = parseInt(l.qty, 10);
    if (!qty || qty < 1) continue;
    await client.query(`
      INSERT INTO purchase_order_lines (tenant_id, po_id, product_id, supplier_sku, description, qty, case_pack, unit_cost)
      VALUES (current_setting('app.current_tenant_id'), $1, $2, $3, $4, $5, $6, $7)`,
      [id, l.productId || null, l.supplierSku || null, l.description || l.name, qty, parseInt(l.casePack, 10) || 1, Number(l.unitCost) || 0]);
  }
  return po;
}

// Send (or queue) one draft order. Email suppliers get the email + PDF now; portal and
// phone suppliers are marked "to place" with an upload file ready.
async function dispatch(poId) {
  const { po, supplier, lines } = await loadOrder(poId);
  if (po.status !== 'draft') throw badRequest(`Order is already ${po.status}`);
  if (!lines.length) throw badRequest('Order has no lines');
  const blockers = blockersFor(supplier);
  if (blockers.length) throw badRequest(blockers.join('; '));

  let updated;
  if (supplier.order_method === 'email') {
    const company = await companyProfile();
    const { subject, body } = orderEmail(po, supplier, lines, company);
    const pdf = await buildPoPdf({ po, supplier, lines, company });
    const sent = await mailer.send({
      to: supplier.order_email, cc: supplier.order_cc, subject, text: body, replyTo: company.replyTo,
      attachments: [{ filename: `${po.po_number}.pdf`, content: pdf, contentType: 'application/pdf' }],
    });
    // Only really-emailed orders wait for (and get followed up on) a supplier reply
    ({ rows: [updated] } = await queryAsTenant(`
      UPDATE purchase_orders SET status = 'sent', sent_at = NOW(), sent_via = $2, sent_to = $3, message_id = $4,
             mail_thread_id = $5, confirmation = CASE WHEN $2 = 'email' THEN 'pending' END
      WHERE id = $1 RETURNING *`, [poId, sent.mode === 'gmail' ? 'email' : 'log', sent.to, sent.messageId, sent.threadId]));
  } else {
    ({ rows: [updated] } = await queryAsTenant(
      "UPDATE purchase_orders SET status = 'to_place', sent_via = $2 WHERE id = $1 RETURNING *", [poId, supplier.order_method]));
  }
  purchaseOrdersTotal.add(1, { via: updated.sent_via });
  return updated;
}

// One polite reminder in the same email thread when a supplier hasn't confirmed
async function sendFollowUp(poId) {
  const { po, supplier } = await loadOrder(poId);
  const company = await companyProfile();
  const text = [
    'Bonjour,', '',
    `Pourriez-vous confirmer la réception de notre commande ${po.po_number}` +
      (po.expected_date ? ` et la livraison prévue le ${localDate(po.expected_date)}` : '') + ' ?',
    `Could you confirm you received our order ${po.po_number}` +
      (po.expected_date ? ` and the delivery on ${localDate(po.expected_date)}` : '') + '?',
    '', 'Merci / Thank you,', company.signature,
  ].join('\n');
  const sent = await mailer.send({
    to: supplier.order_email, cc: supplier.order_cc, replyTo: company.replyTo, text,
    subject: `Re: ${orderSubject(po, company)}`,
    inReplyTo: po.message_id || undefined, references: po.message_id || undefined,
    threadId: po.mail_thread_id || undefined,
  });
  await queryAsTenant('UPDATE purchase_orders SET followup_sent_at = NOW() WHERE id = $1', [poId]);
  return sent;
}

module.exports = { PROFILE_KEYS, companyProfile, orderEmail, orderSubject, createPO, dispatch, sendFollowUp, orderPdf, newId, badRequest, money };
