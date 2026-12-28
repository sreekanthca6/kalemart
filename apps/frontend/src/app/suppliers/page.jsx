'use client';
import { useEffect, useMemo, useState } from 'react';
import { apiJson } from '../../lib/api';
import {
  CAD, fmtDate, STAGES, ORDER_STATUS, WEEKDAYS, Pill, PageHeader, Button, Field, Input, Select, TextArea,
  SectionTitle, Drawer, Notice, th, td,
} from '../../components/SupplierUI';

const FILTERS = [
  { key: 'all',      label: 'All' },
  { key: 'me',       label: 'Needs you' },
  { key: 'supplier', label: 'Waiting on supplier' },
  { key: 'active',   label: 'Active' },
  { key: 'on_hold',  label: 'On hold' },
];

const FORM_KEYS = [
  { key: 'new_account', label: 'New account form' },
  { key: 'credit',      label: 'Credit application' },
  { key: 'pad',         label: 'Pre-authorized debit' },
  { key: 'void_cheque', label: 'Void cheque' },
];
const FORM_STATES = ['todo', 'sent', 'done', 'n/a'];

function howToOrder(s) {
  if (s.orderMethod === 'email') return s.orderEmail ? `Email ${s.orderEmail}` : 'Email (address missing)';
  if (s.orderMethod === 'portal') return 'Online portal';
  if (s.orderMethod === 'phone') return s.phone ? `Phone ${s.phone}` : 'Phone';
  return '—';
}

function minimum(s) {
  if (s.minOrderAmount == null) return s.minOrderNote || '—';
  return s.minOrderUnit === 'CAD' || !s.minOrderUnit ? CAD(s.minOrderAmount) : `${s.minOrderAmount} ${s.minOrderUnit}`;
}

function timing(s) {
  const parts = [];
  if (s.leadDays != null) parts.push(`${s.leadDays}d lead`);
  if (s.cutoffTime) parts.push(`cut-off ${s.cutoffTime}`);
  if (s.deliveryWeekdays?.length) parts.push(s.deliveryWeekdays.map(d => WEEKDAYS[d]).join('/'));
  return parts.join(' · ') || '—';
}

// Missing details that block one-click ordering
function gaps(s) {
  const g = [];
  if (s.orderMethod === 'email' && !s.orderEmail) g.push('order email');
  if (s.orderMethod === 'portal' && !s.portalUrl) g.push('portal link');
  if (s.leadDays == null) g.push('lead time');
  if (s.minOrderAmount == null && !s.minOrderNote) g.push('minimum order');
  if (!s.productCount) g.push('products');
  return g;
}

export default function SuppliersPage() {
  const [suppliers, setSuppliers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [q, setQ] = useState('');
  const [openId, setOpenId] = useState(null);
  const [creating, setCreating] = useState(false);
  const [imported, setImported] = useState(null);

  const load = async () => {
    try {
      setSuppliers(await apiJson('/api/suppliers'));
      setError('');
    } catch (e) { setError(e.message); }
    setLoading(false);
  };
  useEffect(() => { load(); }, []);

  const counts = useMemo(() => ({
    me: suppliers.filter(s => s.stage === 'onboarding' && s.waitingOn === 'me').length,
    supplier: suppliers.filter(s => s.stage === 'onboarding' && s.waitingOn === 'supplier').length,
    active: suppliers.filter(s => s.stage === 'active').length,
    on_hold: suppliers.filter(s => s.stage === 'on_hold').length,
    openClaims: suppliers.reduce((n, s) => n + s.score.openClaims, 0),
  }), [suppliers]);

  const rows = suppliers.filter(s => {
    if (filter === 'me' && !(s.stage === 'onboarding' && s.waitingOn === 'me')) return false;
    if (filter === 'supplier' && !(s.stage === 'onboarding' && s.waitingOn === 'supplier')) return false;
    if (filter === 'active' && s.stage !== 'active') return false;
    if (filter === 'on_hold' && s.stage !== 'on_hold') return false;
    const needle = q.trim().toLowerCase();
    return !needle || [s.name, s.category, s.nextStep, s.orderEmail, s.notes, ...(s.contacts || []).map(c => `${c.name} ${c.email}`)]
      .join(' ').toLowerCase().includes(needle);
  });

  return (
    <div>
      <PageHeader kicker="Vendor management" title="Suppliers"
        subtitle="Every supplier's status, ordering rules, contacts and track record"
        actions={<>
          <ImportButton onDone={r => { setError(''); setImported(r); load(); }} onError={setError} />
          <Button primary onClick={() => setCreating(true)}>Add supplier</Button>
        </>} />

      {imported && (
        <div style={{ marginBottom: 16 }}>
          <Notice tone="ok">Imported: {imported.created} new, {imported.updated} updated. Suppliers are matched by name, so importing again updates them.</Notice>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, marginBottom: 20 }}>
        {[
          { key: 'me', label: 'Needs you', value: counts.me, color: 'var(--amber)' },
          { key: 'supplier', label: 'Waiting on supplier', value: counts.supplier, color: 'var(--blue)' },
          { key: 'active', label: 'Active accounts', value: counts.active, color: 'var(--brand)' },
          { key: 'on_hold', label: 'On hold', value: counts.on_hold },
          { key: null, label: 'Open claims', value: counts.openClaims, color: counts.openClaims ? 'var(--red)' : undefined },
        ].map(k => (
          <button key={k.label} className="card" onClick={() => k.key && setFilter(k.key)}
            style={{ padding: '14px 16px', textAlign: 'left', cursor: k.key ? 'pointer' : 'default' }}>
            <p style={{ fontFamily: 'var(--font-mono)', fontSize: 24, fontWeight: 700, color: k.color || 'var(--text)' }}>{k.value}</p>
            <p style={{ fontSize: 12, color: 'var(--text-2)' }}>{k.label}</p>
          </button>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
        <Input placeholder="Search supplier, contact, note…" value={q} onChange={e => setQ(e.target.value)} style={{ flex: '1 1 240px', width: 'auto' }} />
        {FILTERS.map(f => (
          <button key={f.key} onClick={() => setFilter(f.key)}
            style={{ padding: '6px 12px', borderRadius: 999, fontSize: 12, fontWeight: 600, cursor: 'pointer',
              background: filter === f.key ? 'var(--text)' : 'var(--surface-2)', color: filter === f.key ? 'var(--bg)' : 'var(--text-2)',
              border: '1px solid var(--border)' }}>
            {f.label}
          </button>
        ))}
      </div>

      {error && <Notice tone="error">{error}</Notice>}

      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>
            {['Supplier', 'Status', 'Next step', 'How to order', 'Minimum', 'Timing', 'Track record'].map(h => <th key={h} style={th}>{h}</th>)}
          </tr></thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={7} style={{ ...td, textAlign: 'center', color: 'var(--text-3)', padding: 40 }}>Loading…</td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={7} style={{ ...td, textAlign: 'center', color: 'var(--text-3)', padding: 40 }}>
                {suppliers.length ? 'No supplier matches.' : 'No suppliers yet. Add one, or import your list.'}
              </td></tr>
            ) : rows.map(s => {
              const stage = STAGES[s.stage] || STAGES.onboarding;
              const missing = s.stage === 'active' ? gaps(s) : [];
              return (
                <tr key={s.id} onClick={() => setOpenId(s.id)} style={{ cursor: 'pointer' }}>
                  <td style={td}>
                    <p style={{ fontWeight: 600 }}>{s.name}</p>
                    <p style={{ fontSize: 11, color: 'var(--text-3)' }}>{s.category || '—'}</p>
                  </td>
                  <td style={td}>
                    <Pill {...stage} />
                    {s.stage === 'onboarding' && (
                      <p style={{ fontSize: 11, color: s.waitingOn === 'me' ? 'var(--amber)' : 'var(--text-3)', marginTop: 4 }}>
                        {s.waitingOn === 'me' ? 'Needs you' : s.waitingOn === 'supplier' ? 'Waiting on them' : ''}
                      </p>
                    )}
                  </td>
                  <td style={{ ...td, maxWidth: 320, color: 'var(--text-2)' }}>
                    {s.nextStep || '—'}
                    {missing.length > 0 && <p style={{ fontSize: 11, color: 'var(--amber)', marginTop: 4 }}>Missing: {missing.join(', ')}</p>}
                  </td>
                  <td style={{ ...td, fontSize: 12, color: 'var(--text-2)' }}>{howToOrder(s)}</td>
                  <td style={{ ...td, fontSize: 12, color: 'var(--text-2)' }}>{minimum(s)}</td>
                  <td style={{ ...td, fontSize: 12, color: 'var(--text-2)' }}>{timing(s)}</td>
                  <td style={{ ...td, fontSize: 12, color: 'var(--text-2)', whiteSpace: 'nowrap' }}>
                    {s.score.orders ? (
                      <>
                        {s.score.orders} orders
                        {s.score.fillRate != null && <> · {Math.round(s.score.fillRate * 100)}% filled</>}
                        {s.score.onTimeRate != null && <> · {Math.round(s.score.onTimeRate * 100)}% on time</>}
                      </>
                    ) : '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {openId && <SupplierDrawer id={openId} suppliers={suppliers} onClose={() => setOpenId(null)} onChanged={load} />}
      {creating && <NewSupplier onClose={() => setCreating(false)} onCreated={id => { setCreating(false); load(); setOpenId(id); }} />}
    </div>
  );
}

// Bulk import from a JSON file: { suppliers: [...] } in the /api/suppliers/import format
function ImportButton({ onDone, onError }) {
  const [busy, setBusy] = useState(false);
  const pick = async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    try {
      const body = JSON.parse(await file.text());
      onDone(await apiJson('/api/suppliers/import', { method: 'POST', body: Array.isArray(body) ? { suppliers: body } : body }));
    } catch (err) {
      onError(err instanceof SyntaxError ? 'That file is not valid JSON.' : err.message);
    }
    setBusy(false);
  };
  return (
    <label style={{ padding: '9px 16px', borderRadius: 10, fontSize: 13, fontWeight: 600, cursor: 'pointer', background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
      {busy ? 'Importing…' : 'Import list'}
      <input type="file" accept=".json,application/json" onChange={pick} style={{ display: 'none' }} disabled={busy} />
    </label>
  );
}

function NewSupplier({ onClose, onCreated }) {
  const [name, setName] = useState('');
  const [category, setCategory] = useState('');
  const [err, setErr] = useState('');
  const save = async () => {
    try {
      const s = await apiJson('/api/suppliers', { method: 'POST', body: { name, category } });
      onCreated(s.id);
    } catch (e) { setErr(e.message); }
  };
  return (
    <Drawer title="Add supplier" onClose={onClose} width={480}>
      <div style={{ display: 'grid', gap: 12, marginTop: 12 }}>
        <Field label="Supplier name"><Input value={name} onChange={e => setName(e.target.value)} autoFocus /></Field>
        <Field label="Category"><Input value={category} onChange={e => setCategory(e.target.value)} placeholder="Grocery, Beverages, Tobacco…" /></Field>
        {err && <Notice tone="error">{err}</Notice>}
        <div><Button primary disabled={!name.trim()} onClick={save}>Create</Button></div>
      </div>
    </Drawer>
  );
}

function SupplierDrawer({ id, suppliers, onClose, onChanged }) {
  const [s, setS] = useState(null);
  const [form, setForm] = useState(null);
  const [msg, setMsg] = useState(null);
  const [note, setNote] = useState('');

  const load = async () => {
    const data = await apiJson(`/api/suppliers/${id}`);
    setS(data);
    setForm({
      ...data,
      contacts: data.contacts?.length ? data.contacts : [],
      forms: data.forms || {},
      deliveryWeekdays: data.deliveryWeekdays || [],
      orderWeekdays: data.orderWeekdays || [],
    });
  };
  useEffect(() => { load().catch(e => setMsg({ tone: 'error', text: e.message })); }, [id]);

  if (!form) return <Drawer title="Loading…" onClose={onClose}>{msg && <Notice tone={msg.tone}>{msg.text}</Notice>}</Drawer>;

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const num = v => (v === '' || v == null ? null : Number(v));

  const save = async () => {
    try {
      const { id: _id, createdAt, updatedAt, score, productCount, log, products, orders, ...body } = form;
      body.leadDays = num(body.leadDays) == null ? null : Math.round(num(body.leadDays));
      body.minOrderAmount = num(body.minOrderAmount);
      body.sortOrder = num(body.sortOrder) ?? 999;
      body.contacts = body.contacts.filter(c => c.name || c.email || c.phone);
      await apiJson(`/api/suppliers/${id}`, { method: 'PATCH', body });
      setMsg({ tone: 'ok', text: 'Saved' });
      await load(); onChanged();
    } catch (e) { setMsg({ tone: 'error', text: e.message }); }
  };

  const addNote = async () => {
    if (!note.trim()) return;
    await apiJson(`/api/suppliers/${id}/log`, { method: 'POST', body: { text: note } });
    setNote(''); load();
  };

  const distributors = suppliers.filter(x => x.id !== id).map(x => ({ value: x.id, label: x.name }));
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 };

  return (
    <Drawer title={s.name} subtitle={[s.category, s.viaSupplierId && `Bought through ${suppliers.find(x => x.id === s.viaSupplierId)?.name || 'distributor'}`].filter(Boolean).join(' · ')} onClose={onClose}>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', margin: '10px 0' }}>
        {[
          ['Orders', s.score.orders],
          ['Fill rate', s.score.fillRate == null ? '—' : `${Math.round(s.score.fillRate * 100)}%`],
          ['On time', s.score.onTimeRate == null ? '—' : `${Math.round(s.score.onTimeRate * 100)}%`],
          ['Open claims', s.score.openClaims ? `${s.score.openClaims} · ${CAD(s.score.openClaimAmount)}` : '0'],
          ['Products', s.productCount],
        ].map(([l, v]) => (
          <div key={l} style={{ padding: '8px 12px', borderRadius: 10, background: 'var(--surface-2)', minWidth: 90 }}>
            <p style={{ fontSize: 10, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{l}</p>
            <p style={{ fontFamily: 'var(--font-mono)', fontWeight: 700 }}>{v}</p>
          </div>
        ))}
      </div>

      <SectionTitle>Status</SectionTitle>
      <div style={grid}>
        <Field label="Stage">
          <Select value={form.stage} onChange={e => set('stage', e.target.value)}
            options={Object.entries(STAGES).map(([value, { label }]) => ({ value, label }))} />
        </Field>
        <Field label="Waiting on">
          <Select value={form.waitingOn} onChange={e => set('waitingOn', e.target.value)}
            options={[{ value: 'me', label: 'Me' }, { value: 'supplier', label: 'Supplier' }, { value: 'none', label: 'Nobody' }]} />
        </Field>
        <Field label="Category"><Input value={form.category || ''} onChange={e => set('category', e.target.value)} /></Field>
        <Field label="Next step" wide><TextArea rows={2} value={form.nextStep || ''} onChange={e => set('nextStep', e.target.value)} /></Field>
      </div>

      <SectionTitle>Ordering</SectionTitle>
      <div style={grid}>
        <Field label="Order by">
          <Select value={form.orderMethod} onChange={e => set('orderMethod', e.target.value)}
            options={[{ value: 'email', label: 'Email (sent by the app)' }, { value: 'portal', label: 'Online portal' }, { value: 'phone', label: 'Phone / text' }, { value: 'none', label: 'Not set' }]} />
        </Field>
        <Field label="Order email"><Input type="email" value={form.orderEmail || ''} onChange={e => set('orderEmail', e.target.value)} /></Field>
        <Field label="CC on orders"><Input value={form.orderCc || ''} onChange={e => set('orderCc', e.target.value)} placeholder="comma-separated" /></Field>
        <Field label="Portal link"><Input value={form.portalUrl || ''} onChange={e => set('portalUrl', e.target.value)} placeholder="https://…" /></Field>
        <Field label="Phone"><Input value={form.phone || ''} onChange={e => set('phone', e.target.value)} /></Field>
        <Field label="Account #"><Input value={form.accountNumber || ''} onChange={e => set('accountNumber', e.target.value)} /></Field>
        <Field label="Minimum order">
          <div style={{ display: 'flex', gap: 6 }}>
            <Input type="number" min="0" step="0.01" value={form.minOrderAmount ?? ''} onChange={e => set('minOrderAmount', e.target.value)} style={{ flex: 1 }} />
            <Select value={form.minOrderUnit || 'CAD'} onChange={e => set('minOrderUnit', e.target.value)} options={['CAD', 'cases', 'units']} style={{ width: 90 }} />
          </div>
        </Field>
        <Field label="Minimum — details"><Input value={form.minOrderNote || ''} onChange={e => set('minOrderNote', e.target.value)} placeholder="e.g. $450 for free delivery" /></Field>
        <Field label="Lead time (business days)"><Input type="number" min="0" value={form.leadDays ?? ''} onChange={e => set('leadDays', e.target.value)} /></Field>
        <Field label="Order cut-off" hint="Orders after this time count as next day"><Input type="time" value={form.cutoffTime || ''} onChange={e => set('cutoffTime', e.target.value)} /></Field>
        <Field label="Delivery days" wide hint="Leave empty if they deliver any business day">
          <DayPicker value={form.deliveryWeekdays} onChange={v => set('deliveryWeekdays', v)} />
        </Field>
        <Field label="Order days" wide hint="The app prepares this supplier's order on these mornings (needs automatic drafts on in Purchasing → Settings)">
          <DayPicker value={form.orderWeekdays} onChange={v => set('orderWeekdays', v)} />
        </Field>
        <Field label="When the order is prepared" wide>
          <Select value={String(!!form.autoSend)} onChange={e => set('autoSend', e.target.value === 'true')}
            options={[{ value: 'false', label: 'Wait for my approval (recommended)' }, { value: 'true', label: 'Send automatically — no approval' }]} />
        </Field>
        <Field label="Ordering notes" wide><TextArea rows={2} value={form.orderNote || ''} onChange={e => set('orderNote', e.target.value)} /></Field>
        <Field label="Bought through (distributor)">
          <Select value={form.viaSupplierId || ''} onChange={e => set('viaSupplierId', e.target.value || null)}
            options={[{ value: '', label: '— buys direct —' }, ...distributors]} />
        </Field>
      </div>

      <SectionTitle>Payment &amp; tax</SectionTitle>
      <div style={grid}>
        <Field label="Payment terms"><Input value={form.paymentTerms || ''} onChange={e => set('paymentTerms', e.target.value)} placeholder="Net 30, COD, prepaid…" /></Field>
        <Field label="Accepts credit card">
          <Select value={form.acceptsCard == null ? '' : String(form.acceptsCard)} onChange={e => set('acceptsCard', e.target.value === '' ? null : e.target.value === 'true')}
            options={[{ value: '', label: 'Unknown' }, { value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }]} />
        </Field>
        <Field label="Supplier GST #"><Input value={form.gstNumber || ''} onChange={e => set('gstNumber', e.target.value)} /></Field>
        <Field label="Supplier QST #"><Input value={form.qstNumber || ''} onChange={e => set('qstNumber', e.target.value)} /></Field>
      </div>

      <SectionTitle>Account forms</SectionTitle>
      <div style={grid}>
        {FORM_KEYS.map(f => (
          <Field key={f.key} label={f.label}>
            <Select value={form.forms[f.key] || 'n/a'} onChange={e => set('forms', { ...form.forms, [f.key]: e.target.value })} options={FORM_STATES} />
          </Field>
        ))}
      </div>

      <SectionTitle>Contacts</SectionTitle>
      <div style={{ display: 'grid', gap: 8 }}>
        {form.contacts.map((c, i) => (
          <div key={i} style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr 1.4fr 1fr auto', gap: 6 }}>
            {['name', 'role', 'email', 'phone'].map(k => (
              <Input key={k} placeholder={k} value={c[k] || ''}
                onChange={e => set('contacts', form.contacts.map((x, j) => j === i ? { ...x, [k]: e.target.value } : x))} />
            ))}
            <Button small onClick={() => set('contacts', form.contacts.filter((_, j) => j !== i))}>✕</Button>
          </div>
        ))}
        <div><Button small onClick={() => set('contacts', [...form.contacts, { name: '', role: '', email: '', phone: '' }])}>Add contact</Button></div>
      </div>

      <SectionTitle>Notes</SectionTitle>
      <TextArea value={form.notes || ''} onChange={e => set('notes', e.target.value)} />

      <div style={{ display: 'flex', gap: 10, alignItems: 'center', margin: '16px 0', position: 'sticky', bottom: 0, background: 'var(--surface)', padding: '10px 0' }}>
        <Button primary onClick={save}>Save changes</Button>
        {msg && <span style={{ fontSize: 12, color: msg.tone === 'error' ? 'var(--red)' : 'var(--brand)' }}>{msg.text}</span>}
      </div>

      <ProductLinks supplierId={id} products={s.products} onChanged={() => { load(); onChanged(); }} />

      <SectionTitle>Recent orders</SectionTitle>
      {s.orders.length ? s.orders.map(o => (
        <div key={o.id} style={{ display: 'flex', gap: 10, fontSize: 12, padding: '6px 0', borderBottom: '1px solid var(--border)' }}>
          <b style={{ fontFamily: 'var(--font-mono)' }}>{o.poNumber}</b>
          <span style={{ color: 'var(--text-3)' }}>{fmtDate(o.sentAt)}</span>
          <span style={{ flex: 1 }}>{CAD(o.total)}</span>
          <Pill {...(ORDER_STATUS[o.status] || ORDER_STATUS.draft)} />
        </div>
      )) : <p style={{ fontSize: 12, color: 'var(--text-3)' }}>No orders yet.</p>}

      <SectionTitle>History</SectionTitle>
      <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
        <Input placeholder="Add a note (call, reply, promise…)" value={note} onChange={e => setNote(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && addNote()} style={{ flex: 1 }} />
        <Button onClick={addNote}>Add</Button>
      </div>
      {s.log.length ? s.log.map(l => (
        <div key={l.id} style={{ fontSize: 12, padding: '5px 0 5px 10px', borderLeft: '2px solid var(--border)', marginBottom: 4 }}>
          <span style={{ color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>{fmtDate(l.createdAt)}</span> {l.text}
        </div>
      )) : <p style={{ fontSize: 12, color: 'var(--text-3)' }}>No history yet.</p>}
    </Drawer>
  );
}

function DayPicker({ value, onChange }) {
  return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {WEEKDAYS.map((d, i) => {
        const on = value.includes(i);
        return (
          <button key={d} type="button" onClick={() => onChange(on ? value.filter(x => x !== i) : [...value, i].sort())}
            style={{ padding: '6px 10px', borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: 'pointer',
              background: on ? 'var(--brand)' : 'var(--surface-2)', color: on ? '#fff' : 'var(--text-2)', border: '1px solid var(--border)' }}>
            {d}
          </button>
        );
      })}
    </div>
  );
}

function ProductLinks({ supplierId, products, onChanged }) {
  const [all, setAll] = useState(null);
  const [adding, setAdding] = useState({ productId: '', supplierSku: '', casePack: 1, caseCost: '' });
  const [csv, setCsv] = useState('');
  const [msg, setMsg] = useState(null);

  useEffect(() => { apiJson('/api/products').then(setAll).catch(() => setAll([])); }, []);

  const link = async (productId, data) => {
    try {
      await apiJson(`/api/suppliers/${supplierId}/products/${productId}`, { method: 'PUT', body: data });
      setMsg(null); onChanged();
    } catch (e) { setMsg({ tone: 'error', text: e.message }); }
  };
  const unlink = async productId => {
    await apiJson(`/api/suppliers/${supplierId}/products/${productId}`, { method: 'DELETE' });
    onChanged();
  };
  const importCsv = async () => {
    try {
      const r = await apiJson(`/api/suppliers/${supplierId}/products/import`, { method: 'POST', body: { csv } });
      setMsg({ tone: r.missing.length ? 'warn' : 'ok', text: `Linked ${r.linked} products${r.missing.length ? ` · not found: ${r.missing.join(', ')}` : ''}` });
      setCsv(''); onChanged();
    } catch (e) { setMsg({ tone: 'error', text: e.message }); }
  };

  const linkedIds = new Set(products.map(p => p.productId));
  const options = (all || []).filter(p => !linkedIds.has(p.id));

  return (
    <>
      <SectionTitle>Products from this supplier ({products.length})</SectionTitle>
      <p style={{ fontSize: 12, color: 'var(--text-3)', marginBottom: 8 }}>
        Purchasing uses these to build orders: case pack rounds quantities up to full cases, case cost prices the order.
      </p>
      {products.length > 0 && (
        <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: 10 }}>
          <thead><tr>{['Product', 'Their SKU', 'Case pack', 'Case cost', 'Primary', ''].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
          <tbody>
            {products.map(p => (
              <tr key={p.productId}>
                <td style={td}>{p.name}<p style={{ fontSize: 11, color: 'var(--text-3)' }}>{p.sku}</p></td>
                <td style={td}><Input defaultValue={p.supplierSku || ''} onBlur={e => e.target.value !== (p.supplierSku || '') && link(p.productId, { ...p, supplierSku: e.target.value })} /></td>
                <td style={td}><Input type="number" min="1" defaultValue={p.casePack} onBlur={e => +e.target.value !== p.casePack && link(p.productId, { ...p, casePack: e.target.value })} style={{ width: 70 }} /></td>
                <td style={td}><Input type="number" min="0" step="0.01" defaultValue={p.caseCost ?? ''} onBlur={e => e.target.value !== String(p.caseCost ?? '') && link(p.productId, { ...p, caseCost: e.target.value })} style={{ width: 90 }} /></td>
                <td style={td}><input type="checkbox" checked={p.isPrimary} onChange={e => link(p.productId, { ...p, isPrimary: e.target.checked })} /></td>
                <td style={td}><Button small onClick={() => unlink(p.productId)}>Remove</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 80px 100px auto', gap: 6, alignItems: 'end' }}>
        <Field label="Add product">
          <Select value={adding.productId} onChange={e => setAdding({ ...adding, productId: e.target.value })}
            options={[{ value: '', label: all ? 'Choose a product…' : 'Loading…' }, ...options.map(p => ({ value: p.id, label: `${p.name} (${p.sku})` }))]} />
        </Field>
        <Field label="Their SKU"><Input value={adding.supplierSku} onChange={e => setAdding({ ...adding, supplierSku: e.target.value })} /></Field>
        <Field label="Case pack"><Input type="number" min="1" value={adding.casePack} onChange={e => setAdding({ ...adding, casePack: e.target.value })} /></Field>
        <Field label="Case cost"><Input type="number" min="0" step="0.01" value={adding.caseCost} onChange={e => setAdding({ ...adding, caseCost: e.target.value })} /></Field>
        <Button disabled={!adding.productId} onClick={async () => { await link(adding.productId, adding); setAdding({ productId: '', supplierSku: '', casePack: 1, caseCost: '' }); }}>Link</Button>
      </div>
      <details style={{ marginTop: 10 }}>
        <summary style={{ fontSize: 12, color: 'var(--text-2)', cursor: 'pointer' }}>Import a price list (CSV)</summary>
        <p style={{ fontSize: 11, color: 'var(--text-3)', margin: '6px 0' }}>Columns: sku (your product SKU), supplier_sku, case_pack, case_cost</p>
        <TextArea rows={4} value={csv} onChange={e => setCsv(e.target.value)} placeholder={'sku,supplier_sku,case_pack,case_cost\nKM-001,ABC123,12,18.50'} style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }} />
        <div style={{ marginTop: 6 }}><Button small disabled={!csv.trim()} onClick={importCsv}>Import</Button></div>
      </details>
      {msg && <div style={{ marginTop: 8 }}><Notice tone={msg.tone}>{msg.text}</Notice></div>}
    </>
  );
}
