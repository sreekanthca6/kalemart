const router = require('express').Router();
const { randomUUID } = require('crypto');
const { queryAsTenant, transactAsTenant } = require('../db/tenantQuery');

const STAGES        = ['onboarding', 'active', 'on_hold', 'inactive'];
const WAITING_ON    = ['me', 'supplier', 'none'];
const ORDER_METHODS = ['email', 'portal', 'phone', 'none'];

// API field → column. JSON columns are stringified on write.
const FIELDS = {
  name: 'name', category: 'category', stage: 'stage', waitingOn: 'waiting_on', nextStep: 'next_step',
  orderMethod: 'order_method', orderEmail: 'order_email', orderCc: 'order_cc', portalUrl: 'portal_url',
  phone: 'phone', contacts: 'contacts', minOrderAmount: 'min_order_amount', minOrderUnit: 'min_order_unit',
  minOrderNote: 'min_order_note', leadDays: 'lead_days', cutoffTime: 'cutoff_time',
  deliveryWeekdays: 'delivery_weekdays', orderNote: 'order_note', paymentTerms: 'payment_terms',
  acceptsCard: 'accepts_card', accountNumber: 'account_number', gstNumber: 'gst_number',
  qstNumber: 'qst_number', viaSupplierId: 'via_supplier_id', forms: 'forms', notes: 'notes',
  sortOrder: 'sort_order', orderWeekdays: 'order_weekdays', autoSend: 'auto_send',
};
const JSON_COLS = new Set(['contacts', 'forms']);
const COL_TO_FIELD = Object.fromEntries(Object.entries(FIELDS).map(([f, c]) => [c, f]));

const newId = prefix => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

function badRequest(msg) { return Object.assign(new Error(msg), { status: 400 }); }

function toApi(row) {
  const out = { id: row.id };
  for (const [col, val] of Object.entries(row)) {
    if (COL_TO_FIELD[col]) out[COL_TO_FIELD[col]] = val;
  }
  if (out.minOrderAmount != null) out.minOrderAmount = Number(out.minOrderAmount);
  out.createdAt = row.created_at;
  out.updatedAt = row.updated_at;
  return out;
}

// Validate + convert a partial API body into [columns, values]
function toColumns(body) {
  const cols = [], vals = [];
  for (const [field, col] of Object.entries(FIELDS)) {
    if (!(field in body)) continue;
    let v = body[field];
    if (v === '') v = null;
    if (field === 'stage' && !STAGES.includes(v)) throw badRequest(`stage must be one of ${STAGES.join(', ')}`);
    if (field === 'waitingOn' && !WAITING_ON.includes(v)) throw badRequest(`waitingOn must be one of ${WAITING_ON.join(', ')}`);
    if (field === 'orderMethod' && !ORDER_METHODS.includes(v)) throw badRequest(`orderMethod must be one of ${ORDER_METHODS.join(', ')}`);
    if (field === 'name' && !v) throw badRequest('name is required');
    if (field === 'cutoffTime' && v && !/^\d{2}:\d{2}$/.test(v)) throw badRequest('cutoffTime must be HH:MM');
    if ((field === 'deliveryWeekdays' || field === 'orderWeekdays') && v != null) {
      if (!Array.isArray(v) || v.some(d => !Number.isInteger(d) || d < 0 || d > 6)) throw badRequest(`${field} must be 0-6`);
    }
    if (JSON_COLS.has(col)) v = JSON.stringify(v ?? (col === 'contacts' ? [] : {}));
    cols.push(col); vals.push(v);
  }
  return [cols, vals];
}

const LIST_SQL = `
  SELECT s.*,
         (SELECT COUNT(*) FROM product_suppliers ps WHERE ps.supplier_id = s.id)::int AS product_count,
         po.orders, po.open_orders, po.received_count, po.on_time,
         fr.fill_rate, cl.open_claims, cl.open_claim_amount
  FROM suppliers s
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS orders,
           COUNT(*) FILTER (WHERE status IN ('sent','to_place'))::int AS open_orders,
           COUNT(*) FILTER (WHERE received_at IS NOT NULL)::int AS received_count,
           COUNT(*) FILTER (WHERE received_at IS NOT NULL AND expected_date IS NOT NULL
                              AND received_at::date <= expected_date)::int AS on_time
    FROM purchase_orders WHERE supplier_id = s.id AND status NOT IN ('draft','cancelled')
  ) po ON true
  LEFT JOIN LATERAL (
    SELECT SUM(GREATEST(COALESCE(l.received_qty,0) - l.damaged_qty, 0))::float / NULLIF(SUM(l.qty),0) AS fill_rate
    FROM purchase_order_lines l JOIN purchase_orders o ON o.id = l.po_id
    WHERE o.supplier_id = s.id AND o.received_at IS NOT NULL
  ) fr ON true
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS open_claims, COALESCE(SUM(amount),0)::float AS open_claim_amount
    FROM supplier_claims WHERE supplier_id = s.id AND status IN ('open','sent')
  ) cl ON true
`;

function withScore(row) {
  return {
    ...toApi(row),
    productCount: row.product_count,
    score: {
      orders: row.orders || 0,
      openOrders: row.open_orders || 0,
      onTimeRate: row.received_count ? +(row.on_time / row.received_count).toFixed(2) : null,
      fillRate: row.fill_rate == null ? null : +row.fill_rate.toFixed(2),
      openClaims: row.open_claims || 0,
      openClaimAmount: row.open_claim_amount || 0,
    },
  };
}

// ── Directory ────────────────────────────────────────────────────────────────

router.get('/', async (req, res, next) => {
  try {
    const { rows } = await queryAsTenant(LIST_SQL + ' ORDER BY s.sort_order, lower(s.name)');
    res.json(rows.map(withScore));
  } catch (e) { next(e); }
});

router.get('/:id', async (req, res, next) => {
  try {
    const { rows } = await queryAsTenant(LIST_SQL + ' WHERE s.id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Supplier not found' });
    const [{ rows: log }, { rows: products }, { rows: orders }] = await Promise.all([
      queryAsTenant('SELECT id, text, created_at AS "createdAt" FROM supplier_log WHERE supplier_id = $1 ORDER BY created_at DESC LIMIT 100', [req.params.id]),
      queryAsTenant(`
        SELECT ps.product_id AS "productId", p.name, p.sku, p.category, ps.supplier_sku AS "supplierSku",
               ps.case_pack AS "casePack", ps.case_cost::float AS "caseCost", ps.is_primary AS "isPrimary"
        FROM product_suppliers ps JOIN products p ON p.id = ps.product_id
        WHERE ps.supplier_id = $1 ORDER BY p.name`, [req.params.id]),
      queryAsTenant(`
        SELECT o.id, o.po_number AS "poNumber", o.status, o.expected_date AS "expectedDate",
               o.sent_at AS "sentAt", o.received_at AS "receivedAt",
               COALESCE(SUM(l.qty * l.unit_cost),0)::float AS total
        FROM purchase_orders o LEFT JOIN purchase_order_lines l ON l.po_id = o.id
        WHERE o.supplier_id = $1 GROUP BY o.id ORDER BY o.created_at DESC LIMIT 20`, [req.params.id]),
    ]);
    res.json({ ...withScore(rows[0]), log, products, orders });
  } catch (e) { next(e); }
});

router.post('/', async (req, res, next) => {
  try {
    const [cols, vals] = toColumns({ stage: 'onboarding', waitingOn: 'me', orderMethod: 'email', ...req.body });
    if (!cols.includes('name')) throw badRequest('name is required');
    const id = newId('sup');
    const { rows } = await queryAsTenant(
      `INSERT INTO suppliers (id, tenant_id, ${cols.join(', ')})
       VALUES ($1, current_setting('app.current_tenant_id'), ${cols.map((_, i) => `$${i + 2}`).join(', ')})
       RETURNING *`, [id, ...vals]);
    res.status(201).json(toApi(rows[0]));
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'A supplier with this name already exists' });
    next(e);
  }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const [cols, vals] = toColumns(req.body);
    if (!cols.length) throw badRequest('Nothing to update');
    const updated = await transactAsTenant(async client => {
      const { rows: before } = await client.query('SELECT stage, waiting_on FROM suppliers WHERE id = $1', [req.params.id]);
      if (!before.length) return null;
      const { rows } = await client.query(
        `UPDATE suppliers SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = NOW()
         WHERE id = $1 RETURNING *`, [req.params.id, ...vals]);
      const changes = [];
      if (rows[0].stage !== before[0].stage) changes.push(`Stage: ${before[0].stage} → ${rows[0].stage}`);
      if (rows[0].waiting_on !== before[0].waiting_on) changes.push(`Waiting on: ${before[0].waiting_on} → ${rows[0].waiting_on}`);
      if (changes.length) {
        await client.query(
          `INSERT INTO supplier_log (tenant_id, supplier_id, text) VALUES (current_setting('app.current_tenant_id'), $1, $2)`,
          [req.params.id, changes.join(' · ')]);
      }
      return rows[0];
    });
    if (!updated) return res.status(404).json({ error: 'Supplier not found' });
    res.json(toApi(updated));
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'A supplier with this name already exists' });
    next(e);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const { rows } = await queryAsTenant('SELECT COUNT(*)::int AS n FROM purchase_orders WHERE supplier_id = $1', [req.params.id]);
    if (rows[0].n > 0) return res.status(409).json({ error: 'Supplier has orders; set it to inactive instead' });
    await queryAsTenant('DELETE FROM suppliers WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/:id/log', async (req, res, next) => {
  try {
    const text = String(req.body.text || '').trim();
    if (!text) throw badRequest('text is required');
    const { rows } = await queryAsTenant(
      `INSERT INTO supplier_log (tenant_id, supplier_id, text) VALUES (current_setting('app.current_tenant_id'), $1, $2)
       RETURNING id, text, created_at AS "createdAt"`, [req.params.id, text]);
    res.status(201).json(rows[0]);
  } catch (e) { next(e); }
});

// ── Bulk import (upsert by name) ─────────────────────────────────────────────
// Body: { suppliers: [{ name, ...fields, via?: "<distributor name>", log?: [{date, text}] }] }

router.post('/import', async (req, res, next) => {
  try {
    const list = req.body.suppliers;
    if (!Array.isArray(list) || !list.length) throw badRequest('suppliers array required');
    const result = await transactAsTenant(async client => {
      let created = 0, updated = 0;
      const idsByName = new Map();
      for (const s of list) {
        const { via, log, ...fields } = s;
        const [cols, vals] = toColumns(fields);
        if (!cols.includes('name')) throw badRequest('every supplier needs a name');
        const { rows: existing } = await client.query('SELECT id FROM suppliers WHERE lower(name) = lower($1)', [fields.name]);
        let id;
        if (existing.length) {
          id = existing[0].id;
          await client.query(
            `UPDATE suppliers SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = NOW() WHERE id = $1`,
            [id, ...vals]);
          updated++;
        } else {
          id = newId('sup');
          await client.query(
            `INSERT INTO suppliers (id, tenant_id, ${cols.join(', ')})
             VALUES ($1, current_setting('app.current_tenant_id'), ${cols.map((_, i) => `$${i + 2}`).join(', ')})`,
            [id, ...vals]);
          created++;
          for (const entry of log || []) {
            await client.query(
              `INSERT INTO supplier_log (tenant_id, supplier_id, text, created_at)
               VALUES (current_setting('app.current_tenant_id'), $1, $2, COALESCE($3::timestamptz, NOW()))`,
              [id, entry.text, entry.date || null]);
          }
        }
        idsByName.set(fields.name.toLowerCase(), id);
      }
      // Second pass: link brands to the distributor they are bought through
      for (const s of list) {
        if (!s.via) continue;
        const viaId = idsByName.get(s.via.toLowerCase())
          || (await client.query('SELECT id FROM suppliers WHERE lower(name) = lower($1)', [s.via])).rows[0]?.id;
        if (viaId) await client.query('UPDATE suppliers SET via_supplier_id = $2 WHERE id = $1', [idsByName.get(s.name.toLowerCase()), viaId]);
      }
      return { created, updated };
    });
    res.json(result);
  } catch (e) { next(e); }
});

// ── Supplier–item catalog ────────────────────────────────────────────────────

async function linkProduct(client, supplierId, productId, { supplierSku, casePack, caseCost, isPrimary = true }) {
  const pack = parseInt(casePack, 10) || 1;
  if (pack < 1) throw badRequest('casePack must be at least 1');
  if (isPrimary) {
    await client.query('UPDATE product_suppliers SET is_primary = false WHERE product_id = $1 AND supplier_id <> $2', [productId, supplierId]);
  }
  await client.query(`
    INSERT INTO product_suppliers (tenant_id, product_id, supplier_id, supplier_sku, case_pack, case_cost, is_primary)
    VALUES (current_setting('app.current_tenant_id'), $1, $2, $3, $4, $5, $6)
    ON CONFLICT (product_id, supplier_id) DO UPDATE
      SET supplier_sku = EXCLUDED.supplier_sku, case_pack = EXCLUDED.case_pack,
          case_cost = EXCLUDED.case_cost, is_primary = EXCLUDED.is_primary, updated_at = NOW()`,
    [productId, supplierId, supplierSku || null, pack, caseCost === '' || caseCost == null ? null : Number(caseCost), !!isPrimary]);
}

router.put('/:id/products/:productId', async (req, res, next) => {
  try {
    await transactAsTenant(client => linkProduct(client, req.params.id, req.params.productId, req.body));
    res.json({ ok: true });
  } catch (e) {
    if (e.code === '23503') return res.status(404).json({ error: 'Product or supplier not found' });
    next(e);
  }
});

router.delete('/:id/products/:productId', async (req, res, next) => {
  try {
    await queryAsTenant('DELETE FROM product_suppliers WHERE supplier_id = $1 AND product_id = $2', [req.params.id, req.params.productId]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// CSV price list: header row with sku, supplier_sku, case_pack, case_cost (our SKU links the product)
router.post('/:id/products/import', async (req, res, next) => {
  try {
    const lines = String(req.body.csv || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) throw badRequest('CSV needs a header row and at least one item');
    const header = lines[0].toLowerCase().split(',').map(h => h.trim());
    const col = name => header.indexOf(name);
    if (col('sku') < 0) throw badRequest('CSV needs a "sku" column (your product SKU)');
    const result = await transactAsTenant(async client => {
      const linked = [], missing = [];
      for (const line of lines.slice(1)) {
        const cells = line.split(',').map(c => c.trim());
        const sku = cells[col('sku')];
        const { rows } = await client.query('SELECT id FROM products WHERE sku = $1', [sku]);
        if (!rows.length) { missing.push(sku); continue; }
        await linkProduct(client, req.params.id, rows[0].id, {
          supplierSku: col('supplier_sku') >= 0 ? cells[col('supplier_sku')] : null,
          casePack: col('case_pack') >= 0 ? cells[col('case_pack')] : 1,
          caseCost: col('case_cost') >= 0 ? cells[col('case_cost')] : null,
        });
        linked.push(sku);
      }
      return { linked: linked.length, missing };
    });
    res.json(result);
  } catch (e) { next(e); }
});

module.exports = router;
