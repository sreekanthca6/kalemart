// What to order: compares stock with sales speed and each supplier's lead time,
// then groups the shortfall into one draft order per supplier.
const { queryAsTenant } = require('../../db/tenantQuery');
const inventorySvc = require('../inventoryService');
const { schedule, DEFAULT_LEAD } = require('./schedule');

const REVIEW_DAYS = 7; // stock to cover beyond the delivery (order about once a week)
const money = n => `$${Number(n || 0).toFixed(2)}`;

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

async function velocity() {
  const { rows } = await queryAsTenant(`
    SELECT oi.inventory_id AS id, COALESCE(SUM(oi.quantity), 0)::int AS sold
    FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE o.created_at >= NOW() - INTERVAL '14 days' AND o.status = 'completed'
    GROUP BY oi.inventory_id`);
  return Object.fromEntries(rows.map(r => [r.id, r.sold]));
}

// Returns { orders: per-supplier suggestions, unassigned: low items with no supplier,
//           stock: every product with its status (for the Restock page) }
async function buildPlan(now = new Date()) {
  const [inventory, vel, { rows: links }, { rows: suppliers }, { rows: open }] = await Promise.all([
    inventorySvc.list(),
    velocity(),
    queryAsTenant('SELECT * FROM product_suppliers WHERE is_primary = true'),
    queryAsTenant('SELECT * FROM suppliers'),
    // Cases already on order (not yet received) so we don't order twice
    queryAsTenant(`
      SELECT l.product_id, SUM(l.qty * l.case_pack)::int AS units
      FROM purchase_order_lines l JOIN purchase_orders o ON o.id = l.po_id
      WHERE o.status IN ('draft','sent','to_place') AND l.product_id IS NOT NULL
      GROUP BY l.product_id`),
  ]);
  const linkByProduct = Object.fromEntries(links.map(l => [l.product_id, l]));
  const supplierById = Object.fromEntries(suppliers.map(s => [s.id, s]));
  const onOrder = Object.fromEntries(open.map(r => [r.product_id, r.units]));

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

  const groups = new Map(), unassigned = [], stock = [];
  for (const [productId, item] of byProduct) {
    const link = linkByProduct[productId];
    const supplier = link && supplierById[link.supplier_id];
    const sched = supplier ? schedule(supplier, now) : { leadDays: DEFAULT_LEAD };
    const daily = item.sold14d / 14;
    const incoming = onOrder[productId] || 0;
    const stockAtDelivery = item.stock + incoming - daily * sched.leadDays;
    const daysLeft = daily > 0 ? +(item.stock / daily).toFixed(1) : null;
    const status = item.stock === 0 || (daysLeft != null && daysLeft < sched.leadDays) ? 'critical'
      : stockAtDelivery < item.minQuantity ? 'order' : 'ok';

    const row = {
      productId, name: item.product.name, sku: item.product.sku, category: item.product.category,
      stock: item.stock, minQuantity: item.minQuantity, dailyRate: +daily.toFixed(2), daysLeft, onOrder: incoming,
      supplierId: supplier?.id || null, supplierName: supplier?.name || null,
      expectedDate: sched.expectedDate || null, status,
    };
    stock.push(row);
    if (stockAtDelivery >= item.minQuantity && (item.stock > 0 || incoming > 0)) continue;

    // Order up to: safety stock + demand until the delivery after next, minus what's already coming
    const target = Math.ceil(daily * (sched.leadDays + REVIEW_DAYS)) + item.minQuantity;
    const units = Math.max(target - item.stock - incoming, item.minQuantity || 1);
    if (!supplier) { unassigned.push({ ...row, unitsNeeded: units }); continue; }

    const casePack = link.case_pack || 1;
    const qty = Math.ceil(units / casePack);
    const unitCost = link.case_cost == null ? null : Number(link.case_cost);
    if (!groups.has(supplier.id)) groups.set(supplier.id, { supplier, sched, lines: [] });
    groups.get(supplier.id).lines.push({
      ...row, unitsNeeded: units, supplierSku: link.supplier_sku, casePack, qty, unitCost,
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

  const rank = { critical: 0, order: 1, ok: 2 };
  stock.sort((a, b) => rank[a.status] - rank[b.status] || (a.daysLeft ?? 1e9) - (b.daysLeft ?? 1e9) || a.name.localeCompare(b.name));
  return { orders, unassigned, stock };
}

module.exports = { buildPlan, checkMinimum, blockersFor };
