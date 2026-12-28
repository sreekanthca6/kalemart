// Public privacy notice — linked from the Google sign-in screen when a store connects Gmail
export const metadata = { title: 'Privacy — KaleMart Purchasing' };

const h2 = { fontSize: 16, fontWeight: 600, margin: '22px 0 6px' };
const p = { fontSize: 14, color: 'var(--text-2)', lineHeight: 1.6 };

export default function PrivacyPage() {
  return (
    <div style={{ maxWidth: 720, margin: '0 auto', padding: '8px 0 40px' }}>
      <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 34, fontStyle: 'italic' }}>Privacy</h1>
      <p style={{ ...p, marginTop: 8 }}>KaleMart Purchasing helps a store order from its suppliers. This page explains what it does with a connected Gmail account.</p>

      <h2 style={h2}>What the app accesses</h2>
      <p style={p}>
        When a store connects its Gmail, the app asks Google for two permissions only: to <b>send</b> email, and to <b>read</b> email.
        It cannot delete, move, label or change any message.
      </p>

      <h2 style={h2}>How it is used</h2>
      <p style={p}>
        The app sends the store&apos;s purchase orders, reminders and claims to its suppliers from the store&apos;s address.
        It reads only messages from the store&apos;s own supplier addresses, to record order confirmations and supplier invoices.
        Other messages are skipped: their content is not stored. Supplier emails and invoice PDFs may be processed by an AI
        model (Anthropic Claude) solely to extract order status and invoice amounts.
      </p>

      <h2 style={h2}>Storage and sharing</h2>
      <p style={p}>
        The access token is stored encrypted. Supplier replies are summarized and invoices are kept with the store&apos;s records.
        Data is never sold, never used for advertising, and never shared except with the AI provider for the processing above.
        Use of information received from Google APIs adheres to the Google API Services User Data Policy, including the Limited Use requirements.
      </p>

      <h2 style={h2}>Disconnecting</h2>
      <p style={p}>
        The store can disconnect Gmail at any time under Purchasing → Settings, or remove access at myaccount.google.com/permissions.
        Disconnecting revokes the access token immediately.
      </p>
    </div>
  );
}
