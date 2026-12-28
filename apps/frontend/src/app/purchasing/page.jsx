'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { apiJson, authFetch } from '../../lib/api';
import {
  CAD, fmtDate, ORDER_STATUS, Pill, PageHeader, Button, Field, Input, Select, TextArea,
  SectionTitle, Drawer, Notice, th, td,
} from '../../components/SupplierUI';

const TABS = [
  { key: 'plan', label: 'Order now' },
  { key: 'orders', label: 'Orders' },
  { key: 'invoices', label: 'Invoices' },
  { key: 'claims', label: 'Claims' },
  { key: 'inbox', label: 'Inbox' },
  { key: 'settings', label: 'Settings' },
];

const METHOD_LABEL = { email: 'Email', portal: 'Portal', phone: 'Phone', none: '—' };

const CONFIRMATION = {
  pending:         { label: 'Waiting for reply', color: 'var(--text-2)', bg: 'var(--surface-3)' },
  confirmed:       { label: 'Confirmed',         color: 'var(--brand)',  bg: 'var(--brand-dim)' },
  needs_attention: { label: 'Needs you',         color: 'var(--red)',    bg: 'var(--red-dim)' },
};

async function download(url, filename) {
  const r = await authFetch(url);
  if (!r.ok) return;
  const href = URL.createObjectURL(await r.blob());
  Object.assign(document.createElement('a'), { href, download: filename }).click();
  URL.revokeObjectURL(href);
}

export default function PurchasingPage() {
  const [tab, setTab] = useState('plan');
  const [orderId, setOrderId] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const bump = () => setRefresh(n => n + 1);

  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (TABS.some(x => x.key === t)) setTab(t);
  }, []);

  return (
    <div>
      <PageHeader kicker="Procure to pay" title="Purchasing"
        subtitle="Restock every supplier in one click, check deliveries, match invoices, chase credits" />
      <div style={{ display: 'flex', gap: 4, borderBottom: '1px solid var(--border)', marginBottom: 20, overflowX: 'auto' }}>
        {TABS.map(t => (
          <button key={t.key} onClick={() => setTab(t.key)}
            style={{ padding: '10px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer', background: 'none', border: 'none', whiteSpace: 'nowrap',
              color: tab === t.key ? 'var(--text)' : 'var(--text-3)', borderBottom: `2px solid ${tab === t.key ? 'var(--brand)' : 'transparent'}` }}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'plan' && <PlanTab refresh={refresh} onSent={bump} onOpenOrder={setOrderId} />}
      {tab === 'orders' && <OrdersTab key={refresh} onOpen={setOrderId} />}
      {tab === 'invoices' && <InvoicesTab key={refresh} />}
      {tab === 'claims' && <ClaimsTab key={refresh} />}
      {tab === 'inbox' && <InboxTab key={refresh} onOpenOrder={setOrderId} />}
      {tab === 'settings' && <SettingsTab />}
      {orderId && <OrderDrawer id={orderId} onClose={() => setOrderId(null)} onChanged={bump} />}
    </div>
  );
}

// ── Order now: morning drafts + restock plan grouped by supplier ─────────────

function MailBanner({ mail }) {
  if (!mail) return null;
  if (mail.mode === 'gmail') {
    return <Notice tone="ok">Order emails go out from <b>{mail.from}</b>{mail.redirectTo && <> (test mode: all mail redirected to {mail.redirectTo})</>}.</Notice>;
  }
  return (
    <Notice tone="warn">
      {mail.reason || 'Email sending is not connected'}. Orders are created and recorded, but <b>not emailed</b> to suppliers.
    </Notice>
  );
}

function DraftsPanel({ refresh, onOpenOrder, onChanged }) {
  const [drafts, setDrafts] = useState(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);
  const load = () => apiJson('/api/purchasing/orders?status=draft').then(setDrafts).catch(() => setDrafts([]));
  useEffect(() => { load(); }, [refresh]);

  const prepare = async () => {
    setBusy('prepare');
    try {
      const r = await apiJson('/api/purchasing/automation/run', { method: 'POST', body: { draft: true } });
      const d = r.drafts;
      setMsg(!d ? { tone: 'info', text: 'No supplier has today as an order day, or today’s orders were already prepared. Set order days on the Suppliers page.' }
        : { tone: 'ok', text: `Prepared ${d.drafted.length}, sent automatically ${d.autoSent.length}${d.skipped.length ? `, skipped ${d.skipped.length} (${d.skipped.map(s => `${s.name}: ${s.reason}`).join('; ')})` : ''}.` });
      await load(); onChanged();
    } catch (e) { setMsg({ tone: 'error', text: e.message }); }
    setBusy('');
  };
  const sendAll = async () => {
    setBusy('send');
    try {
      const r = await apiJson('/api/purchasing/drafts/send', { method: 'POST', body: {} });
      const failed = r.results.filter(x => x.error);
      setMsg({ tone: failed.length ? 'warn' : 'ok', text: `Sent ${r.results.length - failed.length} of ${r.results.length}.${failed.length ? ` Problems: ${failed.map(f => `${f.supplierName}: ${f.error}`).join('; ')}` : ''}` });
      await load(); onChanged();
    } catch (e) { setMsg({ tone: 'error', text: e.message }); }
    setBusy('');
  };

  const total = (drafts || []).reduce((s, d) => s + d.total, 0);
  return (
    <div className="card" style={{ padding: 18 }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 220 }}>
          <p style={{ fontWeight: 600, fontSize: 15 }}>
            {drafts?.length ? `${drafts.length} prepared order${drafts.length === 1 ? '' : 's'} waiting · ${CAD(total)}` : 'No prepared orders waiting'}
          </p>
          <p style={{ fontSize: 12, color: 'var(--text-2)', marginTop: 2 }}>
            Each morning the app prepares orders for suppliers whose order day it is. Unapproved drafts are cancelled at their cut-off.
          </p>
        </div>
        <Button disabled={!!busy} onClick={prepare}>{busy === 'prepare' ? 'Preparing…' : 'Prepare today’s orders now'}</Button>
        <Button primary disabled={!!busy || !drafts?.length} onClick={sendAll}>{busy === 'send' ? 'Sending…' : 'Send all drafts'}</Button>
      </div>
      {drafts?.length > 0 && (
        <div style={{ marginTop: 12 }}>
          {drafts.map(d => (
            <div key={d.id} onClick={() => onOpenOrder(d.id)} style={{ display: 'flex', gap: 10, padding: '8px 0', borderTop: '1px solid var(--border)', fontSize: 13, cursor: 'pointer' }}>
              <b style={{ fontFamily: 'var(--font-mono)' }}>{d.poNumber}</b>
              <span style={{ flex: 1 }}>{d.supplierName}</span>
              {d.draftExpiresAt && <span style={{ color: 'var(--text-3)' }}>until {new Date(d.draftExpiresAt).toLocaleTimeString('en-CA', { hour: '2-digit', minute: '2-digit' })}</span>}
              <span style={{ fontFamily: 'var(--font-mono)' }}>{CAD(d.total)}</span>
            </div>
          ))}
        </div>
      )}
      {msg && <div style={{ marginTop: 10 }}><Notice tone={msg.tone}>{msg.text}</Notice></div>}
    </div>
  );
}

function PlanTab({ refresh, onSent, onOpenOrder }) {
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState('');
  const [qty, setQty] = useState({});           // `${supplierId}:${productId}` → cases
  const [include, setInclude] = useState({});   // supplierId → bool
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [results, setResults] = useState(null);

  const load = async () => {
    try {
      const p = await apiJson('/api/purchasing/plan');
      setPlan(p);
      setQty(Object.fromEntries(p.orders.flatMap(o => o.lines.map(l => [`${o.supplierId}:${l.productId}`, l.qty]))));
      setInclude(Object.fromEntries(p.orders.map(o => [o.supplierId, o.canSend && o.minimum.ok])));
    } catch (e) { setError(e.message); }
  };
  useEffect(() => { if (!results) load(); }, [refresh]);

  if (error) return <Notice tone="error">{error}</Notice>;
  if (!plan) return <p style={{ color: 'var(--text-3)', fontSize: 12 }}>Working out what to order…</p>;

  const linesFor = o => o.lines.map(l => ({ ...l, qty: qty[`${o.supplierId}:${l.productId}`] ?? l.qty })).filter(l => l.qty > 0);
  const totalFor = o => linesFor(o).every(l => l.unitCost != null) ? linesFor(o).reduce((s, l) => s + l.qty * l.unitCost, 0) : null;
  const selected = plan.orders.filter(o => o.canSend && include[o.supplierId] && linesFor(o).length);
  const byMethod = m => selected.filter(o => o.orderMethod === m).length;

  const sendAll = async () => {
    setSending(true);
    try {
      const r = await apiJson('/api/purchasing/send-all', {
        method: 'POST',
        body: {
          orders: selected.map(o => ({
            supplierId: o.supplierId,
            lines: linesFor(o).map(l => ({ productId: l.productId, description: l.name, supplierSku: l.supplierSku, qty: l.qty, casePack: l.casePack, unitCost: l.unitCost })),
          })),
        },
      });
      setResults(r); setConfirming(false); onSent();
    } catch (e) { setError(e.message); }
    setSending(false);
  };

  if (results) return <SendResults results={results} onOpenOrder={onOpenOrder} onDone={() => { setResults(null); load(); }} />;

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <MailBanner mail={plan.mail} />
      <DraftsPanel refresh={refresh} onOpenOrder={onOpenOrder} onChanged={load} />

      <div className="card" style={{ padding: 18, display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 220 }}>
          <p style={{ fontWeight: 600, fontSize: 15 }}>
            {selected.length ? `${selected.length} more order${selected.length > 1 ? 's' : ''} suggested right now` : 'Nothing else to order right now'}
          </p>
          <p style={{ fontSize: 12, color: 'var(--text-2)', marginTop: 2 }}>
            {selected.length
              ? [byMethod('email') && `${byMethod('email')} by email`, byMethod('portal') && `${byMethod('portal')} on supplier portals`, byMethod('phone') && `${byMethod('phone')} by phone`].filter(Boolean).join(' · ')
              : plan.orders.length ? 'Check the warnings below' : 'Stock is fine for every linked product (prepared and sent orders are counted)'}
          </p>
        </div>
        <Button primary disabled={!selected.length} onClick={() => setConfirming(true)}>Send all orders</Button>
      </div>

      {plan.orders.map(o => {
        const lines = linesFor(o), total = totalFor(o);
        return (
          <div key={o.supplierId} className="card" style={{ padding: 18, opacity: o.canSend ? 1 : 0.75 }}>
            <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 10 }}>
              <input type="checkbox" disabled={!o.canSend} checked={!!include[o.supplierId]}
                onChange={e => setInclude({ ...include, [o.supplierId]: e.target.checked })} style={{ marginTop: 4 }} />
              <div style={{ flex: 1, minWidth: 200 }}>
                <p style={{ fontWeight: 600, fontSize: 15 }}>{o.supplierName}</p>
                <p style={{ fontSize: 12, color: 'var(--text-3)' }}>
                  {METHOD_LABEL[o.orderMethod]}{o.orderMethod === 'email' && o.orderEmail ? ` · ${o.orderEmail}` : ''}
                  {o.expectedDate && ` · arrives ~${o.expectedDate}`}
                  {o.cutoffTime && (o.pastCutoff ? ` · cut-off ${o.cutoffTime} passed, counts as next business day` : ` · order before ${o.cutoffTime}`)}
                </p>
              </div>
              <p style={{ fontFamily: 'var(--font-mono)', fontWeight: 700 }}>{total == null ? 'cost unknown' : CAD(total)}</p>
            </div>
            {o.blockers.map(b => <div key={b} style={{ marginBottom: 6 }}><Notice tone="error">{b} — fix it on the <Link href="/suppliers" style={{ textDecoration: 'underline' }}>Suppliers</Link> page.</Notice></div>)}
            {o.minimum.message && <div style={{ marginBottom: 6 }}><Notice tone={o.minimum.ok ? 'info' : 'warn'}>{o.minimum.message}</Notice></div>}
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr>{['Product', 'In stock', 'On order', 'Sells/day', 'Case', 'Cases', 'Line'].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
              <tbody>
                {o.lines.map(l => {
                  const k = `${o.supplierId}:${l.productId}`;
                  const q = qty[k] ?? l.qty;
                  return (
                    <tr key={l.productId}>
                      <td style={td}>{l.name}<p style={{ fontSize: 11, color: 'var(--text-3)' }}>{l.supplierSku || l.sku}</p></td>
                      <td style={{ ...td, color: l.stock === 0 ? 'var(--red)' : undefined }}>{l.stock}</td>
                      <td style={td}>{l.onOrder || '—'}</td>
                      <td style={td}>{l.dailyRate}</td>
                      <td style={td}>{l.casePack}</td>
                      <td style={td}>
                        <Input type="number" min="0" value={q} onChange={e => setQty({ ...qty, [k]: Math.max(0, parseInt(e.target.value, 10) || 0) })} style={{ width: 70 }} />
                      </td>
                      <td style={{ ...td, fontFamily: 'var(--font-mono)' }}>{l.unitCost == null ? '—' : CAD(q * l.unitCost)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {lines.length === 0 && <p style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 6 }}>All quantities are zero — this supplier will be skipped.</p>}
          </div>
        );
      })}

      {plan.unassigned.length > 0 && (
        <div className="card" style={{ padding: 18 }}>
          <p style={{ fontWeight: 600 }}>Low stock with no supplier ({plan.unassigned.length})</p>
          <p style={{ fontSize: 12, color: 'var(--text-3)', margin: '4px 0 10px' }}>
            Link these products to a supplier on the <Link href="/suppliers" style={{ textDecoration: 'underline' }}>Suppliers</Link> page so they&apos;re ordered automatically.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {plan.unassigned.map(u => <Pill key={u.productId} label={`${u.name} · ${u.stock} left`} />)}
          </div>
        </div>
      )}

      {confirming && (
        <Drawer title="Send all orders?" onClose={() => setConfirming(false)} width={560}>
          <MailBanner mail={plan.mail} />
          <div style={{ marginTop: 12 }}>
            {selected.map(o => (
              <div key={o.supplierId} style={{ display: 'flex', gap: 10, padding: '8px 0', borderBottom: '1px solid var(--border)', fontSize: 13 }}>
                <span style={{ flex: 1 }}>{o.supplierName}</span>
                <span style={{ color: 'var(--text-3)' }}>
                  {o.orderMethod === 'email' ? (plan.mail?.mode === 'gmail' ? `email + PDF → ${o.orderEmail}` : 'record only') : `place on ${METHOD_LABEL[o.orderMethod].toLowerCase()}`}
                </span>
                <span style={{ fontFamily: 'var(--font-mono)' }}>{totalFor(o) == null ? '—' : CAD(totalFor(o))}</span>
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
            <Button primary disabled={sending} onClick={sendAll}>{sending ? 'Sending…' : `Send ${selected.length} order${selected.length > 1 ? 's' : ''}`}</Button>
            <Button onClick={() => setConfirming(false)}>Back</Button>
          </div>
        </Drawer>
      )}
    </div>
  );
}

function SendResults({ results, onOpenOrder, onDone }) {
  const ok = results.results.filter(r => !r.error);
  const toPlace = ok.filter(r => r.status === 'to_place');
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <Notice tone={results.results.some(r => r.error) ? 'warn' : 'ok'}>
        {ok.length} of {results.results.length} orders created.
        {toPlace.length > 0 && ` ${toPlace.length} still need to be placed on the supplier's portal or by phone — open each one below.`}
      </Notice>
      <div className="card" style={{ padding: 0 }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Supplier', 'Order', 'Result', ''].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
          <tbody>
            {results.results.map(r => (
              <tr key={r.supplierId}>
                <td style={td}>{r.supplierName || r.supplierId}</td>
                <td style={{ ...td, fontFamily: 'var(--font-mono)' }}>{r.poNumber || '—'}</td>
                <td style={td}>
                  {r.error ? <span style={{ color: 'var(--red)' }}>{r.error}</span>
                    : r.sentVia === 'email' ? `Emailed with PDF to ${r.sentTo}`
                    : r.sentVia === 'log' ? 'Recorded (email not connected)'
                    : 'Place it on the portal / by phone'}
                </td>
                <td style={td}>{r.poId && <Button small onClick={() => onOpenOrder(r.poId)}>Open</Button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div><Button onClick={onDone}>Back to plan</Button></div>
    </div>
  );
}

// ── Orders ───────────────────────────────────────────────────────────────────

function OrdersTab({ onOpen }) {
  const [orders, setOrders] = useState(null);
  const [filter, setFilter] = useState('');
  useEffect(() => {
    const qs = filter === 'attention' ? '?confirmation=needs_attention' : filter ? `?status=${filter}` : '';
    apiJson(`/api/purchasing/orders${qs}`).then(setOrders).catch(() => setOrders([]));
  }, [filter]);
  return (
    <div>
      <div style={{ marginBottom: 12, maxWidth: 260 }}>
        <Select value={filter} onChange={e => setFilter(e.target.value)} options={[
          { value: '', label: 'All orders' }, { value: 'attention', label: 'Needs you' },
          { value: 'to_place,sent', label: 'Open (waiting delivery)' }, { value: 'to_place', label: 'To place on portal' },
          { value: 'draft', label: 'Drafts' }, { value: 'received', label: 'Received' },
        ]} />
      </div>
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Order', 'Supplier', 'Sent', 'Expected', 'Total', 'Status', 'Supplier reply'].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
          <tbody>
            {!orders ? <tr><td colSpan={7} style={{ ...td, color: 'var(--text-3)' }}>Loading…</td></tr>
              : !orders.length ? <tr><td colSpan={7} style={{ ...td, color: 'var(--text-3)', textAlign: 'center', padding: 30 }}>No orders.</td></tr>
              : orders.map(o => (
                <tr key={o.id} onClick={() => onOpen(o.id)} style={{ cursor: 'pointer' }}>
                  <td style={{ ...td, fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{o.poNumber}{o.autoDrafted && <p style={{ fontSize: 10, color: 'var(--text-3)', fontFamily: 'var(--font-body)' }}>auto-prepared</p>}</td>
                  <td style={td}>{o.supplierName}</td>
                  <td style={td}>{fmtDate(o.sentAt)}{o.sentVia === 'log' && <p style={{ fontSize: 11, color: 'var(--amber)' }}>not emailed</p>}</td>
                  <td style={td}>{fmtDate(o.expectedDate)}</td>
                  <td style={{ ...td, fontFamily: 'var(--font-mono)' }}>{CAD(o.total)}</td>
                  <td style={td}><Pill {...(ORDER_STATUS[o.status] || ORDER_STATUS.draft)} /></td>
                  <td style={{ ...td, maxWidth: 260 }}>
                    {o.confirmation ? <Pill {...CONFIRMATION[o.confirmation]} /> : <span style={{ color: 'var(--text-3)' }}>—</span>}
                    {o.confirmationNote && <p style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 3 }}>{o.confirmationNote}</p>}
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function OrderDrawer({ id, onClose, onChanged }) {
  const [o, setO] = useState(null);
  const [receiving, setReceiving] = useState(null);  // lineId → {receivedQty, damagedQty}
  const [editing, setEditing] = useState(null);      // lineId → qty (drafts)
  const [shortages, setShortages] = useState(null);
  const [msg, setMsg] = useState(null);

  const load = () => apiJson(`/api/purchasing/orders/${id}`).then(setO).catch(e => setMsg({ tone: 'error', text: e.message }));
  useEffect(() => { load(); }, [id]);

  const act = async (path, body, method = 'POST') => {
    try {
      const r = await apiJson(`/api/purchasing/orders/${id}/${path}`, { method, body: body || {} });
      if (r.shortages) setShortages(r.shortages);
      setMsg(null); setReceiving(null); setEditing(null); await load(); onChanged();
    } catch (e) { setMsg({ tone: 'error', text: e.message }); }
  };

  const claimShortages = async () => {
    try {
      await apiJson('/api/purchasing/claims', {
        method: 'POST',
        body: {
          supplierId: o.supplierId, poId: o.id, type: 'Missing or damaged items',
          amount: shortages.reduce((s, l) => s + l.value, 0).toFixed(2),
          description: shortages.map(l => `${l.description}: ordered ${l.qty}, received ${l.receivedQty}${l.damagedQty ? `, damaged ${l.damagedQty}` : ''}`).join('\n'),
        },
      });
      setMsg({ tone: 'ok', text: 'Claim created — send it from the Claims tab.' }); setShortages(null); onChanged();
    } catch (e) { setMsg({ tone: 'error', text: e.message }); }
  };

  if (!o) return <Drawer title="Loading…" onClose={onClose}>{msg && <Notice tone={msg.tone}>{msg.text}</Notice>}</Drawer>;
  const st = ORDER_STATUS[o.status] || ORDER_STATUS.draft;
  const isDraft = o.status === 'draft';

  return (
    <Drawer title={`${o.poNumber} · ${o.supplierName}`} subtitle={`Expected ${fmtDate(o.expectedDate)}${o.sentTo ? ` · sent to ${o.sentTo}` : ''}`} onClose={onClose}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '10px 0 14px' }}>
        <Pill {...st} />
        {o.confirmation && <Pill {...CONFIRMATION[o.confirmation]} />}
        {o.sentVia === 'log' && <Pill label="Recorded only — email not connected" color="var(--amber)" bg="var(--amber-dim)" />}
        {isDraft && o.draftExpiresAt && <Pill label={`Cancelled if not sent by ${new Date(o.draftExpiresAt).toLocaleString('en-CA', { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' })}`} />}
        <span style={{ flex: 1 }} />
        <Button small onClick={() => download(`/api/purchasing/orders/${id}/pdf`, `${o.poNumber}.pdf`)}>PDF</Button>
      </div>

      {o.confirmationNote && <div style={{ marginBottom: 10 }}><Notice tone={o.confirmation === 'needs_attention' ? 'error' : 'info'}>{o.confirmationNote}</Notice></div>}

      {o.status === 'to_place' && (
        <Notice tone="warn">
          Place this order on {o.supplierName}&apos;s {o.orderMethod === 'phone' ? `phone line${o.phone ? ` (${o.phone})` : ''}` : 'portal'}, then mark it placed.
          Most portals accept the CSV as a quick-order upload.
        </Notice>
      )}

      <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 12 }}>
        <thead><tr>
          {['Item', 'Cases', 'Case cost', (receiving || o.receivedAt) ? 'Received' : null, (receiving || o.receivedAt) ? 'Damaged' : null]
            .filter(Boolean).map(h => <th key={h} style={th}>{h}</th>)}
        </tr></thead>
        <tbody>
          {o.lines.map(l => (
            <tr key={l.id}>
              <td style={td}>{l.description}<p style={{ fontSize: 11, color: 'var(--text-3)' }}>{l.supplierSku || ''}{l.casePack > 1 ? ` · case of ${l.casePack}` : ''}</p></td>
              <td style={td}>
                {editing ? <Input type="number" min="0" value={editing[l.id]} onChange={e => setEditing({ ...editing, [l.id]: e.target.value })} style={{ width: 70 }} /> : l.qty}
              </td>
              <td style={{ ...td, fontFamily: 'var(--font-mono)' }}>{CAD(l.unitCost)}</td>
              {receiving ? (
                <>
                  <td style={td}><Input type="number" min="0" value={receiving[l.id].receivedQty} onChange={e => setReceiving({ ...receiving, [l.id]: { ...receiving[l.id], receivedQty: e.target.value } })} style={{ width: 70 }} /></td>
                  <td style={td}><Input type="number" min="0" value={receiving[l.id].damagedQty} onChange={e => setReceiving({ ...receiving, [l.id]: { ...receiving[l.id], damagedQty: e.target.value } })} style={{ width: 70 }} /></td>
                </>
              ) : o.receivedAt ? (
                <>
                  <td style={{ ...td, color: l.receivedQty < l.qty ? 'var(--red)' : undefined }}>{l.receivedQty}</td>
                  <td style={{ ...td, color: l.damagedQty ? 'var(--red)' : undefined }}>{l.damagedQty}</td>
                </>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
      <p style={{ textAlign: 'right', fontFamily: 'var(--font-mono)', fontWeight: 700, marginTop: 8 }}>Total {CAD(o.total)} before tax</p>

      {shortages?.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <Notice tone="warn">
            {shortages.length} line{shortages.length > 1 ? 's' : ''} short or damaged, worth {CAD(shortages.reduce((s, l) => s + l.value, 0))}.
          </Notice>
          <div style={{ marginTop: 8 }}><Button primary onClick={claimShortages}>Create claim for the shortage</Button></div>
        </div>
      )}
      {shortages?.length === 0 && <div style={{ marginTop: 12 }}><Notice tone="ok">Everything arrived. Stock has been added to inventory.</Notice></div>}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 16 }}>
        {isDraft && !editing && (
          <>
            <Button primary onClick={() => act('send')}>Send order</Button>
            <Button onClick={() => setEditing(Object.fromEntries(o.lines.map(l => [l.id, l.qty])))}>Change quantities</Button>
          </>
        )}
        {editing && (
          <>
            <Button primary onClick={() => act('lines', { lines: Object.entries(editing).map(([lineId, qty]) => ({ id: lineId, qty })) }, 'PUT')}>Save quantities</Button>
            <Button onClick={() => setEditing(null)}>Cancel</Button>
          </>
        )}
        {o.status === 'to_place' && (
          <>
            {o.portalUrl && <a href={o.portalUrl} target="_blank" rel="noopener noreferrer"><Button primary>Open portal</Button></a>}
            <Button onClick={() => download(`/api/purchasing/orders/${id}/csv`, `${o.poNumber}.csv`)}>Download CSV</Button>
            <Button onClick={() => act('placed')}>Mark as placed</Button>
          </>
        )}
        {['sent', 'to_place'].includes(o.status) && !receiving && (
          <Button primary={o.status === 'sent'} onClick={() => setReceiving(Object.fromEntries(o.lines.map(l => [l.id, { receivedQty: l.qty, damagedQty: 0 }])))}>
            Delivery arrived
          </Button>
        )}
        {receiving && (
          <>
            <Button primary onClick={() => act('receive', { lines: Object.entries(receiving).map(([lineId, v]) => ({ id: lineId, ...v })) })}>Save delivery check</Button>
            <Button onClick={() => setReceiving(null)}>Cancel</Button>
          </>
        )}
        {o.status === 'sent' && o.confirmation !== 'confirmed' && <Button onClick={() => act('confirmation', { confirmation: 'confirmed', note: 'Confirmed by the owner' })}>Mark confirmed</Button>}
        {o.confirmation === 'needs_attention' && <Button onClick={() => act('confirmation', { confirmation: 'confirmed', note: 'Sorted out by the owner' })}>Problem solved</Button>}
        {o.status === 'received' && <Button onClick={() => act('close')}>Close order</Button>}
        {['draft', 'to_place', 'sent'].includes(o.status) && !receiving && !editing && <Button danger onClick={() => act('cancel')}>Cancel order</Button>}
      </div>
      {msg && <div style={{ marginTop: 12 }}><Notice tone={msg.tone}>{msg.text}</Notice></div>}

      {o.emails?.length > 0 && (
        <>
          <SectionTitle>Supplier emails</SectionTitle>
          {o.emails.map((m, i) => (
            <div key={i} style={{ fontSize: 12, padding: '6px 0 6px 10px', borderLeft: '2px solid var(--border)', marginBottom: 6 }}>
              <span style={{ color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>{fmtDate(m.receivedAt)}</span> {m.kind === 'invoice' ? 'Invoice' : 'Reply'} from {m.from}
              <p style={{ color: 'var(--text-2)', marginTop: 2 }}>{m.summary}</p>
            </div>
          ))}
        </>
      )}
    </Drawer>
  );
}

// ── Invoices ─────────────────────────────────────────────────────────────────

const INVOICE_STATUS = {
  to_check: { label: 'To check', color: 'var(--amber)', bg: 'var(--amber-dim)' },
  matched:  { label: 'Matched',  color: 'var(--brand)', bg: 'var(--brand-dim)' },
  disputed: { label: 'Disputed', color: 'var(--red)',   bg: 'var(--red-dim)' },
  paid:     { label: 'Paid',     color: 'var(--text-3)', bg: 'var(--surface-2)' },
};

function useSuppliers() {
  const [list, setList] = useState([]);
  useEffect(() => { apiJson('/api/suppliers').then(setList).catch(() => {}); }, []);
  return list;
}

function InvoicesTab() {
  const [invoices, setInvoices] = useState(null);
  const [adding, setAdding] = useState(false);
  const load = () => apiJson('/api/purchasing/invoices').then(setInvoices).catch(() => setInvoices([]));
  useEffect(() => { load(); }, []);
  const setStatus = async (inv, status) => { await apiJson(`/api/purchasing/invoices/${inv.id}`, { method: 'PATCH', body: { status } }); load(); };

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, gap: 12, flexWrap: 'wrap' }}>
        <p style={{ fontSize: 12, color: 'var(--text-2)' }}>
          Invoices emailed by suppliers are read automatically. Each one is checked against what you actually received, at the order&apos;s prices (before tax).
        </p>
        <Button primary onClick={() => setAdding(true)}>Add invoice</Button>
      </div>
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Invoice', 'Supplier', 'Order', 'Before tax', 'GST + QST', 'Check', 'Due', 'Status'].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
          <tbody>
            {!invoices ? <tr><td colSpan={8} style={{ ...td, color: 'var(--text-3)' }}>Loading…</td></tr>
              : !invoices.length ? <tr><td colSpan={8} style={{ ...td, color: 'var(--text-3)', textAlign: 'center', padding: 30 }}>No invoices yet.</td></tr>
              : invoices.map(i => (
                <tr key={i.id}>
                  <td style={td}>
                    <b>{i.invoiceNo}</b>
                    <p style={{ fontSize: 11, color: 'var(--text-3)' }}>{fmtDate(i.invoiceDate)}{i.source === 'email' && ' · from email'}</p>
                    {i.hasPdf && <button onClick={() => download(`/api/purchasing/invoices/${i.id}/pdf`, i.pdfName || `${i.invoiceNo}.pdf`)}
                      style={{ fontSize: 11, color: 'var(--blue)', background: 'none', border: 'none', padding: 0, cursor: 'pointer', textDecoration: 'underline' }}>PDF</button>}
                  </td>
                  <td style={td}>{i.supplierName}</td>
                  <td style={{ ...td, fontFamily: 'var(--font-mono)' }}>{i.poNumber || '—'}</td>
                  <td style={{ ...td, fontFamily: 'var(--font-mono)' }}>{CAD(i.subtotal)}</td>
                  <td style={{ ...td, fontFamily: 'var(--font-mono)' }}>{CAD(i.gst + i.qst)}</td>
                  <td style={{ ...td, fontSize: 12, color: i.match.state === 'over' ? 'var(--red)' : i.match.state === 'ok' ? 'var(--brand)' : 'var(--text-3)' }}>{i.match.message}</td>
                  <td style={td}>{fmtDate(i.dueDate)}</td>
                  <td style={td}>
                    <Select value={i.status} onChange={e => setStatus(i, e.target.value)}
                      options={Object.entries(INVOICE_STATUS).map(([value, { label }]) => ({ value, label }))} style={{ width: 120 }} />
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
      {adding && <NewInvoice onClose={() => setAdding(false)} onSaved={() => { setAdding(false); load(); }} />}
    </div>
  );
}

function NewInvoice({ onClose, onSaved }) {
  const suppliers = useSuppliers();
  const [f, setF] = useState({ supplierId: '', poId: '', invoiceNo: '', invoiceDate: new Date().toISOString().slice(0, 10), subtotal: '', gst: '', qst: '', dueDate: '', note: '' });
  const [orders, setOrders] = useState([]);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!f.supplierId) return setOrders([]);
    apiJson(`/api/purchasing/orders?supplierId=${f.supplierId}`).then(setOrders).catch(() => setOrders([]));
  }, [f.supplierId]);
  const set = (k, v) => setF(x => ({ ...x, [k]: v }));
  const save = async () => {
    try {
      await apiJson('/api/purchasing/invoices', {
        method: 'POST',
        body: { ...f, subtotal: Number(f.subtotal), gst: Number(f.gst || 0), qst: Number(f.qst || 0), poId: f.poId || null, dueDate: f.dueDate || null },
      });
      onSaved();
    } catch (e) { setErr(e.message); }
  };
  return (
    <Drawer title="Add invoice" onClose={onClose} width={560}>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginTop: 12 }}>
        <Field label="Supplier" wide>
          <Select value={f.supplierId} onChange={e => { set('supplierId', e.target.value); set('poId', ''); }}
            options={[{ value: '', label: 'Choose…' }, ...suppliers.map(s => ({ value: s.id, label: s.name }))]} />
        </Field>
        <Field label="For order" wide>
          <Select value={f.poId} onChange={e => set('poId', e.target.value)}
            options={[{ value: '', label: '— none —' }, ...orders.map(o => ({ value: o.id, label: `${o.poNumber} · ${fmtDate(o.sentAt)} · ${CAD(o.total)}` }))]} />
        </Field>
        <Field label="Invoice #"><Input value={f.invoiceNo} onChange={e => set('invoiceNo', e.target.value)} /></Field>
        <Field label="Invoice date"><Input type="date" value={f.invoiceDate} onChange={e => set('invoiceDate', e.target.value)} /></Field>
        <Field label="Amount before tax"><Input type="number" step="0.01" value={f.subtotal} onChange={e => set('subtotal', e.target.value)} /></Field>
        <Field label="Due date"><Input type="date" value={f.dueDate} onChange={e => set('dueDate', e.target.value)} /></Field>
        <Field label="GST"><Input type="number" step="0.01" value={f.gst} onChange={e => set('gst', e.target.value)} /></Field>
        <Field label="QST"><Input type="number" step="0.01" value={f.qst} onChange={e => set('qst', e.target.value)} /></Field>
        <Field label="Note" wide><TextArea rows={2} value={f.note} onChange={e => set('note', e.target.value)} /></Field>
      </div>
      {err && <div style={{ marginTop: 10 }}><Notice tone="error">{err}</Notice></div>}
      <div style={{ marginTop: 14 }}><Button primary disabled={!f.supplierId || !f.invoiceNo || f.subtotal === ''} onClick={save}>Save invoice</Button></div>
    </Drawer>
  );
}

// ── Claims ───────────────────────────────────────────────────────────────────

const CLAIM_STATUS = {
  open:     { label: 'Open',            color: 'var(--amber)', bg: 'var(--amber-dim)' },
  sent:     { label: 'Sent to supplier', color: 'var(--blue)', bg: 'var(--blue-dim)' },
  credited: { label: 'Credit received', color: 'var(--brand)', bg: 'var(--brand-dim)' },
  closed:   { label: 'Closed',          color: 'var(--text-3)', bg: 'var(--surface-2)' },
};
const CLAIM_TYPES = ['Missing or damaged items', 'Wrong item', 'Price / invoice error', 'Late delivery', 'Quality problem', 'Other'];

function ClaimsTab() {
  const [claims, setClaims] = useState(null);
  const [adding, setAdding] = useState(false);
  const [msg, setMsg] = useState(null);
  const load = () => apiJson('/api/purchasing/claims').then(setClaims).catch(() => setClaims([]));
  useEffect(() => { load(); }, []);
  const setStatus = async (c, status) => { await apiJson(`/api/purchasing/claims/${c.id}`, { method: 'PATCH', body: { status } }); load(); };
  const email = async c => {
    try {
      const r = await apiJson(`/api/purchasing/claims/${c.id}/email`, { method: 'POST', body: {} });
      setMsg({ tone: r.sentVia === 'email' ? 'ok' : 'warn', text: r.sentVia === 'email' ? `Claim emailed to ${r.to}` : 'Claim recorded as sent, but email is not connected — nothing was emailed.' });
      load();
    } catch (e) { setMsg({ tone: 'error', text: e.message }); }
  };
  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <p style={{ fontSize: 12, color: 'var(--text-2)' }}>Short or damaged deliveries, wrong items and billing errors, until the credit arrives.</p>
        <Button primary onClick={() => setAdding(true)}>New claim</Button>
      </div>
      {msg && <div style={{ marginBottom: 10 }}><Notice tone={msg.tone}>{msg.text}</Notice></div>}
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Date', 'Supplier', 'Problem', 'Amount', 'Status', ''].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
          <tbody>
            {!claims ? <tr><td colSpan={6} style={{ ...td, color: 'var(--text-3)' }}>Loading…</td></tr>
              : !claims.length ? <tr><td colSpan={6} style={{ ...td, color: 'var(--text-3)', textAlign: 'center', padding: 30 }}>No claims.</td></tr>
              : claims.map(c => (
                <tr key={c.id}>
                  <td style={td}>{fmtDate(c.createdAt)}</td>
                  <td style={td}>{c.supplierName}{c.poNumber && <p style={{ fontSize: 11, color: 'var(--text-3)' }}>{c.poNumber}</p>}</td>
                  <td style={{ ...td, maxWidth: 340 }}>{c.type}<p style={{ fontSize: 11, color: 'var(--text-3)', whiteSpace: 'pre-line' }}>{c.description}</p></td>
                  <td style={{ ...td, fontFamily: 'var(--font-mono)' }}>{c.amount == null ? '—' : CAD(c.amount)}</td>
                  <td style={td}>
                    <Select value={c.status} onChange={e => setStatus(c, e.target.value)}
                      options={Object.entries(CLAIM_STATUS).map(([value, { label }]) => ({ value, label }))} style={{ width: 150 }} />
                  </td>
                  <td style={td}>{c.status === 'open' && <Button small onClick={() => email(c)}>Email supplier</Button>}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
      {adding && <NewClaim onClose={() => setAdding(false)} onSaved={() => { setAdding(false); load(); }} />}
    </div>
  );
}

function NewClaim({ onClose, onSaved }) {
  const suppliers = useSuppliers();
  const [f, setF] = useState({ supplierId: '', type: CLAIM_TYPES[0], amount: '', description: '' });
  const [err, setErr] = useState('');
  const set = (k, v) => setF(x => ({ ...x, [k]: v }));
  const save = async () => {
    try { await apiJson('/api/purchasing/claims', { method: 'POST', body: f }); onSaved(); }
    catch (e) { setErr(e.message); }
  };
  return (
    <Drawer title="New claim" onClose={onClose} width={520}>
      <div style={{ display: 'grid', gap: 12, marginTop: 12 }}>
        <Field label="Supplier">
          <Select value={f.supplierId} onChange={e => set('supplierId', e.target.value)}
            options={[{ value: '', label: 'Choose…' }, ...suppliers.map(s => ({ value: s.id, label: s.name }))]} />
        </Field>
        <Field label="Problem"><Select value={f.type} onChange={e => set('type', e.target.value)} options={CLAIM_TYPES} /></Field>
        <Field label="Amount claimed"><Input type="number" step="0.01" value={f.amount} onChange={e => set('amount', e.target.value)} /></Field>
        <Field label="What happened"><TextArea rows={4} value={f.description} onChange={e => set('description', e.target.value)} /></Field>
        {err && <Notice tone="error">{err}</Notice>}
        <div><Button primary disabled={!f.supplierId} onClick={save}>Save claim</Button></div>
      </div>
    </Drawer>
  );
}

// ── Inbox: what the mailbox sync did with supplier emails ───────────────────

const INBOX_KIND = {
  order_reply: { label: 'Reply',   color: 'var(--blue)',  bg: 'var(--blue-dim)' },
  invoice:     { label: 'Invoice', color: 'var(--brand)', bg: 'var(--brand-dim)' },
  error:       { label: 'Problem', color: 'var(--red)',   bg: 'var(--red-dim)' },
};

function InboxTab({ onOpenOrder }) {
  const [items, setItems] = useState(null);
  const [mail, setMail] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => apiJson('/api/purchasing/inbox').then(setItems).catch(() => setItems([]));
  useEffect(() => { load(); apiJson('/api/purchasing/mail-status').then(setMail).catch(() => {}); }, []);
  const checkNow = async () => { setBusy(true); try { await apiJson('/api/purchasing/automation/run', { method: 'POST', body: {} }); await load(); } finally { setBusy(false); } };
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <p style={{ fontSize: 12, color: 'var(--text-2)', flex: 1, minWidth: 240 }}>
          Every few minutes the app reads new emails from your suppliers (only theirs, read-only) and files replies and invoices against your orders.
        </p>
        <Button disabled={busy || mail?.mode !== 'gmail'} onClick={checkNow}>{busy ? 'Checking…' : 'Check now'}</Button>
      </div>
      {mail && mail.mode !== 'gmail' && <Notice tone="warn">{mail.reason}. Supplier replies and invoices will be read once Gmail is connected.</Notice>}
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Received', 'Supplier', 'Type', 'What the app did', 'Order'].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
          <tbody>
            {!items ? <tr><td colSpan={5} style={{ ...td, color: 'var(--text-3)' }}>Loading…</td></tr>
              : !items.length ? <tr><td colSpan={5} style={{ ...td, color: 'var(--text-3)', textAlign: 'center', padding: 30 }}>No supplier emails processed yet.</td></tr>
              : items.map(m => (
                <tr key={m.id}>
                  <td style={td}>{fmtDate(m.receivedAt)}</td>
                  <td style={td}>{m.supplierName || '—'}<p style={{ fontSize: 11, color: 'var(--text-3)' }}>{m.from}</p></td>
                  <td style={td}><Pill {...INBOX_KIND[m.kind]} /></td>
                  <td style={{ ...td, maxWidth: 420 }}>{m.summary}<p style={{ fontSize: 11, color: 'var(--text-3)' }}>{m.subject}</p></td>
                  <td style={td}>{m.poId ? <Button small onClick={() => onOpenOrder(m.poId)}>{m.poNumber}</Button> : '—'}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Settings: company details on the PO, automation, notifications ──────────

const SETTING_FIELDS = [
  { section: 'On every purchase order' },
  { key: 'store_name', label: 'Store (trade) name', placeholder: 'Dépanneur …' },
  { key: 'company_legal_name', label: 'Legal company name', placeholder: '1234-5678 Québec inc.' },
  { key: 'store_address', label: 'Delivery address (store)', wide: true },
  { key: 'company_mailing_address', label: 'Mailing address (head office)', wide: true },
  { key: 'company_phone', label: 'Phone' },
  { key: 'tax_gst_number', label: 'Your GST number' },
  { key: 'tax_qst_number', label: 'Your QST number' },
  { key: 'purchasing_signature', label: 'Email signature', wide: true, area: true },
  { section: 'Automation and notifications' },
  { key: 'purchasing_auto_draft', label: 'Prepare orders every morning', select: [{ value: '', label: 'Off' }, { value: 'on', label: 'On — on each supplier’s order days' }] },
  { key: 'purchasing_draft_time', label: 'Prepare them at', type: 'time' },
  { key: 'purchasing_notify_email', label: 'Send “orders ready” and alerts to', type: 'email', placeholder: 'defaults to the store Gmail' },
];

function SettingsTab() {
  const [values, setValues] = useState(null);
  const [mail, setMail] = useState(null);
  const [msg, setMsg] = useState(null);
  useEffect(() => {
    apiJson('/api/purchasing/settings').then(r => { setValues({ purchasing_draft_time: '07:00', ...r.settings }); setMail(r.mail); })
      .catch(e => setMsg({ tone: 'error', text: e.message }));
  }, []);
  const save = async () => {
    try {
      const r = await apiJson('/api/purchasing/settings', { method: 'PUT', body: values });
      setValues({ purchasing_draft_time: '07:00', ...r.settings }); setMsg({ tone: 'ok', text: 'Saved' });
    } catch (e) { setMsg({ tone: 'error', text: e.message }); }
  };
  if (!values) return msg ? <Notice tone={msg.tone}>{msg.text}</Notice> : <p style={{ color: 'var(--text-3)', fontSize: 12 }}>Loading…</p>;
  const set = (k, v) => setValues(x => ({ ...x, [k]: v }));

  return (
    <div style={{ display: 'grid', gap: 16, maxWidth: 760 }}>
    <GmailCard mail={mail} onChange={setMail} />
    <div className="card" style={{ padding: 20 }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12, marginTop: 8 }}>
        {SETTING_FIELDS.map((f, i) => f.section
          ? <div key={i} style={{ gridColumn: '1 / -1' }}><SectionTitle>{f.section}</SectionTitle></div>
          : (
            <Field key={f.key} label={f.label} wide={f.wide}>
              {f.select ? <Select value={values[f.key] || ''} onChange={e => set(f.key, e.target.value)} options={f.select} />
                : f.area ? <TextArea rows={3} value={values[f.key] || ''} onChange={e => set(f.key, e.target.value)} />
                : <Input type={f.type || 'text'} value={values[f.key] || ''} placeholder={f.placeholder} onChange={e => set(f.key, e.target.value)} />}
            </Field>
          ))}
      </div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 16 }}>
        <Button primary onClick={save}>Save settings</Button>
        {msg && <span style={{ fontSize: 12, color: msg.tone === 'error' ? 'var(--red)' : 'var(--brand)' }}>{msg.text}</span>}
      </div>
    </div>
    </div>
  );
}

// Store mailbox: orders are sent from it and supplier replies/invoices read from it
function GmailCard({ mail, onChange }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  // Coming back from Google's sign-in page
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get('gmail') === 'connected') setMsg({ tone: 'ok', text: `Connected ${q.get('email') || ''}. Orders will now be emailed from this address.` });
    if (q.get('gmail') === 'error') setMsg({ tone: 'error', text: `Could not connect Gmail: ${q.get('message') || 'unknown error'}` });
    if (q.get('gmail')) window.history.replaceState(null, '', '/purchasing?tab=settings');
  }, []);

  const connect = async () => {
    setBusy(true);
    try { window.location.href = (await apiJson('/api/purchasing/gmail/connect')).url; }
    catch (e) { setMsg({ tone: 'error', text: e.message }); setBusy(false); }
  };
  const sendTest = async () => {
    setBusy(true);
    try { const r = await apiJson('/api/purchasing/gmail/test', { method: 'POST', body: {} }); setMsg({ tone: 'ok', text: `Sample order sent to ${r.to} — check that inbox (look for "[TEST]").` }); }
    catch (e) { setMsg({ tone: 'error', text: e.message }); }
    setBusy(false);
  };
  const disconnect = async () => {
    setBusy(true);
    try { onChange(await apiJson('/api/purchasing/gmail/disconnect', { method: 'POST', body: {} })); setMsg({ tone: 'info', text: 'Gmail disconnected. Orders are recorded but not emailed.' }); }
    catch (e) { setMsg({ tone: 'error', text: e.message }); }
    setBusy(false);
  };

  const c = mail?.connected;
  return (
    <div className="card" style={{ padding: 20 }}>
      <SectionTitle>Store Gmail</SectionTitle>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 240 }}>
          {c ? (
            <>
              <p style={{ fontWeight: 600 }}>{c.email}</p>
              <p style={{ fontSize: 12, color: c.status === 'connected' ? 'var(--brand)' : 'var(--red)', marginTop: 2 }}>
                {c.status === 'connected' ? 'Connected — orders are sent from here, supplier replies and invoices are read from here'
                  : 'Access expired — reconnect to keep sending orders'}
              </p>
            </>
          ) : (
            <p style={{ fontSize: 13, color: 'var(--text-2)' }}>
              Connect the store&apos;s Gmail so orders go out from it and supplier replies and invoices are read automatically.
              The app can send and read email only — it never deletes or changes anything.
            </p>
          )}
        </div>
        {mail?.canConnect && (!c || c.status !== 'connected') && <Button primary disabled={busy} onClick={connect}>{c ? 'Reconnect Gmail' : 'Connect Gmail'}</Button>}
        {c?.status === 'connected' && mail.mode === 'gmail' && <Button disabled={busy} onClick={sendTest}>Send me a test order</Button>}
        {c && <Button disabled={busy} onClick={disconnect}>Disconnect</Button>}
      </div>
      {mail && !mail.canConnect && !c && <div style={{ marginTop: 10 }}><Notice tone="warn">{mail.reason}</Notice></div>}
      {mail?.connected?.status === 'connected' && mail.mode !== 'gmail' && <div style={{ marginTop: 10 }}><Notice tone="warn">{mail.reason}</Notice></div>}
      {msg && <div style={{ marginTop: 10 }}><Notice tone={msg.tone}>{msg.text}</Notice></div>}
    </div>
  );
}
