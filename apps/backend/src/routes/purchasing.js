const router = require('express').Router();
const { queryAsTenant, transactAsTenant, currentTenantId } = require('../db/tenantQuery');
const mailer = require('../services/mailer');
const { logEvent } = require('../observability/log');
const { buildPlan, blockersFor } = require('../services/purchasing/plan');
const {
  PROFILE_KEYS, companyProfile, createPO, dispatch, orderPdf, orderEmail, newId, badRequest, money,
} = require('../services/purchasing/orders');
const { buildPoPdf } = require('../services/purchasing/pdf');
const automation = require('../services/purchasing/automation');
const gmail = require('../services/gmail');

// ── Restock plan and stock status ────────────────────────────────────────────

router.get('/plan', async (req, res, next) => {
  try {
    const { orders, unassigned } = await buildPlan();
    res.json({ orders, unassigned, mail: await mailer.status() });
  } catch (e) { next(e); }
});

// Every product with days of stock left and who supplies it (Restock page)
router.get('/stock', async (req, res, next) => {
  try {
    const { stock, orders } = await buildPlan();
    const count = s => stock.filter(x => x.status === s).length;
    res.json({
      summary: { critical: count('critical'), order: count('order'), ok: count('ok'), suppliersToOrder: orders.length },
      stock,
    });
  } catch (e) { next(e); }
});

// ── Creating and sending orders ──────────────────────────────────────────────

// One click: create and send every order in the body.
// Body: { orders: [{ supplierId, note?, lines: [{ productId, description, supplierSku, qty, casePack, unitCost }] }] }
router.post('/send-all', async (req, res, next) => {
  try {
    const orders = req.body.orders;
    if (!Array.isArray(orders) || !orders.length) throw badRequest('orders array required');
    const results = [];
    for (const o of orders) {
      const result = { supplierId: o.supplierId };
      try {
        const po = await transactAsTenant(async client => {
          const { rows: [supplier] } = await client.query('SELECT * FROM suppliers WHERE id = $1', [o.supplierId]);
          if (!supplier) throw badRequest('Supplier not found');
          result.supplierName = supplier.name;
          const blockers = blockersFor(supplier);
          if (blockers.length) throw badRequest(blockers.join('; '));
          return createPO(client, supplier, o.lines || [], { note: o.note });
        });
        result.poId = po.id; result.poNumber = po.po_number;
        const sent = await dispatch(po.id);
        result.status = sent.status; result.sentVia = sent.sent_via; result.sentTo = sent.sent_to;
      } catch (err) {
        result.error = err.message;
      }
      results.push(result);
    }
    logEvent('purchase_orders_send_all', {
      count: results.length, failed: results.filter(r => r.error).length, tenantId: req.tenantId,
    });
    res.json({ results, mail: await mailer.status() });
  } catch (e) { next(e); }
});

// Send prepared drafts (the morning auto-drafts). Body: { poIds? } — all drafts when omitted.
router.post('/drafts/send', async (req, res, next) => {
  try {
    res.json({ results: await automation.sendDrafts(req.body.poIds), mail: await mailer.status() });
  } catch (e) { next(e); }
});

const ORDER_LIST_SQL = `
  SELECT o.id, o.po_number AS "poNumber", o.supplier_id AS "supplierId", s.name AS "supplierName",
         s.order_method AS "orderMethod", s.portal_url AS "portalUrl", s.phone,
         o.status, o.expected_date AS "expectedDate", o.sent_at AS "sentAt", o.sent_via AS "sentVia",
         o.sent_to AS "sentTo", o.received_at AS "receivedAt", o.note, o.created_at AS "createdAt",
         o.auto_drafted AS "autoDrafted", o.draft_expires_at AS "draftExpiresAt",
         o.confirmation, o.confirmation_note AS "confirmationNote", o.last_reply_at AS "lastReplyAt",
         o.followup_sent_at AS "followupSentAt",
         COALESCE(SUM(l.qty * l.unit_cost), 0)::float AS total, COUNT(l.id)::int AS "lineCount"
  FROM purchase_orders o
  JOIN suppliers s ON s.id = o.supplier_id
  LEFT JOIN purchase_order_lines l ON l.po_id = o.id
`;

router.get('/orders', async (req, res, next) => {
  try {
    const params = [], where = [];
    if (req.query.status) { params.push(req.query.status.split(',')); where.push(`o.status = ANY($${params.length})`); }
    if (req.query.supplierId) { params.push(req.query.supplierId); where.push(`o.supplier_id = $${params.length}`); }
    if (req.query.confirmation) { params.push(req.query.confirmation); where.push(`o.confirmation = $${params.length}`); }
    const { rows } = await queryAsTenant(
      ORDER_LIST_SQL + (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
      ' GROUP BY o.id, s.id ORDER BY o.created_at DESC LIMIT 200', params);
    res.json(rows);
  } catch (e) { next(e); }
});

async function orderDetail(id) {
  const { rows } = await queryAsTenant(ORDER_LIST_SQL + ' WHERE o.id = $1 GROUP BY o.id, s.id', [id]);
  if (!rows.length) return null;
  const [{ rows: lines }, { rows: emails }] = await Promise.all([
    queryAsTenant(`
      SELECT id, product_id AS "productId", supplier_sku AS "supplierSku", description, qty,
             case_pack AS "casePack", unit_cost::float AS "unitCost", received_qty AS "receivedQty", damaged_qty AS "damagedQty"
      FROM purchase_order_lines WHERE po_id = $1 ORDER BY id`, [id]),
    queryAsTenant(`
      SELECT kind, from_addr AS "from", subject, received_at AS "receivedAt", summary
      FROM mail_messages WHERE po_id = $1 ORDER BY received_at`, [id]),
  ]);
  return { ...rows[0], lines, emails };
}

router.get('/orders/:id', async (req, res, next) => {
  try {
    const order = await orderDetail(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json(order);
  } catch (e) { next(e); }
});

router.get('/orders/:id/pdf', async (req, res, next) => {
  try {
    const { po, pdf } = await orderPdf(req.params.id);
    res.type('application/pdf').attachment(`${po.po_number}.pdf`).send(pdf);
  } catch (e) { next(e); }
});

// Change quantities on a draft before it is sent. Body: { lines: [{ id, qty }] } — qty 0 removes the line.
router.put('/orders/:id/lines', async (req, res, next) => {
  try {
    await transactAsTenant(async client => {
      const { rows: [po] } = await client.query('SELECT status FROM purchase_orders WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!po) throw Object.assign(new Error('Order not found'), { status: 404 });
      if (po.status !== 'draft') throw badRequest('Only draft orders can be changed');
      for (const l of req.body.lines || []) {
        const qty = Math.max(0, parseInt(l.qty, 10) || 0);
        if (qty === 0) await client.query('DELETE FROM purchase_order_lines WHERE id = $1 AND po_id = $2', [l.id, req.params.id]);
        else await client.query('UPDATE purchase_order_lines SET qty = $3 WHERE id = $1 AND po_id = $2', [l.id, req.params.id, qty]);
      }
    });
    res.json(await orderDetail(req.params.id));
  } catch (e) { next(e); }
});

router.post('/orders/:id/send', async (req, res, next) => {
  try { res.json(await dispatch(req.params.id)); } catch (e) { next(e); }
});

// For portal/phone orders: user confirms it was placed on the supplier's site
router.post('/orders/:id/placed', async (req, res, next) => {
  try {
    const { rows } = await queryAsTenant(
      "UPDATE purchase_orders SET status = 'sent', sent_at = NOW(), confirmation = 'confirmed' WHERE id = $1 AND status = 'to_place' RETURNING id",
      [req.params.id]);
    if (!rows.length) throw badRequest('Only orders waiting to be placed can be marked placed');
    res.json(await orderDetail(req.params.id));
  } catch (e) { next(e); }
});

// Manual override of what the supplier said (e.g. confirmed by phone)
router.post('/orders/:id/confirmation', async (req, res, next) => {
  try {
    const { confirmation, note } = req.body;
    if (!['pending', 'confirmed', 'needs_attention'].includes(confirmation)) throw badRequest('confirmation must be pending, confirmed or needs_attention');
    await queryAsTenant('UPDATE purchase_orders SET confirmation = $2, confirmation_note = COALESCE($3, confirmation_note) WHERE id = $1',
      [req.params.id, confirmation, note || null]);
    res.json(await orderDetail(req.params.id));
  } catch (e) { next(e); }
});

router.post('/orders/:id/:action(cancel|close)', async (req, res, next) => {
  try {
    const to = req.params.action === 'cancel' ? 'cancelled' : 'closed';
    const allowed = to === 'cancelled' ? ['draft', 'to_place', 'sent'] : ['received'];
    const { rows } = await queryAsTenant(
      'UPDATE purchase_orders SET status = $2 WHERE id = $1 AND status = ANY($3) RETURNING id', [req.params.id, to, allowed]);
    if (!rows.length) throw badRequest(`Order can't be ${to} from its current status`);
    res.json(await orderDetail(req.params.id));
  } catch (e) { next(e); }
});

// Upload file for supplier portals (most accept a CSV quick-order upload)
router.get('/orders/:id/csv', async (req, res, next) => {
  try {
    const order = await orderDetail(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = ['supplier_sku,description,qty_cases,case_pack',
      ...order.lines.map(l => [q(l.supplierSku), q(l.description), l.qty, l.casePack].join(','))].join('\n');
    res.type('text/csv').attachment(`${order.poNumber}-${order.supplierName.replace(/[^\w]+/g, '_')}.csv`).send(csv);
  } catch (e) { next(e); }
});

// ── Receiving ────────────────────────────────────────────────────────────────
// Body: { lines: [{ id, receivedQty, damagedQty }] } — quantities in cases.
// Good units go straight into inventory.

router.post('/orders/:id/receive', async (req, res, next) => {
  try {
    const input = Object.fromEntries((req.body.lines || []).map(l => [String(l.id), l]));
    await transactAsTenant(async client => {
      const { rows: [po] } = await client.query('SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!po) throw Object.assign(new Error('Order not found'), { status: 404 });
      if (!['sent', 'to_place'].includes(po.status)) throw badRequest(`Order is ${po.status}; only sent orders can be received`);
      const { rows: lines } = await client.query('SELECT * FROM purchase_order_lines WHERE po_id = $1', [po.id]);
      for (const line of lines) {
        const given = input[String(line.id)] || {};
        const received = Math.max(0, parseInt(given.receivedQty ?? line.qty, 10) || 0);
        const damaged = Math.min(received, Math.max(0, parseInt(given.damagedQty ?? 0, 10) || 0));
        await client.query('UPDATE purchase_order_lines SET received_qty = $2, damaged_qty = $3 WHERE id = $1', [line.id, received, damaged]);
        const goodUnits = (received - damaged) * line.case_pack;
        if (!line.product_id || goodUnits <= 0) continue;
        const { rowCount } = await client.query(`
          UPDATE inventory SET quantity = quantity + $2, updated_at = NOW()
          WHERE id = (SELECT id FROM inventory WHERE product_id = $1 ORDER BY id LIMIT 1)`, [line.product_id, goodUnits]);
        if (!rowCount) {
          await client.query(`
            INSERT INTO inventory (id, tenant_id, product_id, quantity, min_quantity, location)
            VALUES ($1, current_setting('app.current_tenant_id'), $2, $3, 0, 'backstore')`,
            [newId('inv'), line.product_id, goodUnits]);
        }
      }
      await client.query("UPDATE purchase_orders SET status = 'received', received_at = NOW() WHERE id = $1", [po.id]);
    });
    // An invoice that arrived before the delivery can be matched now
    await automation.rematchInvoices(req.params.id);
    const order = await orderDetail(req.params.id);
    const shortages = order.lines
      .filter(l => l.receivedQty < l.qty || l.damagedQty > 0)
      .map(l => ({ ...l, missing: l.qty - l.receivedQty, value: +(((l.qty - l.receivedQty) + l.damagedQty) * l.unitCost).toFixed(2) }));
    logEvent('purchase_order_received', { poId: order.id, shortages: shortages.length, tenantId: req.tenantId });
    res.json({ ...order, shortages });
  } catch (e) { next(e); }
});

// ── Invoices (three-way match: order → receipt → invoice) ────────────────────

const INVOICE_SQL = `
  SELECT i.id, i.supplier_id AS "supplierId", s.name AS "supplierName", i.po_id AS "poId", o.po_number AS "poNumber",
         i.invoice_no AS "invoiceNo", i.invoice_date AS "invoiceDate", i.subtotal::float, i.gst::float, i.qst::float,
         i.due_date AS "dueDate", i.status, i.note, o.received_at AS "receivedAt",
         i.source, i.pdf_name AS "pdfName", (i.pdf IS NOT NULL) AS "hasPdf",
         (SELECT SUM(GREATEST(COALESCE(l.received_qty,0) - l.damaged_qty, 0) * l.unit_cost)::float
            FROM purchase_order_lines l WHERE l.po_id = i.po_id) AS "receivedValue"
  FROM supplier_invoices i
  JOIN suppliers s ON s.id = i.supplier_id
  LEFT JOIN purchase_orders o ON o.id = i.po_id
`;
const withMatch = automation.withMatch;

router.get('/invoices', async (req, res, next) => {
  try {
    const { rows } = await queryAsTenant(INVOICE_SQL + ' ORDER BY i.due_date NULLS LAST, i.invoice_date DESC LIMIT 300');
    res.json(rows.map(withMatch));
  } catch (e) { next(e); }
});

router.get('/invoices/:id/pdf', async (req, res, next) => {
  try {
    const { rows: [inv] } = await queryAsTenant('SELECT pdf, pdf_name FROM supplier_invoices WHERE id = $1', [req.params.id]);
    if (!inv?.pdf) return res.status(404).json({ error: 'No PDF stored for this invoice' });
    res.type('application/pdf').attachment(inv.pdf_name || 'invoice.pdf').send(inv.pdf);
  } catch (e) { next(e); }
});

const INVOICE_FIELDS = { supplierId: 'supplier_id', poId: 'po_id', invoiceNo: 'invoice_no', invoiceDate: 'invoice_date',
  subtotal: 'subtotal', gst: 'gst', qst: 'qst', dueDate: 'due_date', status: 'status', note: 'note' };
const INVOICE_STATUSES = ['to_check', 'matched', 'disputed', 'paid'];

function invoiceColumns(body) {
  const cols = [], vals = [];
  for (const [f, c] of Object.entries(INVOICE_FIELDS)) {
    if (!(f in body)) continue;
    const v = body[f] === '' ? null : body[f];
    if (f === 'status' && !INVOICE_STATUSES.includes(v)) throw badRequest(`status must be one of ${INVOICE_STATUSES.join(', ')}`);
    cols.push(c); vals.push(v);
  }
  return [cols, vals];
}

router.post('/invoices', async (req, res, next) => {
  try {
    const { supplierId, invoiceNo, invoiceDate, subtotal } = req.body;
    if (!supplierId || !invoiceNo || !invoiceDate || subtotal == null) throw badRequest('supplierId, invoiceNo, invoiceDate, subtotal are required');
    const [cols, vals] = invoiceColumns(req.body);
    const id = newId('inv');
    await queryAsTenant(`
      INSERT INTO supplier_invoices (id, tenant_id, ${cols.join(', ')})
      VALUES ($1, current_setting('app.current_tenant_id'), ${cols.map((_, i) => `$${i + 2}`).join(', ')})`, [id, ...vals]);
    const { rows } = await queryAsTenant(INVOICE_SQL + ' WHERE i.id = $1', [id]);
    res.status(201).json(withMatch(rows[0]));
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'This invoice number is already recorded for this supplier' });
    next(e);
  }
});

router.patch('/invoices/:id', async (req, res, next) => {
  try {
    const [cols, vals] = invoiceColumns(req.body);
    if (!cols.length) throw badRequest('Nothing to update');
    const { rowCount } = await queryAsTenant(
      `UPDATE supplier_invoices SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [req.params.id, ...vals]);
    if (!rowCount) return res.status(404).json({ error: 'Invoice not found' });
    const { rows } = await queryAsTenant(INVOICE_SQL + ' WHERE i.id = $1', [req.params.id]);
    res.json(withMatch(rows[0]));
  } catch (e) { next(e); }
});

// ── Claims (short, damaged, wrong items; billing errors) ─────────────────────

const CLAIM_SQL = `
  SELECT c.id, c.supplier_id AS "supplierId", s.name AS "supplierName", c.po_id AS "poId", o.po_number AS "poNumber",
         c.type, c.amount::float, c.status, c.description, c.created_at AS "createdAt"
  FROM supplier_claims c
  JOIN suppliers s ON s.id = c.supplier_id
  LEFT JOIN purchase_orders o ON o.id = c.po_id
`;
const CLAIM_STATUSES = ['open', 'sent', 'credited', 'closed'];

router.get('/claims', async (req, res, next) => {
  try {
    const { rows } = await queryAsTenant(CLAIM_SQL + ' ORDER BY c.created_at DESC LIMIT 300');
    res.json(rows);
  } catch (e) { next(e); }
});

router.post('/claims', async (req, res, next) => {
  try {
    const { supplierId, poId, type, amount, description } = req.body;
    if (!supplierId || !type) throw badRequest('supplierId and type are required');
    const id = newId('clm');
    await queryAsTenant(`
      INSERT INTO supplier_claims (id, tenant_id, supplier_id, po_id, type, amount, description)
      VALUES ($1, current_setting('app.current_tenant_id'), $2, $3, $4, $5, $6)`,
      [id, supplierId, poId || null, type, amount === '' || amount == null ? null : Number(amount), description || null]);
    const { rows } = await queryAsTenant(CLAIM_SQL + ' WHERE c.id = $1', [id]);
    res.status(201).json(rows[0]);
  } catch (e) { next(e); }
});

router.patch('/claims/:id', async (req, res, next) => {
  try {
    const { status, amount, description } = req.body;
    if (status && !CLAIM_STATUSES.includes(status)) throw badRequest(`status must be one of ${CLAIM_STATUSES.join(', ')}`);
    const { rowCount } = await queryAsTenant(`
      UPDATE supplier_claims SET status = COALESCE($2, status), amount = COALESCE($3, amount),
             description = COALESCE($4, description) WHERE id = $1`,
      [req.params.id, status || null, amount === '' || amount == null ? null : Number(amount), description ?? null]);
    if (!rowCount) return res.status(404).json({ error: 'Claim not found' });
    const { rows } = await queryAsTenant(CLAIM_SQL + ' WHERE c.id = $1', [req.params.id]);
    res.json(rows[0]);
  } catch (e) { next(e); }
});

router.post('/claims/:id/email', async (req, res, next) => {
  try {
    const { rows: [claim] } = await queryAsTenant(CLAIM_SQL + ' WHERE c.id = $1', [req.params.id]);
    if (!claim) return res.status(404).json({ error: 'Claim not found' });
    const { rows: [supplier] } = await queryAsTenant('SELECT * FROM suppliers WHERE id = $1', [claim.supplierId]);
    const to = supplier.order_email || supplier.contacts?.find(c => c.email)?.email;
    const company = await companyProfile();
    const text = [
      'Bonjour,', '',
      `Nous avons un problème avec ${claim.poNumber ? `la commande / order ${claim.poNumber}` : 'une livraison / a delivery'} : ${claim.type}.`,
      '', claim.description || '', '',
      claim.amount ? `Montant / Amount: ${money(claim.amount)}` : null,
      '',
      'Merci de nous envoyer une note de crédit ou de livrer les articles manquants. / Please send a credit note or deliver the missing items.',
      '', company.signature,
    ].filter(l => l !== null).join('\n');
    const sent = await mailer.send({
      to, cc: supplier.order_cc, replyTo: company.replyTo, text,
      subject: `Réclamation / Claim${claim.poNumber ? ` ${claim.poNumber}` : ''} — ${company.storeName}`,
    });
    await queryAsTenant("UPDATE supplier_claims SET status = 'sent' WHERE id = $1 AND status = 'open'", [claim.id]);
    res.json({ ok: true, sentVia: sent.mode === 'gmail' ? 'email' : 'log', to: sent.to });
  } catch (e) { next(e); }
});

// ── Settings, automation and mailbox ─────────────────────────────────────────

router.get('/mail-status', async (req, res, next) => {
  try { res.json(await mailer.status()); } catch (e) { next(e); }
});

// "Connect Gmail": returns the Google sign-in link for this store
router.get('/gmail/connect', async (req, res, next) => {
  try {
    const st = await mailer.status();
    if (!st.canConnect) throw badRequest(st.reason && /demo/.test(st.reason) ? st.reason : 'Gmail connection is not set up on this server');
    res.json({ url: gmail.authUrl(currentTenantId()) });
  } catch (e) { next(e); }
});

// Email a sample order (with its PDF) from the store Gmail to itself — what suppliers will see
router.post('/gmail/test', async (req, res, next) => {
  try {
    const st = await mailer.status();
    if (st.mode !== 'gmail') throw badRequest(st.reason || 'Gmail is not connected');
    const company = await companyProfile();
    const po = { po_number: 'PO-TEST', created_at: new Date(), expected_date: null, note: 'TEST — this is a sample, not a real order' };
    const supplier = { name: 'Sample Supplier', order_email: st.from, account_number: null };
    const lines = [
      { description: 'Kéfir nature 1 L', supplier_sku: 'SAMPLE-1', qty: 2, case_pack: 6, unit_cost: 21.5 },
      { description: 'Barres protéinées', supplier_sku: 'SAMPLE-2', qty: 1, case_pack: 12, unit_cost: 30 },
    ];
    const { subject, body } = orderEmail(po, supplier, lines, company);
    const pdf = await buildPoPdf({ po, supplier, lines, company });
    const sent = await mailer.send({
      to: st.from, subject: `[TEST] ${subject}`, text: body,
      attachments: [{ filename: 'PO-TEST.pdf', content: pdf, contentType: 'application/pdf' }],
    });
    res.json({ to: sent.to });
  } catch (e) { next(e); }
});

router.post('/gmail/disconnect', async (req, res, next) => {
  try { await gmail.disconnect(); res.json(await mailer.status()); } catch (e) { next(e); }
});

router.get('/settings', async (req, res, next) => {
  try {
    const { rows } = await queryAsTenant('SELECT key, value FROM app_settings WHERE key = ANY($1)', [PROFILE_KEYS]);
    res.json({ settings: Object.fromEntries(rows.map(r => [r.key, r.value])), mail: await mailer.status() });
  } catch (e) { next(e); }
});

router.put('/settings', async (req, res, next) => {
  try {
    for (const [key, raw] of Object.entries(req.body || {})) {
      if (!PROFILE_KEYS.includes(key)) continue;
      const value = raw == null ? '' : String(raw).trim();
      if (key === 'purchasing_draft_time' && value && !/^\d{2}:\d{2}$/.test(value)) throw badRequest('Draft time must be HH:MM');
      if (!value) {
        await queryAsTenant('DELETE FROM app_settings WHERE key = $1', [key]);
      } else {
        await queryAsTenant(`
          INSERT INTO app_settings (tenant_id, key, value, updated_at)
          VALUES (current_setting('app.current_tenant_id'), $1, $2, NOW())
          ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [key, value]);
      }
    }
    const { rows } = await queryAsTenant('SELECT key, value FROM app_settings WHERE key = ANY($1)', [PROFILE_KEYS]);
    res.json({ settings: Object.fromEntries(rows.map(r => [r.key, r.value])) });
  } catch (e) { next(e); }
});

// Run the automation for this store right now (what the scheduler does on its own).
// Body: { draft: true } also prepares today's drafts even before the usual draft time.
router.post('/automation/run', async (req, res, next) => {
  try {
    res.json(await automation.runForTenant(currentTenantId(), { forceDraft: !!req.body?.draft }));
  } catch (e) { next(e); }
});

// What the mailbox sync did with each supplier email
router.get('/inbox', async (req, res, next) => {
  try {
    const { rows } = await queryAsTenant(`
      SELECT m.id, m.kind, m.from_addr AS "from", m.subject, m.received_at AS "receivedAt", m.summary,
             s.name AS "supplierName", o.po_number AS "poNumber", m.po_id AS "poId", m.invoice_id AS "invoiceId"
      FROM mail_messages m
      LEFT JOIN suppliers s ON s.id = m.supplier_id
      LEFT JOIN purchase_orders o ON o.id = m.po_id
      WHERE m.kind <> 'ignored'
      ORDER BY m.received_at DESC NULLS LAST LIMIT 100`);
    res.json(rows);
  } catch (e) { next(e); }
});

module.exports = router;
