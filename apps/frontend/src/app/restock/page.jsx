'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { apiJson } from '../../lib/api';
import { PageHeader, Button, Input, Notice, Pill, th, td } from '../../components/SupplierUI';

// Stock health only — ordering itself happens on Purchasing → Order now
const STATUS = {
  critical: { label: 'Runs out before delivery', color: 'var(--red)',   bg: 'var(--red-dim)' },
  order:    { label: 'Order now',                color: 'var(--amber)', bg: 'var(--amber-dim)' },
  ok:       { label: 'OK',                       color: 'var(--brand)', bg: 'var(--brand-dim)' },
};

export default function RestockPage() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('low');
  const [q, setQ] = useState('');

  useEffect(() => { apiJson('/api/purchasing/stock').then(setData).catch(e => setError(e.message)); }, []);

  const rows = (data?.stock || []).filter(s => {
    if (filter === 'low' && s.status === 'ok') return false;
    if (filter === 'nosupplier' && s.supplierId) return false;
    const n = q.trim().toLowerCase();
    return !n || `${s.name} ${s.sku} ${s.supplierName || ''} ${s.category}`.toLowerCase().includes(n);
  });
  const noSupplier = (data?.stock || []).filter(s => !s.supplierId && s.status !== 'ok').length;

  return (
    <div>
      <PageHeader kicker="Stock health" title="Restock"
        subtitle="What's running low, how many days it lasts, and who supplies it"
        actions={<Link href="/purchasing"><Button primary>Order these →</Button></Link>} />

      {error && <Notice tone="error">{error}</Notice>}

      {data && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12, marginBottom: 18 }}>
          {[
            ['Run out before delivery', data.summary.critical, 'var(--red)'],
            ['Should be ordered', data.summary.order, 'var(--amber)'],
            ['Stocked fine', data.summary.ok, 'var(--brand)'],
            ['Suppliers to order from', data.summary.suppliersToOrder],
          ].map(([label, value, color]) => (
            <div key={label} className="card" style={{ padding: '14px 16px' }}>
              <p style={{ fontFamily: 'var(--font-mono)', fontSize: 24, fontWeight: 700, color: color || 'var(--text)' }}>{value}</p>
              <p style={{ fontSize: 12, color: 'var(--text-2)' }}>{label}</p>
            </div>
          ))}
        </div>
      )}

      {noSupplier > 0 && (
        <div style={{ marginBottom: 14 }}>
          <Notice tone="warn">
            {noSupplier} low product{noSupplier === 1 ? ' has' : 's have'} no supplier, so {noSupplier === 1 ? 'it' : 'they'} can&apos;t be ordered automatically.
            Link {noSupplier === 1 ? 'it' : 'them'} on the <Link href="/suppliers" style={{ textDecoration: 'underline' }}>Suppliers</Link> page.
          </Notice>
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        <Input placeholder="Search product or supplier…" value={q} onChange={e => setQ(e.target.value)} style={{ flex: '1 1 220px', width: 'auto' }} />
        {[['low', 'Low stock'], ['nosupplier', 'No supplier'], ['all', 'All products']].map(([k, l]) => (
          <button key={k} onClick={() => setFilter(k)}
            style={{ padding: '6px 12px', borderRadius: 999, fontSize: 12, fontWeight: 600, cursor: 'pointer', border: '1px solid var(--border)',
              background: filter === k ? 'var(--text)' : 'var(--surface-2)', color: filter === k ? 'var(--bg)' : 'var(--text-2)' }}>
            {l}
          </button>
        ))}
      </div>

      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Product', 'Status', 'In stock', 'Sells / day', 'Days left', 'On order', 'Supplier', 'Next delivery'].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
          <tbody>
            {!data ? <tr><td colSpan={8} style={{ ...td, color: 'var(--text-3)', textAlign: 'center', padding: 30 }}>{error ? '—' : 'Loading…'}</td></tr>
              : !rows.length ? <tr><td colSpan={8} style={{ ...td, color: 'var(--text-3)', textAlign: 'center', padding: 30 }}>Nothing here.</td></tr>
              : rows.map(s => (
                <tr key={s.productId}>
                  <td style={td}>{s.name}<p style={{ fontSize: 11, color: 'var(--text-3)' }}>{s.sku} · {s.category}</p></td>
                  <td style={td}><Pill {...STATUS[s.status]} /></td>
                  <td style={{ ...td, color: s.stock === 0 ? 'var(--red)' : undefined }}>{s.stock}<span style={{ fontSize: 11, color: 'var(--text-3)' }}> / min {s.minQuantity}</span></td>
                  <td style={td}>{s.dailyRate}</td>
                  <td style={td}>{s.daysLeft ?? '—'}</td>
                  <td style={td}>{s.onOrder || '—'}</td>
                  <td style={{ ...td, color: s.supplierName ? undefined : 'var(--amber)' }}>{s.supplierName || 'None linked'}</td>
                  <td style={td}>{s.expectedDate || '—'}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
