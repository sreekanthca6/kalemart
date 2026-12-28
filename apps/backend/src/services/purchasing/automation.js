// Purchasing automation: prepares each supplier's order on its order day, emails the
// owner one "Approve all" link, cancels drafts not approved by the cut-off, follows up
// on unconfirmed orders and reads supplier replies/invoices from the store mailbox.
const crypto = require('crypto');
const pool = require('../../db/pool');
const { runWithTenant, queryAsTenant, transactAsTenant } = require('../../db/tenantQuery');
const mailer = require('../mailer');
const { logEvent } = require('../../observability/log');
const { buildPlan } = require('./plan');
const { companyProfile, createPO, dispatch, sendFollowUp, newId, money } = require('./orders');
const { storeNow, storeTime, minutesOf, localDate, businessDaysSince, isoDate } = require('./schedule');
const mailbox = require('./mailbox');

const APP_URL = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
const TICK_MS = 5 * 60 * 1000;
const LOCK_KEY = 7438291651; // one scheduler at a time across backend replicas

// ── Invoice matching (shared with the Invoices tab) ──────────────────────────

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

// Value of good goods received on an order, or null if not received yet
async function receivedValue(poId) {
  const { rows: [r] } = await queryAsTenant(`
    SELECT o.received_at, SUM(GREATEST(COALESCE(l.received_qty,0) - l.damaged_qty, 0) * l.unit_cost)::float AS value
    FROM purchase_orders o LEFT JOIN purchase_order_lines l ON l.po_id = o.id WHERE o.id = $1 GROUP BY o.id`, [poId]);
  return r?.received_at ? r.value || 0 : null;
}

// Mark emailed invoices "matched" automatically when they equal what was received
async function rematchInvoices(poId) {
  const value = await receivedValue(poId);
  if (value == null) return;
  await queryAsTenant(`
    UPDATE supplier_invoices SET status = 'matched'
    WHERE po_id = $1 AND status = 'to_check' AND source = 'email' AND ABS(subtotal - $2) < 0.01`, [poId, value]);
}

// ── Drafts and approvals ─────────────────────────────────────────────────────

async function sendDrafts(poIds) {
  const { rows } = await queryAsTenant(
    `SELECT o.id, o.po_number, s.name FROM purchase_orders o JOIN suppliers s ON s.id = o.supplier_id
     WHERE o.status = 'draft' ${poIds ? 'AND o.id = ANY($1)' : ''} ORDER BY o.created_at`, poIds ? [poIds] : []);
  const results = [];
  for (const d of rows) {
    const r = { poId: d.id, poNumber: d.po_number, supplierName: d.name };
    try {
      const sent = await dispatch(d.id);
      Object.assign(r, { status: sent.status, sentVia: sent.sent_via, sentTo: sent.sent_to });
    } catch (err) { r.error = err.message; }
    results.push(r);
  }
  return results;
}

const hashToken = t => crypto.createHash('sha256').update(t).digest('hex');

async function createApproval(poIds, expiresAt) {
  const token = crypto.randomBytes(32).toString('base64url');
  await queryAsTenant(`
    INSERT INTO approval_requests (id, tenant_id, token_hash, po_ids, expires_at)
    VALUES ($1, current_setting('app.current_tenant_id'), $2, $3, $4)`,
    [newId('apr'), hashToken(token), poIds, expiresAt]);
  return `${APP_URL}/approve?t=${token}`;
}

// Public (no login): the link itself is the credential — random, single-use, expiring
async function findApproval(token) {
  const { rows: [a] } = await pool.query('SELECT * FROM approval_requests WHERE token_hash = $1', [hashToken(String(token || ''))]);
  if (!a) throw Object.assign(new Error('This approval link is not valid.'), { status: 404 });
  return a;
}

async function describeApproval(token) {
  const a = await findApproval(token);
  return runWithTenant(a.tenant_id, async () => {
    const { rows } = await queryAsTenant(`
      SELECT o.id, o.po_number AS "poNumber", s.name AS "supplierName", o.status, o.expected_date AS "expectedDate",
             s.order_method AS "orderMethod", COALESCE(SUM(l.qty * l.unit_cost),0)::float AS total, COUNT(l.id)::int AS lines
      FROM purchase_orders o JOIN suppliers s ON s.id = o.supplier_id LEFT JOIN purchase_order_lines l ON l.po_id = o.id
      WHERE o.id = ANY($1) GROUP BY o.id, s.id ORDER BY s.name`, [a.po_ids]);
    const company = await companyProfile();
    return {
      storeName: company.storeName,
      expiresAt: a.expires_at, usedAt: a.used_at, expired: a.expires_at < new Date(),
      orders: rows.map(r => ({ ...r, expectedDate: r.expectedDate && localDate(r.expectedDate) })),
    };
  });
}

async function approve(token) {
  const a = await findApproval(token);
  if (a.used_at) throw Object.assign(new Error('These orders were already approved.'), { status: 409 });
  if (a.expires_at < new Date()) throw Object.assign(new Error('This link expired at the cut-off. Open the app to order.'), { status: 410 });
  // Claim the link first so a double tap can't send twice
  const { rowCount } = await pool.query('UPDATE approval_requests SET used_at = NOW() WHERE id = $1 AND used_at IS NULL', [a.id]);
  if (!rowCount) throw Object.assign(new Error('These orders were already approved.'), { status: 409 });
  return runWithTenant(a.tenant_id, async () => {
    const results = await sendDrafts(a.po_ids);
    logEvent('purchasing_approval_used', { tenantId: a.tenant_id, sent: results.filter(r => !r.error).length });
    return { results };
  });
}

// Prepare today's orders for suppliers whose order day is today
async function draftToday({ force } = {}) {
  const company = await companyProfile();
  const now = new Date();
  const { date: today, minutes } = storeNow(now);
  if (!force && (!company.autoDraft || minutes < minutesOf(company.draftTime))) return null;

  const weekday = today.getUTCDay();
  const { rows: due } = await queryAsTenant(`
    SELECT s.* FROM suppliers s
    WHERE s.stage = 'active' AND $1 = ANY(s.order_weekdays)
      AND NOT EXISTS (SELECT 1 FROM purchase_orders o WHERE o.supplier_id = s.id AND o.auto_drafted AND o.created_at >= $2)`,
    [weekday, storeTime(today, '00:00')]);
  if (!due.length) return null;

  const plan = await buildPlan(now);
  const drafted = [], autoSent = [], skipped = [];
  for (const supplier of due) {
    const suggestion = plan.orders.find(o => o.supplierId === supplier.id);
    if (!suggestion?.lines.length) { skipped.push({ name: supplier.name, reason: 'nothing needed' }); continue; }
    if (suggestion.blockers.length) { skipped.push({ name: supplier.name, reason: suggestion.blockers.join('; ') }); continue; }
    if (suggestion.pastCutoff) { skipped.push({ name: supplier.name, reason: `cut-off ${supplier.cutoff_time} already passed` }); continue; }
    if (!suggestion.minimum.ok) { skipped.push({ name: supplier.name, reason: suggestion.minimum.message }); continue; }

    // Good until the supplier's cut-off (end of day if none), and never less than 2 hours to approve
    const expiresAt = new Date(Math.max(storeTime(today, supplier.cutoff_time || '23:59').getTime(), now.getTime() + 2 * 3600 * 1000));
    const po = await transactAsTenant(client => createPO(client, supplier, suggestion.lines.map(l => ({
      productId: l.productId, description: l.name, supplierSku: l.supplierSku, qty: l.qty, casePack: l.casePack, unitCost: l.unitCost,
    })), { autoDrafted: true, expiresAt }));
    const entry = { poId: po.id, poNumber: po.po_number, name: supplier.name, total: suggestion.subtotal, cutoff: supplier.cutoff_time, method: supplier.order_method };
    if (supplier.auto_send) {
      try { await dispatch(po.id); autoSent.push(entry); } catch (err) { skipped.push({ name: supplier.name, reason: err.message }); }
    } else {
      drafted.push({ ...entry, expiresAt });
    }
  }

  let approvalUrl = null;
  if (drafted.length) {
    const firstExpiry = new Date(Math.min(...drafted.map(d => d.expiresAt.getTime())));
    approvalUrl = await createApproval(drafted.map(d => d.poId), firstExpiry);
  }
  if (drafted.length || autoSent.length) await sendSummary(company, { drafted, autoSent, skipped, approvalUrl, today });
  logEvent('purchasing_drafts_prepared', { drafted: drafted.length, autoSent: autoSent.length, skipped: skipped.length });
  return { drafted, autoSent, skipped, approvalUrl };
}

async function sendSummary(company, { drafted, autoSent, skipped, approvalUrl, today }) {
  const to = company.notifyEmail || (await mailer.status()).from;
  if (!to) return;
  const total = drafted.reduce((s, d) => s + (d.total || 0), 0);
  const lines = [
    `Good morning — ${drafted.length} order${drafted.length === 1 ? '' : 's'} ready${total ? ` (${money(total)} before tax)` : ''}.`,
    '',
    ...drafted.map(d => `• ${d.name} — ${d.total != null ? money(d.total) : 'cost unknown'}${d.cutoff ? ` · cut-off ${d.cutoff}` : ''}${d.method !== 'email' ? ` · ${d.method}: you finish it on their site` : ''}`),
    '',
    approvalUrl ? `Approve all and send: ${approvalUrl}` : null,
    approvalUrl ? 'Not approved orders are cancelled at their cut-off. To change quantities, open Purchasing → Orders in the app.' : null,
    autoSent.length ? `\nSent automatically: ${autoSent.map(d => `${d.name} (${d.poNumber})`).join(', ')}` : null,
    skipped.length ? `\nNot ordered today:\n${skipped.map(s => `• ${s.name}: ${s.reason}`).join('\n')}` : null,
  ].filter(l => l !== null);
  await mailer.send({
    to, text: lines.join('\n'),
    subject: `${company.storeName}: ${drafted.length} order${drafted.length === 1 ? '' : 's'} ready to approve — ${isoDate(today)}`,
  });
}

async function expireDrafts() {
  const { rows } = await queryAsTenant(`
    UPDATE purchase_orders SET status = 'cancelled',
           note = CONCAT_WS(' · ', NULLIF(note, ''), 'Not approved before the cut-off')
    WHERE status = 'draft' AND auto_drafted AND draft_expires_at < NOW() RETURNING po_number`);
  return rows.map(r => r.po_number);
}

// One reminder after a business day without a reply; flag the order a day after that
async function followUps() {
  const alerts = [];
  const { rows } = await queryAsTenant(`
    SELECT o.id, o.po_number, o.sent_at, o.followup_sent_at, s.name
    FROM purchase_orders o JOIN suppliers s ON s.id = o.supplier_id
    WHERE o.status = 'sent' AND o.sent_via = 'email' AND o.confirmation = 'pending'`);
  for (const o of rows) {
    if (!o.followup_sent_at && businessDaysSince(o.sent_at) >= 1) {
      await sendFollowUp(o.id);
      await queryAsTenant(`INSERT INTO supplier_log (tenant_id, supplier_id, text)
        SELECT current_setting('app.current_tenant_id'), supplier_id, $2 FROM purchase_orders WHERE id = $1`,
        [o.id, `No reply to ${o.po_number} after 1 business day — reminder sent`]);
    } else if (o.followup_sent_at && businessDaysSince(o.followup_sent_at) >= 1) {
      await queryAsTenant(`UPDATE purchase_orders SET confirmation = 'needs_attention',
        confirmation_note = 'No reply, even after a reminder — call the supplier' WHERE id = $1`, [o.id]);
      alerts.push(`${o.name} (${o.po_number}): no reply, even after a reminder — call them.`);
    }
  }
  return alerts;
}

async function sendAlerts(alerts) {
  if (!alerts.length) return;
  const company = await companyProfile();
  const to = company.notifyEmail || (await mailer.status()).from;
  if (!to) return;
  await mailer.send({
    to, subject: `${company.storeName}: ${alerts.length} supplier order${alerts.length === 1 ? ' needs' : 's need'} you`,
    text: [...alerts.map(a => `• ${a}`), '', `Open the app: ${APP_URL}/purchasing?tab=orders`].join('\n'),
  });
}

// ── Scheduler ────────────────────────────────────────────────────────────────

async function runForTenant(tenantId, { forceDraft = false } = {}) {
  return runWithTenant(tenantId, async () => {
    const out = { expired: await expireDrafts() };
    out.drafts = await draftToday({ force: forceDraft });
    const live = (await mailer.status()).mode === 'gmail';
    if (live) {
      const mail = await mailbox.sync();
      out.mailbox = mail.counts;
      const alerts = [...mail.alerts, ...await followUps()];
      await sendAlerts(alerts);
      out.alerts = alerts;
    } else {
      out.mailbox = 'not connected';
    }
    return out;
  });
}

async function tick() {
  const client = await pool.connect();
  let locked = false;
  try {
    ({ rows: [{ locked }] } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_KEY]));
    if (!locked) return;
    const { rows } = await client.query(`
      SELECT DISTINCT tenant_id FROM (
        SELECT tenant_id FROM app_settings WHERE key = 'purchasing_auto_draft' AND value = 'on'
        UNION SELECT tenant_id FROM purchase_orders WHERE status = 'draft' AND auto_drafted
        UNION SELECT tenant_id FROM mail_accounts WHERE status = 'connected'
      ) t`);
    for (const { tenant_id: tenantId } of rows) {
      try {
        await runForTenant(tenantId);
      } catch (err) {
        logEvent('purchasing_automation_error', { tenantId, error: err.message });
      }
    }
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    client.release();
  }
}

function startScheduler() {
  if (process.env.PURCHASING_SCHEDULER === 'off') return;
  const run = () => tick().catch(err => logEvent('purchasing_scheduler_error', { error: err.message }));
  setTimeout(run, 30 * 1000); // let the server finish starting
  setInterval(run, TICK_MS).unref();
  logEvent('purchasing_scheduler_started', { everyMinutes: TICK_MS / 60000 });
}

module.exports = {
  withMatch, rematchInvoices, sendDrafts, describeApproval, approve, runForTenant, startScheduler,
  // exported for tests
  draftToday, expireDrafts, followUps, receivedValue,
};
