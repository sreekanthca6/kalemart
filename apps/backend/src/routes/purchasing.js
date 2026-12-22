const router = require('express').Router();
const { randomUUID } = require('crypto');
const { queryAsTenant, transactAsTenant } = require('../db/tenantQuery');
const inventorySvc = require('../services/inventoryService');
const mailer = require('../services/mailer');
const { purchaseOrdersTotal } = require('../metrics');
const { logEvent } = require('../observability/log');

const STORE_TZ        = 'America/Toronto'; // same clock as Montréal
const DEFAULT_LEAD    = 3;                 // business days, when a supplier has none on file
const REVIEW_DAYS     = 7;                 // stock to cover beyond the delivery (order once a week)

const newId = prefix => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const money = n => `$${Number(n || 0).toFixed(2)}`;
function badRequest(msg) { return Object.assign(new Error(msg), { status: 400 }); }

// ── Delivery schedule ────────────────────────────────────────────────────────

// Store-local date + minutes since midnight, independent of the server's timezone
function storeNow(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: STORE_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(x => [x.type, x.value]));
  return { date: new Date(Date.UTC(+p.year, +p.month - 1, +p.day)), minutes: +p.hour * 60 + +p.minute };
}

const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const isWeekend = d => d.getUTCDay() === 0 || d.getUTCDay() === 6;
const isoDate = d => d.toISOString().slice(0, 10);
// pg returns DATE columns as local-midnight Dates; read them back with local getters
const localDate = d => d instanceof Date
  ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  : String(d).slice(0, 10);

function schedule(supplier, now = new Date()) {
  const { date: today, minutes } = storeNow(now);
  const cutoff = supplier.cutoff_time ? (([h, m]) => h * 60 + m)(supplier.cutoff_time.split(':').map(Number)) : null;
  const pastCutoff = cutoff != null && minutes >= cutoff;

  // Orders placed after the cut-off (or on a weekend) are processed the next business day
  let orderDay = pastCutoff ? addDays(today, 1) : today;
  while (isWeekend(orderDay)) orderDay = addDays(orderDay, 1);

  let delivery = orderDay, lead = supplier.lead_days ?? DEFAULT_LEAD;
  while (lead > 0) { delivery = addDays(delivery, 1); if (!isWeekend(delivery)) lead--; }
  const days = supplier.delivery_weekdays || [];
  if (days.length) { while (!days.includes(delivery.getUTCDay())) delivery = addDays(delivery, 1); }

  return {
    expectedDate: isoDate(delivery),
    leadDays: Math.round((delivery - today) / 86400000),
    cutoffTime: supplier.cutoff_time || null,
    pastCutoff,
  };
}

// ── Minimum order check ──────────────────────────────────────────────────────

function checkMinimum(supplier, lines) {
  const amount = supplier.min_order_amount == null ? null : Number(supplier.min_order_amount);
  if (amount == null) return { ok: true, message: null };
  const unit = supplier.min_order_unit || 'CAD';
  let have;
  if (unit === 'CAD') {
    if (lines.some(l => l.unitCost == null)) return { ok: true, message: `Minimum ${money(amount)} — add case costs to check it` };
    have = lines.reduce((s, l) => s + l.qty * l.unitCost, 0);
    return have >= amount
      ? { ok: true, message: null }
      : { ok: false, message: `Below minimum: ${money(have)} of ${money(amount)}` };
  }
  have = unit === 'units' ? lines.reduce((s, l) => s + l.qty * (l.casePack || 1), 0) : lines.reduce((s, l) => s + l.qty, 0);
  return have >= amount
    ? { ok: true, message: null }
    : { ok: false, message: `Below minimum: ${have} of ${amount} ${unit}` };
}

function blockersFor(supplier) {
  const b = [];
  if (supplier.stage !== 'active') b.push(`Account not active (${supplier.stage.replace('_', ' ')})`);
  if (supplier.order_method === 'none') b.push('No ordering method set');
  if (supplier.order_method === 'email' && !supplier.order_email) b.push('No order email on file');
  return b;
}

// ── Restock plan, grouped by supplier ────────────────────────────────────────

async function velocity() {
  const { rows } = await queryAsTenant(`
    SELECT oi.inventory_id AS id, COALESCE(SUM(oi.quantity), 0)::int AS sold
    FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE o.created_at >= NOW() - INTERVAL '14 days' AND o.status = 'completed'
    GROUP BY oi.inventory_id`);
  return Object.fromEntries(rows.map(r => [r.id, r.sold]));
}

router.get('/plan', async (req, res, next) => {
  try {
    const [inventory, vel, { rows: links }, { rows: suppliers }] = await Promise.all([
      inventorySvc.list(),
      velocity(),
      queryAsTenant('SELECT * FROM product_suppliers WHERE is_primary = true'),
      queryAsTenant('SELECT * FROM suppliers'),
    ]);
    const linkByProduct = Object.fromEntries(links.map(l => [l.product_id, l]));
    const supplierById = Object.fromEntries(suppliers.map(s => [s.id, s]));

    // Sum stock across locations so one product is one order line
    const byProduct = new Map();
    for (const inv of inventory) {
      if (!inv.product) continue;
      const cur = byProduct.get(inv.productId) || { product: inv.product, stock: 0, minQuantity: 0, sold14d: 0 };
      cur.stock += inv.quantity;
      cur.minQuantity += inv.minQuantity;
      cur.sold14d += vel[inv.id] || 0;
      byProduct.set(inv.productId, cur);
    }

    const groups = new Map(), unassigned = [];
    for (const [productId, item] of byProduct) {
      const link = linkByProduct[productId];
      const supplier = link && supplierById[link.supplier_id];
      const sched = supplier ? schedule(supplier) : { leadDays: DEFAULT_LEAD };
      const daily = item.sold14d / 14;
      const stockAtDelivery = item.stock - daily * sched.leadDays;
      if (item.stock > 0 && stockAtDelivery >= item.minQuantity) continue;

      // Order up to: safety stock + demand until the delivery after next
      const target = Math.ceil(daily * (sched.leadDays + REVIEW_DAYS)) + item.minQuantity;
      const units = Math.max(target - item.stock, item.minQuantity || 1);
      const row = {
        productId, name: item.product.name, sku: item.product.sku, category: item.product.category,
        stock: item.stock, minQuantity: item.minQuantity, dailyRate: +daily.toFixed(2),
        unitsNeeded: units,
      };
      if (!supplier) { unassigned.push(row); continue; }

      const casePack = link.case_pack || 1;
      const qty = Math.ceil(units / casePack);
      const unitCost = link.case_cost == null ? null : Number(link.case_cost);
      if (!groups.has(supplier.id)) groups.set(supplier.id, { supplier, sched, lines: [] });
      groups.get(supplier.id).lines.push({
        ...row, supplierSku: link.supplier_sku, casePack, qty, unitCost,
        lineTotal: unitCost == null ? null : +(qty * unitCost).toFixed(2),
      });
    }

    const orders = [...groups.values()].map(({ supplier, sched, lines }) => {
      lines.sort((a, b) => a.name.localeCompare(b.name));
      const subtotal = lines.every(l => l.unitCost != null) ? +lines.reduce((s, l) => s + l.lineTotal, 0).toFixed(2) : null;
      const blockers = blockersFor(supplier);
      return {
        supplierId: supplier.id, supplierName: supplier.name, orderMethod: supplier.order_method,
        orderEmail: supplier.order_email, portalUrl: supplier.portal_url, phone: supplier.phone,
        ...sched, lines, subtotal,
        minimum: checkMinimum(supplier, lines),
        blockers, canSend: blockers.length === 0,
      };
    }).sort((a, b) => Number(b.canSend) - Number(a.canSend) || a.supplierName.localeCompare(b.supplierName));

    res.json({ orders, unassigned, mail: mailer.status() });
  } catch (e) { next(e); }
});

// ── Creating and sending orders ──────────────────────────────────────────────

async function senderDetails() {
  const { rows } = await queryAsTenant(`
    SELECT (SELECT name FROM tenants WHERE id = current_setting('app.current_tenant_id')) AS tenant_name,
           (SELECT json_object_agg(key, value) FROM app_settings
             WHERE key IN ('store_name','store_address','purchasing_signature','purchasing_reply_to')) AS settings`);
  const s = rows[0].settings || {};
  const storeName = s.store_name || rows[0].tenant_name || 'KaleMart';
  return {
    storeName,
    address: s.store_address || '',
    signature: s.purchasing_signature || storeName,
    replyTo: s.purchasing_reply_to || null,
  };
}

function orderEmail(po, supplier, lines, sender) {
  const total = lines.every(l => l.unit_cost > 0) ? lines.reduce((s, l) => s + l.qty * Number(l.unit_cost), 0) : null;
  const body = [
    'Bonjour,',
    '',
    `Voici notre commande / Here is our order ${po.po_number}` +
      (po.expected_date ? ` — livraison souhaitée / requested delivery: ${localDate(po.expected_date)}` : ''),
    supplier.account_number ? `Compte / Account: ${supplier.account_number}` : null,
    '',
    ...lines.map(l => `- ${l.qty} × ${l.description}${l.supplier_sku ? ` [${l.supplier_sku}]` : ''}` +
      (l.case_pack > 1 ? ` (caisse de / case of ${l.case_pack})` : '') +
      (Number(l.unit_cost) > 0 ? ` @ ${money(l.unit_cost)}` : '')),
    '',
    total != null ? `Total (avant taxes / before tax): ${money(total)}` : null,
    sender.address ? `Livraison / Delivery: ${sender.address}` : null,
    po.note ? `Note: ${po.note}` : null,
    '',
    'Merci de confirmer / Please confirm.',
    '',
    sender.signature,
  ].filter(l => l !== null).join('\n');
  return { subject: `Commande / Order ${po.po_number} — ${sender.storeName}`, body };
}

async function createPO(client, supplier, lines, note) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext(current_setting('app.current_tenant_id') || ':po'))");
  const { rows: [{ n }] } = await client.query(
    "SELECT COALESCE(MAX(NULLIF(regexp_replace(po_number, '\\D', '', 'g'), '')::int), 0) + 1 AS n FROM purchase_orders");
  const id = newId('po');
  const poNumber = `PO-${String(n).padStart(4, '0')}`;
  const { rows: [po] } = await client.query(`
    INSERT INTO purchase_orders (id, tenant_id, po_number, supplier_id, status, expected_date, note)
    VALUES ($1, current_setting('app.current_tenant_id'), $2, $3, 'draft', $4, $5) RETURNING *`,
    [id, poNumber, supplier.id, schedule(supplier).expectedDate, note || null]);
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

// Send (or queue) one draft order. Email suppliers get the email now; portal and
// phone suppliers are marked "to place" with an upload file ready.
async function dispatch(poId) {
  const { rows: [po] } = await queryAsTenant('SELECT * FROM purchase_orders WHERE id = $1', [poId]);
  if (!po) throw Object.assign(new Error('Order not found'), { status: 404 });
  if (po.status !== 'draft') throw badRequest(`Order is already ${po.status}`);
  const [{ rows: [supplier] }, { rows: lines }] = await Promise.all([
    queryAsTenant('SELECT * FROM suppliers WHERE id = $1', [po.supplier_id]),
    queryAsTenant('SELECT * FROM purchase_order_lines WHERE po_id = $1 ORDER BY id', [poId]),
  ]);
  if (!lines.length) throw badRequest('Order has no lines');
  const blockers = blockersFor(supplier);
  if (blockers.length) throw badRequest(blockers.join('; '));

  if (supplier.order_method === 'email') {
    const sender = await senderDetails();
    const { subject, body } = orderEmail(po, supplier, lines, sender);
    const sent = await mailer.send({ to: supplier.order_email, cc: supplier.order_cc, subject, text: body, replyTo: sender.replyTo });
    const { rows: [updated] } = await queryAsTenant(`
      UPDATE purchase_orders SET status = 'sent', sent_at = NOW(), sent_via = $2, sent_to = $3, message_id = $4
      WHERE id = $1 RETURNING *`, [poId, sent.mode === 'smtp' ? 'email' : 'log', sent.to, sent.messageId]);
    return updated;
  }
  const { rows: [updated] } = await queryAsTenant(
    "UPDATE purchase_orders SET status = 'to_place', sent_via = $2 WHERE id = $1 RETURNING *", [poId, supplier.order_method]);
  return updated;
}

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
          return createPO(client, supplier, o.lines || [], o.note);
        });
        result.poId = po.id; result.poNumber = po.po_number;
        const sent = await dispatch(po.id);
        result.status = sent.status; result.sentVia = sent.sent_via; result.sentTo = sent.sent_to;
        purchaseOrdersTotal.add(1, { supplier: o.supplierId, via: sent.sent_via });
      } catch (err) {
        result.error = err.message;
      }
      results.push(result);
    }
    logEvent('purchase_orders_send_all', {
      count: results.length, failed: results.filter(r => r.error).length, tenantId: req.tenantId,
    });
    res.json({ results, mail: mailer.status() });
  } catch (e) { next(e); }
});

const ORDER_LIST_SQL = `
  SELECT o.id, o.po_number AS "poNumber", o.supplier_id AS "supplierId", s.name AS "supplierName",
         s.order_method AS "orderMethod", s.portal_url AS "portalUrl", s.phone,
         o.status, o.expected_date AS "expectedDate", o.sent_at AS "sentAt", o.sent_via AS "sentVia",
         o.sent_to AS "sentTo", o.received_at AS "receivedAt", o.note, o.created_at AS "createdAt",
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
    const { rows } = await queryAsTenant(
      ORDER_LIST_SQL + (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
      ' GROUP BY o.id, s.id ORDER BY o.created_at DESC LIMIT 200', params);
    res.json(rows);
  } catch (e) { next(e); }
});

async function orderDetail(id) {
  const { rows } = await queryAsTenant(ORDER_LIST_SQL + ' WHERE o.id = $1 GROUP BY o.id, s.id', [id]);
  if (!rows.length) return null;
  const { rows: lines } = await queryAsTenant(`
    SELECT id, product_id AS "productId", supplier_sku AS "supplierSku", description, qty,
           case_pack AS "casePack", unit_cost::float AS "unitCost", received_qty AS "receivedQty", damaged_qty AS "damagedQty"
    FROM purchase_order_lines WHERE po_id = $1 ORDER BY id`, [id]);
  return { ...rows[0], lines };
}

router.get('/orders/:id', async (req, res, next) => {
  try {
    const order = await orderDetail(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json(order);
  } catch (e) { next(e); }
});

router.post('/orders/:id/send', async (req, res, next) => {
  try { res.json(await dispatch(req.params.id)); } catch (e) { next(e); }
});

// For portal/phone orders: user confirms it was placed on the supplier's site
router.post('/orders/:id/placed', async (req, res, next) => {
  try {
    const { rows } = await queryAsTenant(
      "UPDATE purchase_orders SET status = 'sent', sent_at = NOW() WHERE id = $1 AND status = 'to_place' RETURNING id",
      [req.params.id]);
    if (!rows.length) throw badRequest('Only orders waiting to be placed can be marked placed');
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
         (SELECT SUM(GREATEST(COALESCE(l.received_qty,0) - l.damaged_qty, 0) * l.unit_cost)::float
            FROM purchase_order_lines l WHERE l.po_id = i.po_id) AS "receivedValue"
  FROM supplier_invoices i
  JOIN suppliers s ON s.id = i.supplier_id
  LEFT JOIN purchase_orders o ON o.id = i.po_id
`;

function withMatch(inv) {
  let match;
  if (!inv.poId) match = { state: 'no_order', message: 'No order linked' };
  else if (!inv.receivedAt) match = { state: 'not_received', message: 'Delivery not checked yet' };
  else {
    const diff = +(inv.subtotal - (inv.receivedValue || 0)).toFixed(2);
    match = Math.abs(diff) < 0.01
      ? { state: 'ok', message: `Matches what was received (${money(inv.receivedValue)})` }
      : diff > 0
        ? { state: 'over', message: `Billed ${money(diff)} more than received (${money(inv.receivedValue)})`, diff }
        : { state: 'under', message: `Billed ${money(-diff)} less than received (${money(inv.receivedValue)})`, diff };
  }
  return { ...inv, match };
}

router.get('/invoices', async (req, res, next) => {
  try {
    const { rows } = await queryAsTenant(INVOICE_SQL + ' ORDER BY i.due_date NULLS LAST, i.invoice_date DESC LIMIT 300');
    res.json(rows.map(withMatch));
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
    const sender = await senderDetails();
    const text = [
      'Bonjour,', '',
      `Nous avons un problème avec ${claim.poNumber ? `la commande / order ${claim.poNumber}` : 'une livraison / a delivery'} : ${claim.type}.`,
      '', claim.description || '', '',
      claim.amount ? `Montant / Amount: ${money(claim.amount)}` : null,
      '',
      'Merci de nous envoyer une note de crédit ou de livrer les articles manquants. / Please send a credit note or deliver the missing items.',
      '', sender.signature,
    ].filter(l => l !== null).join('\n');
    const sent = await mailer.send({
      to, cc: supplier.order_cc, replyTo: sender.replyTo, text,
      subject: `Réclamation / Claim${claim.poNumber ? ` ${claim.poNumber}` : ''} — ${sender.storeName}`,
    });
    await queryAsTenant("UPDATE supplier_claims SET status = 'sent' WHERE id = $1 AND status = 'open'", [claim.id]);
    res.json({ ok: true, sentVia: sent.mode === 'smtp' ? 'email' : 'log', to: sent.to });
  } catch (e) { next(e); }
});

router.get('/mail-status', (req, res) => res.json(mailer.status()));

module.exports = router;
module.exports.schedule = schedule;
module.exports.checkMinimum = checkMinimum;
