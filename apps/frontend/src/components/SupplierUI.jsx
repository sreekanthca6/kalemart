'use client';
// Small shared building blocks for the Suppliers and Purchasing pages

export const CAD = n =>
  n == null ? '—' : `$${Number(n).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const fmtDate = d => (d ? String(d).slice(0, 10) : '—');

export const STAGES = {
  onboarding: { label: 'Onboarding', color: 'var(--amber)', bg: 'var(--amber-dim)' },
  active:     { label: 'Active',     color: 'var(--brand)', bg: 'var(--brand-dim)' },
  on_hold:    { label: 'On hold',    color: 'var(--text-2)', bg: 'var(--surface-3)' },
  inactive:   { label: 'Inactive',   color: 'var(--text-3)', bg: 'var(--surface-2)' },
};

export const ORDER_STATUS = {
  draft:     { label: 'Draft',          color: 'var(--text-2)', bg: 'var(--surface-3)' },
  sent:      { label: 'Sent',           color: 'var(--blue)',   bg: 'var(--blue-dim)' },
  to_place:  { label: 'Place on portal', color: 'var(--amber)', bg: 'var(--amber-dim)' },
  received:  { label: 'Received',       color: 'var(--brand)',  bg: 'var(--brand-dim)' },
  closed:    { label: 'Closed',         color: 'var(--text-3)', bg: 'var(--surface-2)' },
  cancelled: { label: 'Cancelled',      color: 'var(--text-3)', bg: 'var(--surface-2)' },
};

export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function Pill({ label, color = 'var(--text-2)', bg = 'var(--surface-3)' }) {
  return (
    <span style={{ display: 'inline-block', padding: '2px 9px', borderRadius: 999, fontSize: 11, fontWeight: 600, color, background: bg, whiteSpace: 'nowrap' }}>
      {label}
    </span>
  );
}

export function PageHeader({ kicker, title, subtitle, actions }) {
  return (
    <div style={{ display: 'flex', gap: 16, alignItems: 'flex-end', justifyContent: 'space-between', flexWrap: 'wrap', marginBottom: 24 }}>
      <div>
        <p style={{ fontFamily: 'var(--font-mono)', fontSize: 10, fontWeight: 500, color: 'var(--text-3)', letterSpacing: '0.12em', textTransform: 'uppercase', marginBottom: 6 }}>{kicker}</p>
        <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 38, fontWeight: 400, fontStyle: 'italic', color: 'var(--text)', lineHeight: 1 }}>{title}</h1>
        {subtitle && <p style={{ fontSize: 13, color: 'var(--text-2)', marginTop: 6 }}>{subtitle}</p>}
      </div>
      {actions && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>{actions}</div>}
    </div>
  );
}

export function Button({ children, primary, danger, small, disabled, onClick, type = 'button', title }) {
  return (
    <button type={type} onClick={onClick} disabled={disabled} title={title}
      style={{
        padding: small ? '5px 10px' : '9px 16px', borderRadius: 10, fontSize: small ? 12 : 13, fontWeight: 600,
        cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1,
        background: primary ? 'var(--brand)' : danger ? 'var(--red-dim)' : 'var(--surface-2)',
        color: primary ? '#fff' : danger ? 'var(--red)' : 'var(--text)',
        border: primary ? '1px solid var(--brand)' : '1px solid var(--border)',
      }}>
      {children}
    </button>
  );
}

const inputStyle = {
  width: '100%', padding: '8px 10px', borderRadius: 8, fontSize: 13,
  background: 'var(--surface-2)', color: 'var(--text)', border: '1px solid var(--border)', outline: 'none',
};

export function Field({ label, hint, wide, children }) {
  return (
    <label style={{ display: 'grid', gap: 4, gridColumn: wide ? '1 / -1' : undefined }}>
      <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-2)' }}>{label}</span>
      {children}
      {hint && <span style={{ fontSize: 11, color: 'var(--text-3)' }}>{hint}</span>}
    </label>
  );
}

export function Input(props) {
  return <input {...props} style={{ ...inputStyle, ...props.style }} />;
}

export function Select({ options, ...props }) {
  return (
    <select {...props} style={{ ...inputStyle, ...props.style }}>
      {options.map(o => typeof o === 'string'
        ? <option key={o} value={o}>{o}</option>
        : <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  );
}

export function TextArea(props) {
  return <textarea rows={3} {...props} style={{ ...inputStyle, resize: 'vertical', ...props.style }} />;
}

export function SectionTitle({ children }) {
  return (
    <p style={{ fontFamily: 'var(--font-mono)', fontSize: 10, fontWeight: 600, color: 'var(--text-3)', letterSpacing: '0.1em', textTransform: 'uppercase', margin: '18px 0 10px' }}>
      {children}
    </p>
  );
}

export function Drawer({ title, subtitle, onClose, children, width = 720 }) {
  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'rgba(0,0,0,0.55)', display: 'flex', justifyContent: 'flex-end' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ width: `min(${width}px, 100vw)`, height: '100%', overflowY: 'auto', background: 'var(--surface)', borderLeft: '1px solid var(--border)', padding: 24 }}>
        <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', marginBottom: 8 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 style={{ fontFamily: 'var(--font-display)', fontStyle: 'italic', fontSize: 28, lineHeight: 1.1 }}>{title}</h2>
            {subtitle && <p style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 4 }}>{subtitle}</p>}
          </div>
          <Button small onClick={onClose}>Close</Button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Notice({ tone = 'info', children }) {
  const tones = {
    info:  { color: 'var(--text-2)', bg: 'var(--surface-2)' },
    warn:  { color: 'var(--amber)',  bg: 'var(--amber-dim)' },
    error: { color: 'var(--red)',    bg: 'var(--red-dim)' },
    ok:    { color: 'var(--brand)',  bg: 'var(--brand-dim)' },
  };
  const t = tones[tone];
  return <div style={{ padding: '10px 14px', borderRadius: 10, fontSize: 12, color: t.color, background: t.bg, lineHeight: 1.5 }}>{children}</div>;
}

export const th = { textAlign: 'left', padding: '8px 10px', fontSize: 11, fontWeight: 600, color: 'var(--text-3)', borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap' };
export const td = { padding: '10px', fontSize: 13, borderBottom: '1px solid var(--border)', verticalAlign: 'top' };
