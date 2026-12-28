'use client';
// Opened from the morning "orders ready" email — no login; the link's token authorizes it.
import { useEffect, useState } from 'react';
import { CAD, Button, Notice, Pill, ORDER_STATUS } from '../../components/SupplierUI';

async function call(token, method) {
  const r = await fetch(`/api/public/approvals/${encodeURIComponent(token)}`, { method, headers: { 'content-type': 'application/json' } });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
  return data;
}

export default function ApprovePage() {
  const [token, setToken] = useState(null);
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [results, setResults] = useState(null);

  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('t');
    setToken(t);
    if (!t) { setError('This link is incomplete. Open it again from the email.'); return; }
    call(t, 'GET').then(setInfo).catch(e => setError(e.message));
  }, []);

  const approve = async () => {
    setSending(true);
    try { setResults((await call(token, 'POST')).results); }
    catch (e) { setError(e.message); }
    setSending(false);
  };

  const drafts = info?.orders.filter(o => o.status === 'draft') || [];
  const total = drafts.reduce((s, o) => s + o.total, 0);

  return (
    <div style={{ maxWidth: 520, margin: '0 auto', padding: '8px 0' }}>
      <p style={{ fontFamily: 'var(--font-mono)', fontSize: 10, color: 'var(--text-3)', letterSpacing: '0.12em', textTransform: 'uppercase' }}>
        {info?.storeName || 'KaleMart'} · supplier orders
      </p>
      <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 34, fontStyle: 'italic', margin: '4px 0 18px' }}>Approve orders</h1>

      {error && <Notice tone="error">{error}</Notice>}
      {!info && !error && <p style={{ color: 'var(--text-3)', fontSize: 13 }}>Loading…</p>}

      {info && !results && (
        <>
          <div className="card" style={{ padding: 0, marginBottom: 16 }}>
            {info.orders.map(o => (
              <div key={o.id} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '12px 14px', borderBottom: '1px solid var(--border)' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <p style={{ fontWeight: 600 }}>{o.supplierName}</p>
                  <p style={{ fontSize: 12, color: 'var(--text-3)' }}>
                    {o.poNumber} · {o.lines} item{o.lines === 1 ? '' : 's'}{o.expectedDate ? ` · arrives ~${o.expectedDate}` : ''}
                    {o.orderMethod !== 'email' ? ' · finish on their portal' : ''}
                  </p>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <p style={{ fontFamily: 'var(--font-mono)', fontWeight: 700 }}>{o.total ? CAD(o.total) : '—'}</p>
                  {o.status !== 'draft' && <Pill {...(ORDER_STATUS[o.status] || ORDER_STATUS.draft)} />}
                </div>
              </div>
            ))}
          </div>
          {info.usedAt ? <Notice tone="ok">These orders were already approved.</Notice>
            : info.expired ? <Notice tone="warn">This link expired at the cut-off. Open the app to order.</Notice>
            : drafts.length === 0 ? <Notice>Nothing left to approve — these orders were sent or cancelled from the app.</Notice>
            : (
              <>
                <Button primary disabled={sending} onClick={approve}>
                  {sending ? 'Sending…' : `Approve and send ${drafts.length} order${drafts.length === 1 ? '' : 's'}${total ? ` · ${CAD(total)}` : ''}`}
                </Button>
                <p style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 10 }}>
                  To change quantities first, open Purchasing → Orders in the app. Orders not approved are cancelled at their cut-off.
                </p>
              </>
            )}
        </>
      )}

      {results && (
        <div style={{ display: 'grid', gap: 8 }}>
          <Notice tone={results.some(r => r.error) ? 'warn' : 'ok'}>
            {results.filter(r => !r.error).length} of {results.length} orders sent.
          </Notice>
          {results.map(r => (
            <div key={r.poId} className="card" style={{ padding: '10px 14px', fontSize: 13 }}>
              <b>{r.supplierName}</b> · {r.poNumber}
              <p style={{ fontSize: 12, color: r.error ? 'var(--red)' : 'var(--text-2)', marginTop: 2 }}>
                {r.error || (r.sentVia === 'email' ? `Emailed to ${r.sentTo}` : r.sentVia === 'log' ? 'Recorded (email not connected)' : 'Finish it on their portal from the app')}
              </p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
