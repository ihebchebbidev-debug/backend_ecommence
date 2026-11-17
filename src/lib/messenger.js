// Messenger & Instagram: pure rules shared by the RPCs, the Meta webhook and the worker.
// No database or network imports here, so every rule can be unit tested alone.
import crypto from 'node:crypto';

export const MAX_TEXT = 2000;
/** Instagram refuses text replies of 1,000 characters or more; Messenger allows 2,000. */
export const MAX_TEXT_INSTAGRAM = 1000;
export const maxTextFor = (channel) => (channel === 'instagram' ? MAX_TEXT_INSTAGRAM : MAX_TEXT);
const HOUR = 3_600_000;

/** Platform Meta app settings (server environment only; never sent to clients). */
export function messengerConfig(env = process.env) {
  const appId = String(env.META_APP_ID || '').trim();
  const appSecret = String(env.META_APP_SECRET || '').trim();
  const verifyToken = String(env.MESSENGER_VERIFY_TOKEN || '').trim();
  const publicUrl = String(env.PUBLIC_FUNCTIONS_BASE_URL || env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  return {
    appId, appSecret, verifyToken, publicUrl,
    loginConfigId: String(env.META_LOGIN_CONFIG_ID || '').trim(),
    graphVersion: /^v\d+\.\d+$/.test(String(env.META_GRAPH_VERSION || '')) ? env.META_GRAPH_VERSION : 'v26.0',
    redirectUri: publicUrl ? `${publicUrl}/functions/v1/messenger-oauth` : '',
    available: !!(appId && appSecret && verifyToken && /^https:\/\//.test(publicUrl)),
  };
}
export const graphBase = (cfg) => `https://graph.facebook.com/${cfg.graphVersion}`;

/** Permissions requested at Facebook login (used when no Login for Business configuration is set). */
export const OAUTH_SCOPES = ['pages_show_list', 'pages_messaging', 'pages_manage_metadata', 'pages_read_engagement', 'instagram_basic', 'instagram_manage_messages', 'business_management'];
export const PAGE_FIELDS = ['messages', 'messaging_postbacks', 'message_deliveries', 'message_reads', 'message_echoes', 'messaging_referrals'];

// ── Meta reply window: 24 h free, then 7 days personal reply (HUMAN_AGENT tag), then closed ──
export function replyMode(lastCustomerMessageAt, now = Date.now()) {
  const at = lastCustomerMessageAt ? new Date(lastCustomerMessageAt).getTime() : NaN;
  if (!Number.isFinite(at)) return 'closed';
  const age = Math.max(0, now - at);
  if (age < 24 * HOUR) return 'response';
  if (age < 7 * 24 * HOUR) return 'human_agent';
  return 'closed';
}
/** Graph send body for the current window, or null when Meta forbids replying. */
export function sendBody(recipientId, text, lastCustomerMessageAt, now = Date.now()) {
  const mode = replyMode(lastCustomerMessageAt, now);
  if (mode === 'closed') return null;
  const body = { recipient: { id: String(recipientId) }, message: { text } };
  return mode === 'response' ? { ...body, messaging_type: 'RESPONSE' } : { ...body, messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' };
}

// ── Tunisian phone numbers (same rules as the website and phone app) ──
export function normalizeTnPhone(raw) {
  let d = String(raw || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1); else if (d.startsWith('00')) d = d.slice(2);
  d = d.replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('216')) d = d.slice(3);
  return /^[2345679]\d{7}$/.test(d) ? `+216${d}` : null;
}

// ── Return address after Facebook login ──
/** Seller app pages (configured origins, the storefront origin, Lovable previews) or the phone app scheme. */
export function allowedReturnUrl(raw, env = process.env) {
  let url;
  try { url = new URL(String(raw || '')); } catch { return null; }
  if (url.username || url.password || url.hash) return null;
  if (url.protocol === 'ecommence:') return url.href;
  const production = (env.NODE_ENV || '') === 'production';
  if (url.protocol === 'http:' && !production && ['localhost', '127.0.0.1'].includes(url.hostname)) return url.href;
  if (url.protocol !== 'https:') return null;
  const origins = new Set(String(env.MESSENGER_RETURN_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean));
  try {
    const store = new URL(env.PUBLIC_STOREFRONT_URL || 'https://e-commence.shop');
    origins.add(store.origin);
    origins.add(`${store.protocol}//www.${store.hostname.replace(/^www\./, '')}`);
    origins.add(`${store.protocol}//app.${store.hostname.replace(/^www\./, '')}`);
  } catch { /* ignore a malformed storefront URL */ }
  if (origins.has(url.origin)) return url.href;
  // Lovable preview hosts; the hand-off session stays useless without the seller's own login.
  if (env.MESSENGER_ALLOW_PREVIEW_ORIGINS !== 'false' && /(^|\.)(lovable\.app|lovableproject\.com)$/.test(url.hostname)) return url.href;
  return null;
}
export function withParams(raw, params) {
  const url = new URL(raw);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.href;
}

// ── Opaque single-use secrets ──
export const randomToken = () => crypto.randomBytes(32).toString('base64url');
export const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

/** Meta signs every webhook body with the app secret (X-Hub-Signature-256). */
export function validSignature(rawBody, header, appSecret) {
  if (!appSecret || typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest();
  let got;
  try { got = Buffer.from(header.slice(7), 'hex'); } catch { return false; }
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

// ── Keyset cursors (opaque to clients) ──
export function encodeCursor(at, id) { return Buffer.from(JSON.stringify([at instanceof Date ? at.toISOString() : at, id])).toString('base64url'); }
export function decodeCursor(raw) {
  if (raw == null || raw === '') return null;
  try {
    const [at, id] = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    if (!Number.isFinite(Date.parse(at)) || !/^[0-9a-f-]{36}$/i.test(String(id))) return undefined;
    return { at, id };
  } catch { return undefined; }
}

// ── Graph errors → safe codes (provider text can echo tokens, never pass it on) ──
export function graphErrorCode(error) {
  const code = Number(error?.code), sub = Number(error?.error_subcode);
  if (code === 190 || sub === 463 || sub === 467) return 'TOKEN_EXPIRED';
  if (code === 10 && (sub === 2018278 || sub === 2018065)) return 'WINDOW_CLOSED';
  if (sub === 2018278 || sub === 2018108 || sub === 2534022) return 'WINDOW_CLOSED';
  if (code === 551 || sub === 1545041) return 'RECIPIENT_UNAVAILABLE';
  if (code === 200 || code === 10 || code === 230) return 'PERMISSION';
  return 'FAILED';
}

// ── Webhook payload → normalized events ──
const str = (v) => (typeof v === 'string' && v ? v : null);
const httpsUrl = (v) => (typeof v === 'string' && /^https:\/\//.test(v) ? v : null);
function adFrom(referral) {
  if (!referral || typeof referral !== 'object') return null;
  if (String(referral.source || '').toUpperCase() !== 'ADS') return null;
  const ctx = referral.ads_context_data || {};
  const name = str(ctx.ad_title) || str(referral.ad_title) || null;
  if (!name) return null;
  return { product_id: null, name: name.slice(0, 200), image_url: httpsUrl(ctx.photo_url) || null, ad_id: str(referral.ad_id) };
}
function attachmentsFrom(list) {
  if (!Array.isArray(list)) return [];
  return list.map((a) => {
    const url = httpsUrl(a?.payload?.url);
    if (!url) return null;
    const type = ['image', 'video', 'audio'].includes(a.type) ? a.type : a.type === 'ig_reel' || a.type === 'reel' ? 'video' : 'file';
    return { type, url };
  }).filter(Boolean).slice(0, 10);
}
/**
 * One body may carry many entries/events. Returns
 * { kind: 'message'|'delivery'|'read'|'referral', channel, accountId, customerRef, ... }[]
 */
export function parseWebhook(body) {
  const out = [];
  const channel = body?.object === 'instagram' ? 'instagram' : body?.object === 'page' ? 'messenger' : null;
  if (!channel || !Array.isArray(body.entry)) return out;
  for (const entry of body.entry) {
    const accountId = str(String(entry?.id ?? ''));
    if (!accountId || !Array.isArray(entry.messaging)) continue;
    for (const ev of entry.messaging) {
      const sender = str(String(ev?.sender?.id ?? '')), recipient = str(String(ev?.recipient?.id ?? ''));
      const at = Number.isFinite(Number(ev?.timestamp)) ? new Date(Number(ev.timestamp)).toISOString() : new Date().toISOString();
      if (ev.message) {
        const m = ev.message;
        if (m.is_deleted) continue;
        const echo = m.is_echo === true;
        const customerRef = echo ? recipient : sender;
        if (!customerRef || !str(m.mid)) continue;
        out.push({
          kind: 'message', channel, accountId, customerRef, direction: echo ? 'out' : 'in', mid: m.mid, at,
          text: typeof m.text === 'string' ? m.text.slice(0, 5000) : null,
          attachments: attachmentsFrom(m.attachments), ad: adFrom(m.referral) || adFrom(ev.referral),
          appId: echo && m.app_id != null ? String(m.app_id) : null,
        });
      } else if (ev.postback && sender) {
        out.push({ kind: 'message', channel, accountId, customerRef: sender, direction: 'in', mid: str(ev.postback.mid) || `postback:${sender}:${ev.timestamp}`, at, text: str(ev.postback.title), attachments: [], ad: adFrom(ev.postback.referral), appId: null });
      } else if (ev.delivery && sender) {
        out.push({ kind: 'delivery', channel, accountId, customerRef: sender, watermark: Number.isFinite(Number(ev.delivery.watermark)) ? new Date(Number(ev.delivery.watermark)).toISOString() : at, mids: Array.isArray(ev.delivery.mids) ? ev.delivery.mids.filter(str) : [] });
      } else if (ev.read && sender) {
        out.push({ kind: 'read', channel, accountId, customerRef: sender, watermark: Number.isFinite(Number(ev.read.watermark)) ? new Date(Number(ev.read.watermark)).toISOString() : at, mid: str(ev.read.mid) });
      } else if (ev.referral && sender) {
        const ad = adFrom(ev.referral);
        if (ad) out.push({ kind: 'referral', channel, accountId, customerRef: sender, ad, at });
      }
    }
  }
  return out;
}

/** Short list preview for a message (text, or a neutral marker for attachments). */
export function previewText(text, attachments) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t) return t.slice(0, 200);
  return attachments?.length ? '📎' : '';
}
