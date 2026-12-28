// The store's Gmail, connected with "Sign in with Google" (OAuth). Works for Workspace
// accounts whose admin disabled app passwords/IMAP: everything goes through the Gmail API.
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const { queryAsTenant, currentTenantId } = require('../db/tenantQuery');
const { logEvent } = require('../observability/log');

const CLIENT_ID     = process.env.GOOGLE_OAUTH_CLIENT_ID || '';
const CLIENT_SECRET = process.env.GOOGLE_OAUTH_CLIENT_SECRET || '';
const APP_URL       = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
const REDIRECT_URI  = `${APP_URL}/api/public/gmail/callback`;
// Least access that does the job: send mail, and read (never change or delete) mail
const SCOPES = ['https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.readonly'];
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

const configured = () => !!(CLIENT_ID && CLIENT_SECRET && config.jwtSecret);

// ── Refresh token encryption (AES-256-GCM, key derived from the app secret) ──

const key = () => Buffer.from(crypto.hkdfSync('sha256', config.jwtSecret, 'kalemart', 'gmail-refresh-token', 32));

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}

function decrypt(blob) {
  const raw = Buffer.from(blob, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

// ── Connecting ───────────────────────────────────────────────────────────────

function authUrl(tenantId) {
  const state = jwt.sign({ t: tenantId, p: 'gmail' }, config.jwtSecret, { expiresIn: '15m' });
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code', scope: SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  });
}

// The tenant that started "Connect Gmail" (the state is signed, so it can't be forged)
function tenantFromState(state) {
  const s = jwt.verify(String(state || ''), config.jwtSecret);
  if (s.p !== 'gmail') throw new Error('Invalid state');
  return s.t;
}

async function tokenRequest(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...params }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body.error_description || body.error || `Google token error ${r.status}`), { code: body.error });
  return body;
}

// Called in the tenant's context after Google redirects back
async function saveConnection(code) {
  const tok = await tokenRequest({ code, redirect_uri: REDIRECT_URI, grant_type: 'authorization_code' });
  if (!tok.refresh_token) throw new Error('Google did not grant offline access — please try connecting again');
  const granted = String(tok.scope || '').split(' ');
  const missing = SCOPES.filter(s => !granted.includes(s));
  if (missing.length) throw new Error('Please tick both boxes (send and read email) when connecting');
  const profile = await fetch(`${API}/profile`, { headers: { authorization: `Bearer ${tok.access_token}` } }).then(r => r.json());
  if (!profile.emailAddress) throw new Error('Could not read the Gmail address');
  await queryAsTenant(`
    INSERT INTO mail_accounts (tenant_id, email, refresh_token_enc, status, last_error, connected_at)
    VALUES (current_setting('app.current_tenant_id'), $1, $2, 'connected', NULL, NOW())
    ON CONFLICT (tenant_id) DO UPDATE SET email = EXCLUDED.email, refresh_token_enc = EXCLUDED.refresh_token_enc,
      status = 'connected', last_error = NULL, connected_at = NOW()`, [profile.emailAddress, encrypt(tok.refresh_token)]);
  tokens.set(currentTenantId(), { token: tok.access_token, exp: Date.now() + (tok.expires_in - 60) * 1000 });
  logEvent('gmail_connected', { tenantId: currentTenantId() });
  return profile.emailAddress;
}

async function account() {
  const { rows } = await queryAsTenant('SELECT email, status, last_error, connected_at, refresh_token_enc FROM mail_accounts');
  return rows[0] || null;
}

async function disconnect() {
  const a = await account();
  if (!a) return;
  try {
    await fetch('https://oauth2.googleapis.com/revoke?' + new URLSearchParams({ token: decrypt(a.refresh_token_enc) }), { method: 'POST' });
  } catch { /* already revoked or unreachable — still forget it */ }
  await queryAsTenant('DELETE FROM mail_accounts');
  tokens.delete(currentTenantId());
}

// ── Calling Gmail ────────────────────────────────────────────────────────────

const tokens = new Map(); // tenantId → { token, exp }

async function accessToken() {
  const tenantId = currentTenantId();
  const cached = tokens.get(tenantId);
  if (cached && cached.exp > Date.now()) return cached.token;
  const a = await account();
  if (!a || a.status !== 'connected') throw new Error('Gmail is not connected');
  try {
    const tok = await tokenRequest({ refresh_token: decrypt(a.refresh_token_enc), grant_type: 'refresh_token' });
    tokens.set(tenantId, { token: tok.access_token, exp: Date.now() + (tok.expires_in - 60) * 1000 });
    return tok.access_token;
  } catch (err) {
    if (err.code === 'invalid_grant') {
      // Access was revoked or expired: stop sending and ask the owner to reconnect
      await queryAsTenant("UPDATE mail_accounts SET status = 'reconnect', last_error = $1", [err.message]);
      logEvent('gmail_reconnect_needed', { tenantId, error: err.message });
    }
    throw err;
  }
}

async function api(path, init = {}) {
  const r = await fetch(`${API}/${path}`, {
    ...init, headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json', ...(init.headers || {}) },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`Gmail: ${body.error?.message || r.status}`), { status: r.status === 401 ? 502 : r.status });
  return body;
}

const header = (msg, name) => msg.payload?.headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value || null;

// raw: complete MIME message (Buffer). threadId keeps follow-ups in the same conversation.
async function send(raw, threadId) {
  const sent = await api('messages/send', { method: 'POST', body: JSON.stringify({ raw: raw.toString('base64url'), ...(threadId ? { threadId } : {}) }) });
  // Gmail may assign its own Message-ID; read it back so supplier replies can be matched
  const meta = await api(`messages/${sent.id}?format=metadata&metadataHeaders=Message-ID`);
  return { id: sent.id, threadId: sent.threadId, messageId: header(meta, 'Message-ID') };
}

// Inbox message ids received after a date (newest first, capped)
async function listInbox(since, max = 200) {
  const q = `in:inbox after:${Math.floor(since.getTime() / 1000)}`;
  const ids = [];
  let pageToken;
  do {
    const page = await api(`messages?${new URLSearchParams({ q, maxResults: '100', ...(pageToken ? { pageToken } : {}) })}`);
    ids.push(...(page.messages || []));
    pageToken = page.nextPageToken;
  } while (pageToken && ids.length < max);
  return ids.slice(0, max);
}

async function metadata(id) {
  const m = await api(`messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Message-ID`);
  return { id, threadId: m.threadId, from: header(m, 'From'), messageId: header(m, 'Message-ID') || `gmail-${id}`, date: new Date(Number(m.internalDate)) };
}

async function rawMessage(id) {
  const m = await api(`messages/${id}?format=raw`);
  return Buffer.from(m.raw, 'base64url');
}

module.exports = {
  configured, authUrl, tenantFromState, saveConnection, account, disconnect,
  send, listInbox, metadata, rawMessage, header, encrypt, decrypt, REDIRECT_URI,
};
